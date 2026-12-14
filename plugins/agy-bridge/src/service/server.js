import http from 'node:http';
import {
  getDesktopConversation,
  getSidecarHealth,
  listDesktopConversations,
  readTranscriptLastReply,
  sendMessageToDesktopConversation,
} from './antigravity.js';
import {
  buildAttachedCard,
  buildDetachedCard,
  buildPendingTurnCard,
  buildReplyPushCards,
  buildSessionListCard,
} from './cards.js';
import { fetchMessageThreadMeta, patchFeishuCard, sendFeishuCard } from './feishu.js';
import {
  BridgeStore,
  computeBindingKey,
  loadOrCreateInternalToken,
  safeCompare,
} from './store.js';

const PORT = Number(process.env.PORT || process.env.BOTMUX_PLUGIN_AGY_BRIDGE_PORT || 9361);
const HOST = '127.0.0.1';
const CARD_ACTION_TOKEN = process.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN || '';
const INTERNAL_TOKEN = loadOrCreateInternalToken();

const store = new BridgeStore();
const activeWatchers = new Map(); // cid -> { timer, startedAt, baselineStepIndex, busy }
const inFlightDeliveries = new Set(); // cid lock to prevent concurrent duplicate deliveries

function log(...args) {
  console.log(new Date().toISOString(), '[agy-bridge]', ...args);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function extractBearer(req) {
  const auth = req.headers.authorization || '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

function isAuthorizedBotmux(req) {
  if (!CARD_ACTION_TOKEN) return true;
  return safeCompare(extractBearer(req), CARD_ACTION_TOKEN);
}

function isAuthorizedInternal(req) {
  return safeCompare(extractBearer(req), INTERNAL_TOKEN);
}

function parseListArgs(rawArgs) {
  const tokens = String(rawArgs || '').trim().split(/\s+/).filter(Boolean);
  let limit = 8;
  let page = 1;
  const queryParts = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--page' && tokens[i + 1] && /^\d+$/.test(tokens[i + 1])) {
      page = Math.max(1, Number(tokens[++i]));
      continue;
    }
    if (i === 0 && /^\d+$/.test(t)) {
      limit = Math.min(Math.max(Number(t), 1), 20);
      continue;
    }
    queryParts.push(t);
  }
  return { limit, page, query: queryParts.join(' ') };
}

function buildFrozenCardFromSnapshot(binding, snapshot) {
  if (!snapshot) return null;
  const num = store.ensureNum(binding.conversationId);
  if (snapshot.kind === 'attached') {
    return buildAttachedCard({
      binding,
      num,
      conversation: {
        id: binding.conversationId,
        title: snapshot.title || binding.title,
        workspaceName: snapshot.workspaceName || binding.workspaceName,
        runState: 'RUN_STATE_IDLE',
      },
      lastReply: snapshot.lastReply || { found: false },
      frozen: true,
    });
  }
  if (snapshot.kind === 'reply') {
    const cards = buildReplyPushCards({
      binding,
      num,
      promptText: snapshot.promptText || '',
      replyText: snapshot.replyText || '',
      model: snapshot.model || '',
      createdAt: snapshot.createdAt || '',
      elapsedSec: snapshot.elapsedSec ?? null,
      terminationReason: snapshot.terminationReason || '',
      frozen: true,
    });
    return cards[cards.length - 1] || null;
  }
  return null;
}

async function freezePreviousCard(binding, skipMessageId = '') {
  const prev = binding?.lastInteractiveCard;
  if (!prev || !prev.messageId) return;
  if (skipMessageId && prev.messageId === skipMessageId) return;
  const frozenCard = buildFrozenCardFromSnapshot(binding, prev);
  if (!frozenCard) return;
  const r = await patchFeishuCard({ messageId: prev.messageId, card: frozenCard });
  if (!r.ok) {
    log('freezePreviousCard failed for', prev.messageId, r.error);
  }
}

async function patchIntermediateProgress(cid, { transcriptPath = '' } = {}) {
  const bindings = store.findBindingsByConversationId(cid);
  if (!bindings.length) return;
  const lastReply = readTranscriptLastReply(cid, transcriptPath);

  for (const binding of bindings) {
    const turn = binding.activeTurn;
    if (!turn || !turn.cardMessageId) continue;

    const elapsedSec = Math.max(1, Math.round((Date.now() - (turn.startedAt || Date.now())) / 1000));
    const hasNewIntermediate =
      lastReply.found &&
      lastReply.stepIndex > (turn.baselineStep ?? -1) &&
      lastReply.stepIndex > (turn.lastPatchedStep ?? -1);

    const timeForHeartbeat = Date.now() - (turn.lastPatchAt || 0) >= 10000;
    if (!hasNewIntermediate && !timeForHeartbeat) continue;

    if (hasNewIntermediate) {
      turn.intermediateText = lastReply.content;
      turn.lastPatchedStep = lastReply.stepIndex;
      store.setDeliveredStep(cid, lastReply.stepIndex);
    }
    turn.lastPatchAt = Date.now();
    store.setBinding(binding);

    const num = store.ensureNum(cid);
    const pendingCard = buildPendingTurnCard({
      binding,
      num,
      promptText: turn.promptText || '',
      elapsedSec,
      intermediateText: turn.intermediateText || '',
    });
    const r = await patchFeishuCard({ messageId: turn.cardMessageId, card: pendingCard });
    if (!r.ok) {
      log('patchIntermediateProgress failed:', r.error);
    }
  }
}

async function deliverReplyIfNew(cid, { transcriptPath = '', terminationReason = '', force = false } = {}) {
  if (inFlightDeliveries.has(cid)) return { delivered: false, reason: 'in_flight' };
  const bindings = store.findBindingsByConversationId(cid);
  if (!bindings.length) return { delivered: false, reason: 'no_binding' };

  const lastReply = readTranscriptLastReply(cid, transcriptPath);
  if (!lastReply.found) return { delivered: false, reason: 'no_reply_found' };

  const alreadyDelivered = store.getDeliveredStep(cid);
  const hasActivePendingCard = bindings.some((b) => Boolean(b.activeTurn?.cardMessageId));

  // If this step was only pushed as intermediate progress on an activeTurn card, we STILL must finalize it!
  if (!force && lastReply.stepIndex <= alreadyDelivered && !hasActivePendingCard) {
    return { delivered: false, reason: 'already_delivered', stepIndex: lastReply.stepIndex };
  }

  inFlightDeliveries.add(cid);
  try {
    store.setDeliveredStep(cid, lastReply.stepIndex);
    const num = store.ensureNum(cid);
    const results = [];

    for (const binding of bindings) {
      const turn = binding.activeTurn || null;
      const promptText = (turn?.promptText || '').trim() || (lastReply.lastUserInput || '').trim();
      const elapsedSec = turn?.startedAt ? Math.max(1, Math.round((Date.now() - turn.startedAt) / 1000)) : null;

      const cards = buildReplyPushCards({
        binding,
        num,
        promptText,
        replyText: lastReply.content,
        model: lastReply.model,
        createdAt: lastReply.createdAt,
        elapsedSec,
        terminationReason,
        frozen: false,
      });

      let lastCardMessageId = '';

      if (turn?.cardMessageId) {
        // In-place PATCH the pending Turn Card into the completed card (zero extra message!)
        const p0 = await patchFeishuCard({ messageId: turn.cardMessageId, card: cards[0] });
        if (p0.ok) {
          lastCardMessageId = turn.cardMessageId;
          results.push(true);
        } else {
          log('patch finalize failed, falling back to sendFeishuCard:', p0.error);
          const s0 = await sendFeishuCard({
            chatId: binding.chatId,
            anchor: binding.anchor,
            card: cards[0],
            idempotencyKey: `agy-${cid.slice(0, 8)}-${lastReply.stepIndex}-0-${binding.chatId.slice(-6)}`,
          });
          if (s0.ok) lastCardMessageId = s0.messageId;
          results.push(s0.ok);
        }
        for (let i = 1; i < cards.length; i++) {
          const si = await sendFeishuCard({
            chatId: binding.chatId,
            anchor: binding.anchor,
            card: cards[i],
            idempotencyKey: `agy-${cid.slice(0, 8)}-${lastReply.stepIndex}-${i}-${binding.chatId.slice(-6)}`,
          });
          if (si.ok) lastCardMessageId = si.messageId;
          results.push(si.ok);
        }
      } else {
        // Turn initiated directly in Antigravity Desktop App: freeze old card first, then send new card
        await freezePreviousCard(binding);
        for (let i = 0; i < cards.length; i++) {
          const si = await sendFeishuCard({
            chatId: binding.chatId,
            anchor: binding.anchor,
            card: cards[i],
            idempotencyKey: `agy-${cid.slice(0, 8)}-${lastReply.stepIndex}-${i}-${binding.chatId.slice(-6)}`,
          });
          if (si.ok) lastCardMessageId = si.messageId;
          results.push(si.ok);
        }
      }

      binding.activeTurn = null;
      if (lastCardMessageId) {
        binding.lastInteractiveCard = {
          messageId: lastCardMessageId,
          kind: 'reply',
          title: binding.title,
          workspaceName: binding.workspaceName,
          promptText,
          replyText: lastReply.content,
          model: lastReply.model,
          createdAt: lastReply.createdAt,
          elapsedSec,
          terminationReason,
        };
      }
      store.setBinding(binding);
    }

    stopWatch(cid);
    return { delivered: results.some(Boolean), stepIndex: lastReply.stepIndex, count: results.length };
  } finally {
    inFlightDeliveries.delete(cid);
  }
}

function stopWatch(cid) {
  const existing = activeWatchers.get(cid);
  if (existing) {
    clearInterval(existing.timer);
    activeWatchers.delete(cid);
  }
}

function startWatch(cid, baselineStepIndex) {
  stopWatch(cid);
  const startedAt = Date.now();
  const maxDurationMs = 15 * 60 * 1000;
  let sawRunning = false;
  let tickBusy = false;

  const timer = setInterval(async () => {
    if (tickBusy) return;
    tickBusy = true;
    try {
      if (Date.now() - startedAt > maxDurationMs) {
        log('watch timeout for', cid.slice(0, 8));
        stopWatch(cid);
        return;
      }
      if (!store.findBindingsByConversationId(cid).length) {
        stopWatch(cid);
        return;
      }
      const convRes = await getDesktopConversation(cid);
      const runState = convRes?.conversation?.runState || '';
      if (runState === 'RUN_STATE_RUNNING') {
        sawRunning = true;
        await patchIntermediateProgress(cid);
        return;
      }
      const lastReply = readTranscriptLastReply(cid);
      if (lastReply.found && lastReply.stepIndex > baselineStepIndex && (sawRunning || Date.now() - startedAt > 2500)) {
        log('poller detected completed turn:', cid.slice(0, 8), 'step:', lastReply.stepIndex);
        stopWatch(cid);
        await deliverReplyIfNew(cid);
      } else {
        await patchIntermediateProgress(cid);
      }
    } catch (e) {
      log('watch error:', e?.message || e);
    } finally {
      tickBusy = false;
    }
  }, 2500);

  activeWatchers.set(cid, { timer, startedAt, baselineStepIndex });
}

async function attachBinding({ cid, chatContext, larkAppId, ownerOpenId, cardMessageId = '' }) {
  const convRes = await getDesktopConversation(cid);
  if (!convRes.ok || !convRes.conversation) {
    return { ok: false, error: convRes.error || '未找到该本机 Antigravity 会话' };
  }
  const conv = convRes.conversation;
  const num = store.ensureNum(conv.id);
  const bindingKey = computeBindingKey(chatContext);
  const lastReply = readTranscriptLastReply(conv.id);

  if (lastReply.found && lastReply.stepIndex >= 0) {
    store.setDeliveredStep(conv.id, lastReply.stepIndex);
  }

  const prevBinding = store.getBinding(bindingKey);
  if (prevBinding && prevBinding.lastInteractiveCard?.messageId && prevBinding.lastInteractiveCard.messageId !== cardMessageId) {
    await freezePreviousCard(prevBinding, cardMessageId);
  }

  const binding = store.setBinding({
    bindingKey,
    conversationId: conv.id,
    num,
    title: conv.title,
    workspace: conv.workspace,
    workspaceName: conv.workspaceName,
    chatId: chatContext.chatId,
    chatType: chatContext.chatType || 'group',
    anchor: chatContext.anchor || '',
    eventId: chatContext.eventId || '',
    larkAppId: larkAppId || '',
    ownerOpenId: ownerOpenId || '',
    boundAt: new Date().toISOString(),
    activeTurn: null,
    lastInteractiveCard: cardMessageId
      ? {
          messageId: cardMessageId,
          kind: 'attached',
          title: conv.title,
          workspaceName: conv.workspaceName,
          lastReply: lastReply.found
            ? { found: true, content: lastReply.content, createdAt: lastReply.createdAt }
            : { found: false },
        }
      : null,
  });

  if (conv.runState === 'RUN_STATE_RUNNING') {
    startWatch(conv.id, lastReply.stepIndex);
  }

  const card = buildAttachedCard({
    binding,
    num,
    conversation: conv,
    lastReply,
    statusNote: convRes.sidecarOnline
      ? ''
      : '⚠️ Sidecar 当前离线，发送续聊前请确保本机 Antigravity 桌面端已运行。',
    frozen: false,
  });

  return { ok: true, binding, num, conv, card };
}

async function beginTurnOnBinding(binding, text, { senderLabel = '飞书', inlineCardMessageId = '' } = {}) {
  const currentReply = readTranscriptLastReply(binding.conversationId);
  const baselineStep = Math.max(store.getDeliveredStep(binding.conversationId), currentReply.stepIndex);
  store.setDeliveredStep(binding.conversationId, baselineStep);

  // Freeze previous interactive card (skip if the card-action response itself is freezing it in-place)
  freezePreviousCard(binding, inlineCardMessageId).catch((e) => log('freeze async err:', e?.message || e));

  const num = store.ensureNum(binding.conversationId);
  const pendingCard = buildPendingTurnCard({
    binding,
    num,
    promptText: text,
    elapsedSec: 0,
  });

  const sent = await sendFeishuCard({
    chatId: binding.chatId,
    anchor: binding.anchor,
    card: pendingCard,
  });

  const startedAt = Date.now();
  binding.activeTurn = {
    cardMessageId: sent.ok ? sent.messageId : '',
    promptText: text,
    startedAt,
    baselineStep,
    lastPatchedStep: -1,
    lastPatchAt: startedAt,
    intermediateText: '',
  };
  store.setBinding(binding);

  const singleLine = String(text || '').replace(/\s+/g, ' ').trim();
  const preview = singleLine.length > 72 ? `${singleLine.slice(0, 71)}…` : singleLine;
  const displayTitle = `[${senderLabel}] ${preview || '新消息'}`;

  const sendRes = await sendMessageToDesktopConversation(binding.conversationId, text, displayTitle);
  if (!sendRes.ok) {
    const errMsg = sendRes.error || sendRes.data?.error || 'Sidecar 发送失败';
    if (binding.activeTurn?.cardMessageId) {
      const errCard = buildPendingTurnCard({
        binding,
        num,
        promptText: text,
        elapsedSec: 0,
        errorText: errMsg,
      });
      await patchFeishuCard({ messageId: binding.activeTurn.cardMessageId, card: errCard });
    }
    binding.activeTurn = null;
    store.setBinding(binding);
    return { ok: false, error: errMsg };
  }

  startWatch(binding.conversationId, baselineStep);
  return { ok: true, baselineStep, cardMessageId: binding.activeTurn.cardMessageId };
}

async function handleCommand(body) {
  const { privileges, args = '', chat = {}, sender = {}, larkAppId = '', eventId = '' } = body || {};
  if (!privileges?.canOperate) {
    return {
      schemaVersion: 1,
      reply: { text: '仅限本机 Owner 操作本地 Antigravity 会话桥接。' },
    };
  }

  const chatContext = {
    chatId: chat.chatId || '',
    chatType: chat.chatType || 'group',
    anchor: chat.anchor || '',
    eventId: eventId || '',
  };
  const bindingKey = computeBindingKey(chatContext);
  const currentBinding = store.getBinding(bindingKey);

  const trimmed = String(args || '').trim();
  const spaceIdx = trimmed.indexOf(' ');
  const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

  if (!sub || sub === 'list' || sub === 'ls') {
    const parsed = parseListArgs(sub ? rest : '');
    const listResult = await listDesktopConversations(parsed);
    const card = buildSessionListCard({
      listResult,
      store,
      currentBinding,
      chatContext,
      larkAppId,
    });
    return { schemaVersion: 1, reply: { card } };
  }

  if (sub === 'use' || sub === 'attach' || sub === 'bind') {
    if (!rest) {
      return { schemaVersion: 1, reply: { text: '用法：`/agy use <编号或会话ID前缀>`，或先发 `/agy list 5` 在卡片上直接点击「续接」。' } };
    }
    let targetCid = store.resolveCidByRef(rest);
    if (!targetCid) {
      const listResult = await listDesktopConversations({ limit: 20, query: rest, page: 1 });
      if (listResult.items.length === 1) {
        targetCid = listResult.items[0].id;
      } else {
        const exactPrefix = listResult.items.find((i) => i.id.toLowerCase().startsWith(rest.toLowerCase()));
        if (exactPrefix) targetCid = exactPrefix.id;
      }
    }
    if (!targetCid) {
      return { schemaVersion: 1, reply: { text: `未找到编号或 ID 为 \`${rest}\` 的会话。请先发 \`/agy list 8\` 查看编号。` } };
    }
    const res = await attachBinding({
      cid: targetCid,
      chatContext,
      larkAppId,
      ownerOpenId: sender.openId || '',
    });
    if (!res.ok) {
      return { schemaVersion: 1, reply: { text: `续接失败：${res.error}` } };
    }
    return { schemaVersion: 1, reply: { card: res.card } };
  }

  if (sub === 'detach' || sub === 'unbind' || sub === 'off' || sub === 'disconnect') {
    const prev = currentBinding;
    if (prev) {
      await freezePreviousCard(prev);
      stopWatch(prev.conversationId);
    }
    const removed = store.deleteBinding(bindingKey);
    if (!removed) {
      return { schemaVersion: 1, reply: { text: '当前飞书会话未绑定任何本机 Antigravity 会话。' } };
    }
    const card = buildDetachedCard({ prevTitle: prev?.title || '', chatContext, larkAppId });
    return { schemaVersion: 1, reply: { card } };
  }

  if (sub === 'status' || sub === 'current') {
    const health = await getSidecarHealth();
    if (!currentBinding) {
      return {
        schemaVersion: 1,
        reply: {
          text: [
            `Antigravity Sidecar：${health.ok ? '🟢 在线' : '🔴 离线'}`,
            '当前飞书会话：未绑定本机 Antigravity 会话',
            `全部活跃绑定数：${store.listBindings().length}`,
            '发 `/agy list 5` 可查看近 5 条会话并在卡片上直接选择续接。',
          ].join('\n'),
        },
      };
    }
    const convRes = await getDesktopConversation(currentBinding.conversationId);
    const num = store.ensureNum(currentBinding.conversationId);
    const lastReply = readTranscriptLastReply(currentBinding.conversationId);
    const card = buildAttachedCard({
      binding: currentBinding,
      num,
      conversation: convRes.conversation || currentBinding,
      lastReply,
      statusNote: health.ok ? 'Sidecar 正常在线' : '⚠️ Sidecar 当前离线',
      frozen: false,
    });
    return { schemaVersion: 1, reply: { card } };
  }

  if (sub === 'send' || sub === 's') {
    if (!currentBinding) {
      return { schemaVersion: 1, reply: { text: '当前飞书会话尚未续接本机 Antigravity 会话。请先发 `/agy list 5` 在卡片上选择要续接的会话。' } };
    }
    if (!rest) {
      return { schemaVersion: 1, reply: { text: '用法：`/agy send <要续聊的内容>`（已绑定后也可以直接发普通消息）。' } };
    }
    const d = await beginTurnOnBinding(currentBinding, rest, { senderLabel: '飞书' });
    if (!d.ok) {
      return { schemaVersion: 1, reply: { text: `发送失败：${d.error}` } };
    }
    return { schemaVersion: 1 };
  }

  if (sub === 'help') {
    return {
      schemaVersion: 1,
      reply: {
        text: [
          '**Antigravity 本机会话续接指令**',
          '- `/agy list [n] [关键词]`：列出近 n 条本机桌面端会话（默认 8，最多 20），卡片上点「续接」即可绑定',
          '- `/agy use <编号>`：按编号绑定并查看上一条回复回顾',
          '- 绑定后**直接在本话题发消息**或用最新卡片输入框提交，每轮生成 1 张问答卡（回显提问、原地更新进度与回复，旧卡自动冻结）',
          '- `/agy send <内容>`：显式发送续聊消息（适合发送以 `/` 开头的指令）',
          '- `/agy status`：查看当前绑定与 Sidecar 状态',
          '- `/agy detach`：断开续接，恢复正常 Bot 对话',
        ].join('\n'),
      },
    };
  }

  if (/^\d+$/.test(sub)) {
    const parsed = parseListArgs(trimmed);
    const listResult = await listDesktopConversations(parsed);
    const card = buildSessionListCard({ listResult, store, currentBinding, chatContext, larkAppId });
    return { schemaVersion: 1, reply: { card } };
  }

  return {
    schemaVersion: 1,
    reply: { text: `未知子命令 \`${sub}\`。发 \`/agy list 5\` 查看本机会话，或 \`/agy help\` 查看用法。` },
  };
}

function extractCardActionInfo(body) {
  const actionObj = body?.action || {};
  const val =
    (actionObj && typeof actionObj.value === 'object' && actionObj.value) ||
    (body && typeof body.value === 'object' && body.value) ||
    {};
  const actionName = String(val.action || actionObj.name || body?.actionName || '').trim();
  const formValue =
    actionObj.form_value ||
    actionObj.formValue ||
    body?.form_value ||
    body?.formValue ||
    {};
  const operatorOpenId =
    body?.operator?.openId ||
    body?.operator?.open_id ||
    body?.sender?.openId ||
    body?.sender?.open_id ||
    '';
  const chatId = val.chatId || body?.chat?.chatId || body?.context?.open_chat_id || body?.context?.chatId || '';
  const chatType = val.chatType || body?.chat?.chatType || body?.context?.chatType || 'group';
  const anchor = val.anchor || body?.chat?.anchor || body?.context?.anchor || '';
  const eventId = val.eventId || '';
  const larkAppId = val.larkAppId || body?.larkAppId || '';
  const openMessageId = body?.context?.open_message_id || body?.open_message_id || '';
  return { actionName, val, formValue, operatorOpenId, chatId, chatType, anchor, eventId, larkAppId, openMessageId };
}

async function handleCardAction(body) {
  if (!body?.privileges?.canOperate) {
    return {
      schemaVersion: 1,
      ack: { toast: { type: 'error', content: '仅限本机 Owner 操作 Antigravity 桥接' } },
    };
  }

  const info = extractCardActionInfo(body);
  log('card-action:', info.actionName, 'chatId:', info.chatId, 'anchor:', info.anchor, 'msg:', info.openMessageId);

  const chatContext = {
    chatId: info.chatId,
    chatType: info.chatType,
    anchor: info.anchor,
    eventId: info.eventId,
  };

  if (info.actionName === 'agy-bridge.list') {
    const listResult = await listDesktopConversations({
      limit: Number(info.val.limit || 8),
      page: Number(info.val.page || 1),
      query: String(info.val.query || ''),
    });
    const bindingKey = computeBindingKey(chatContext);
    const currentBinding = store.getBinding(bindingKey);
    const card = buildSessionListCard({
      listResult,
      store,
      currentBinding,
      chatContext,
      larkAppId: info.larkAppId,
    });
    return {
      schemaVersion: 1,
      ack: {
        toast: { type: 'info', content: `已刷新（第 ${listResult.page}/${listResult.totalPages} 页）` },
        card,
      },
    };
  }

  if (info.actionName === 'agy-bridge.attach') {
    const cid = String(info.val.cid || '').trim();
    if (!cid) {
      return { schemaVersion: 1, ack: { toast: { type: 'error', content: '缺少会话 ID' } } };
    }
    const res = await attachBinding({
      cid,
      chatContext,
      larkAppId: info.larkAppId,
      ownerOpenId: info.operatorOpenId,
      cardMessageId: info.openMessageId,
    });
    if (!res.ok) {
      return { schemaVersion: 1, ack: { toast: { type: 'error', content: `续接失败：${res.error}` } } };
    }
    return {
      schemaVersion: 1,
      ack: {
        toast: { type: 'success', content: `已续接 #${res.num}，现在直接发消息即可无缝续聊` },
        card: res.card,
      },
    };
  }

  if (info.actionName === 'agy-bridge.detach') {
    const bindingKey = String(info.val.bindingKey || computeBindingKey(chatContext));
    const prev = store.getBinding(bindingKey);
    if (prev) stopWatch(prev.conversationId);
    store.deleteBinding(bindingKey);
    const card = buildDetachedCard({ prevTitle: prev?.title || '', chatContext, larkAppId: info.larkAppId });
    return {
      schemaVersion: 1,
      ack: {
        toast: { type: 'success', content: '已断开续接，恢复正常 Bot 对话' },
        card,
      },
    };
  }

  if (info.actionName === 'agy-bridge.refresh') {
    const cid = String(info.val.cid || '').trim();
    const bindingKey = String(info.val.bindingKey || computeBindingKey(chatContext));
    const binding = store.getBinding(bindingKey) || store.findBindingsByConversationId(cid)[0];
    if (!binding) {
      return { schemaVersion: 1, ack: { toast: { type: 'warning', content: '当前会话已断开绑定' } } };
    }
    const convRes = await getDesktopConversation(binding.conversationId);
    const lastReply = readTranscriptLastReply(binding.conversationId);
    if (info.openMessageId) {
      binding.lastInteractiveCard = {
        messageId: info.openMessageId,
        kind: 'attached',
        title: convRes.conversation?.title || binding.title,
        workspaceName: convRes.conversation?.workspaceName || binding.workspaceName,
        lastReply: lastReply.found
          ? { found: true, content: lastReply.content, createdAt: lastReply.createdAt }
          : { found: false },
      };
      store.setBinding(binding);
    }
    const card = buildAttachedCard({
      binding,
      num: store.ensureNum(binding.conversationId),
      conversation: convRes.conversation || binding,
      lastReply,
      frozen: false,
    });
    return {
      schemaVersion: 1,
      ack: {
        toast: { type: 'info', content: '已刷新最新状态与回复' },
        card,
      },
    };
  }

  if (info.actionName.startsWith('agy-bridge.reply')) {
    const replyText = String(info.formValue?.reply_text || '').trim();
    if (!replyText) {
      return { schemaVersion: 1, ack: { toast: { type: 'warning', content: '请输入续聊内容' } } };
    }
    const suffix = info.actionName.replace(/^agy-bridge\.reply\.?/, '').trim();
    let targetCid = info.val.cid || (suffix ? store.resolveCidByRef(suffix) : null);
    let binding = null;
    if (info.val.bindingKey) {
      binding = store.getBinding(info.val.bindingKey);
    }
    if (!binding && targetCid) {
      binding = store.findBindingsByConversationId(targetCid).find((b) => !info.chatId || b.chatId === info.chatId) || store.findBindingsByConversationId(targetCid)[0] || null;
    }
    if (!binding && info.chatId) {
      const bKey = computeBindingKey(chatContext);
      binding = store.getBinding(bKey);
    }
    if (!binding) {
      return { schemaVersion: 1, ack: { toast: { type: 'error', content: '未找到已绑定的本机会话，请先 /agy list 选择' } } };
    }

    // Build frozen snapshot of the clicked card BEFORE beginning turn so ack.card freezes it instantaneously!
    let frozenClickedCard = null;
    if (info.openMessageId && binding.lastInteractiveCard?.messageId === info.openMessageId) {
      frozenClickedCard = buildFrozenCardFromSnapshot(binding, binding.lastInteractiveCard);
    } else if (info.openMessageId) {
      const lastReply = readTranscriptLastReply(binding.conversationId);
      frozenClickedCard = buildFrozenCardFromSnapshot(binding, {
        kind: 'reply',
        title: binding.title,
        workspaceName: binding.workspaceName,
        promptText: lastReply.lastUserInput || '',
        replyText: lastReply.content || '',
        model: lastReply.model || '',
        createdAt: lastReply.createdAt || '',
      });
    }

    // Run turn creation + sidecar dispatch asynchronously so Feishu card-action ack returns in <50ms
    beginTurnOnBinding(binding, replyText, {
      senderLabel: '飞书',
      inlineCardMessageId: info.openMessageId,
    }).catch((e) => log('card reply beginTurnOnBinding err:', e?.message || e));

    return {
      schemaVersion: 1,
      ack: {
        toast: { type: 'success', content: `已发送给 #${binding.num}，下方卡片实时更新` },
        ...(frozenClickedCard ? { card: frozenClickedCard } : {}),
      },
    };
  }

  return {
    schemaVersion: 1,
    ack: { toast: { type: 'warning', content: `未识别的操作：${info.actionName}` } },
  };
}

async function handlePromptGate(body) {
  const content = String(body?.content || '').trim();
  if (!content || content.startsWith('/') || body?.botSender) {
    return { decision: 'allow' };
  }

  const chatId = String(body?.chatId || '').trim();
  if (!chatId) return { decision: 'allow' };

  const chatBindings = store.listBindings().filter((b) => b.chatId === chatId);
  if (!chatBindings.length) {
    return { decision: 'allow' };
  }

  let rootId = String(body?.rootId || body?.rootMessageId || body?.root_id || '').trim();
  let anchor = String(body?.anchor || '').trim();
  let parentId = String(body?.parentId || body?.parent_id || '').trim();

  const hasThreadBinding = chatBindings.some((b) => b.bindingKey.startsWith('thread:'));
  if (hasThreadBinding && !rootId && !anchor && body?.messageId) {
    const meta = await fetchMessageThreadMeta(body.messageId);
    if (meta.ok) {
      rootId = meta.rootId || rootId;
      parentId = meta.parentId || parentId;
    }
  }

  const binding = store.findBindingForPrompt({
    larkAppId: body?.larkAppId || '',
    chatId,
    chatType: body?.chatType || '',
    rootId,
    anchor,
    parentId,
    senderOpenId: body?.senderOpenId || '',
  });

  if (!binding) {
    return { decision: 'allow' };
  }

  log('prompt-gate intercept -> forwarding to', binding.conversationId.slice(0, 8), 'bindingKey:', binding.bindingKey);
  // Kick off turn asynchronously so prompt-gate responds well under 3s timeout
  beginTurnOnBinding(binding, content, { senderLabel: '飞书' }).catch((e) =>
    log('beginTurnOnBinding async err:', e?.message || e)
  );
  return {
    decision: 'deny',
    reason: `✅ 已转交本机 Antigravity（#${binding.num}），进度与回复见下方卡片。发 /agy detach 切回原 Bot。`,
  };
}

async function handleAgyStop(body) {
  const cid = String(body?.conversationId || '').trim();
  const fullyIdle = body?.fullyIdle !== false;
  const transcriptPath = String(body?.transcriptPath || '');
  const terminationReason = String(body?.terminationReason || '');
  if (!cid) {
    return { ok: true, ignored: true };
  }
  if (!store.findBindingsByConversationId(cid).length) {
    return { ok: true, ignored: true, reason: 'unbound' };
  }
  if (!fullyIdle) {
    log('agy-stop (intermediate, fullyIdle=false) for:', cid.slice(0, 8));
    await new Promise((r) => setTimeout(r, 250));
    await patchIntermediateProgress(cid, { transcriptPath });
    return { ok: true, intermediatePatched: true };
  }
  log('agy-stop (final, fullyIdle=true) for:', cid.slice(0, 8), 'reason:', terminationReason);
  await new Promise((r) => setTimeout(r, 300));
  const res = await deliverReplyIfNew(cid, { transcriptPath, terminationReason });
  return { ok: true, ...res };
}

const server = http.createServer(async (req, res) => {
  const send = (status, obj) => {
    const payload = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(payload);
  };

  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      const sidecar = await getSidecarHealth();
      return send(200, {
        ok: true,
        pluginId: 'agy-bridge',
        pid: process.pid,
        port: PORT,
        sidecarOnline: sidecar.ok,
        bindingsCount: store.listBindings().length,
      });
    }

    if (req.method === 'GET' && url.pathname === '/status') {
      if (!isAuthorizedBotmux(req) && !isAuthorizedInternal(req)) {
        return send(401, { ok: false, error: 'unauthorized' });
      }
      const [sidecar, listRes] = await Promise.all([
        getSidecarHealth(),
        listDesktopConversations({ limit: 15, page: 1 }),
      ]);
      return send(200, {
        ok: true,
        sidecar: sidecar.ok ? sidecar.data : { ok: false, error: sidecar.error || 'offline' },
        bindings: store.listBindings(),
        conversations: listRes.items.map((item) => ({
          ...item,
          num: store.ensureNum(item.id),
        })),
      });
    }

    if (req.method === 'POST' && url.pathname === '/bindings/delete') {
      if (!isAuthorizedBotmux(req) && !isAuthorizedInternal(req)) {
        return send(401, { ok: false, error: 'unauthorized' });
      }
      const body = await readJson(req);
      const key = String(body.bindingKey || '');
      const prev = store.getBinding(key);
      if (prev) {
        await freezePreviousCard(prev);
        stopWatch(prev.conversationId);
      }
      const removed = store.deleteBinding(key);
      return send(200, { ok: true, removed });
    }

    if (req.method === 'POST' && url.pathname === '/botmux/commands/v1') {
      if (!isAuthorizedBotmux(req)) return send(401, { error: 'unauthorized' });
      const body = await readJson(req);
      const out = await handleCommand(body);
      return send(200, out);
    }

    if (req.method === 'POST' && url.pathname === '/botmux/card-actions/v1') {
      if (!isAuthorizedBotmux(req)) return send(401, { error: 'unauthorized' });
      const body = await readJson(req);
      const out = await handleCardAction(body);
      return send(200, out);
    }

    if (req.method === 'POST' && url.pathname === '/internal/prompt-gate') {
      if (!isAuthorizedInternal(req)) return send(401, { decision: 'allow' });
      const body = await readJson(req);
      const out = await handlePromptGate(body);
      return send(200, out);
    }

    if (req.method === 'POST' && url.pathname === '/internal/agy-stop') {
      if (!isAuthorizedInternal(req)) return send(401, { ok: false, error: 'unauthorized' });
      const body = await readJson(req);
      const out = await handleAgyStop(body);
      return send(200, out);
    }

    return send(404, { ok: false, error: 'not_found' });
  } catch (err) {
    log('request error:', err?.stack || err);
    return send(500, { ok: false, error: String(err?.message || err) });
  }
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
});
