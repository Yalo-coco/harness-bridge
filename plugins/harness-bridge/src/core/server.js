import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { getBotConfig, resolveDefaultDriverForBot } from './bots-config.js';
import {
  buildAttachedCard,
  buildDetachedCard,
  buildHistoryCard,
  buildPendingTurnCard,
  buildReplyPushCards,
  buildSessionListCard,
} from './cards.js';
import { fetchMessageThreadMeta, patchFeishuCard, sendFeishuCard } from './feishu-api.js';
import {
  BridgeStore,
  computeBindingKey,
  loadOrCreateInternalToken,
  makeSessionRef,
  safeCompare,
} from './store.js';
import {
  getAllDriversHealth,
  getDriver,
  listSessionsAcrossDrivers,
  normalizeHarnessFilter,
} from '../drivers/registry.js';

const PORT = Number(process.env.PORT || process.env.BOTMUX_PLUGIN_HARNESS_BRIDGE_PORT || 9361);
const HOST = '127.0.0.1';
const CARD_ACTION_TOKEN = process.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN || '';
const INTERNAL_TOKEN = loadOrCreateInternalToken();

const store = new BridgeStore();
const activeWatchers = new Map(); // sessionRef -> { timer, startedAt, baselineWatermark }
const activeSubprocessRuns = new Map(); // bindingKey -> { cancel, heartbeatTimer }
const inFlightDeliveries = new Set(); // sessionRef lock
const cardPatchQueues = new Map(); // bindingKey -> Promise tail

function enqueueCardPatch(queueKey, task) {
  const key = String(queueKey || '');
  if (!key) return Promise.resolve().then(task);
  const prev = cardPatchQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  const tail = next.finally(() => {
    if (cardPatchQueues.get(key) === tail) {
      cardPatchQueues.delete(key);
    }
  });
  cardPatchQueues.set(key, tail);
  return next;
}

function log(...args) {
  console.log(new Date().toISOString(), '[harness-bridge]', ...args);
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

function parseListArgs(rawArgs, defaultHarness = 'all') {
  const tokens = String(rawArgs || '').trim().split(/\s+/).filter(Boolean);
  let harness = defaultHarness || 'all';
  let harnessExplicit = false;
  let limit = 8;
  let page = 1;
  const queryParts = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--page' && tokens[i + 1] && /^\d+$/.test(tokens[i + 1])) {
      page = Math.max(1, Number(tokens[++i]));
      continue;
    }
    if (!harnessExplicit && i === 0) {
      const norm = normalizeHarnessFilter(t);
      if (norm) {
        harness = norm;
        harnessExplicit = true;
        continue;
      }
    }
    if (queryParts.length === 0 && /^\d+$/.test(t)) {
      limit = Math.min(Math.max(Number(t), 1), 20);
      continue;
    }
    queryParts.push(t);
  }
  return { harness, harnessExplicit, limit, page, query: queryParts.join(' ') };
}

function buildFrozenCardFromSnapshot(binding, snapshot) {
  if (!snapshot) return null;
  const num = store.ensureNum(binding.driverId, binding.sessionId);
  if (snapshot.kind === 'attached') {
    return buildAttachedCard({
      binding,
      num,
      session: {
        driverId: binding.driverId,
        id: binding.sessionId,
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
  const r = await patchFeishuCard({
    larkAppId: binding.larkAppId,
    messageId: prev.messageId,
    card: frozenCard,
  });
  if (!r.ok) {
    log('freezePreviousCard failed for', prev.messageId, r.error);
  }
}

async function finalizeTurnCardOnBinding(binding, { replyText, model = '', createdAt = '', terminationReason = '' }) {
  const initialTurn = binding.activeTurn || null;
  const turnRunId = initialTurn?.runId || '';
  const fallbackPromptText = (initialTurn?.promptText || '').trim();

  return enqueueCardPatch(binding.bindingKey, async () => {
    const current = store.getBinding(binding.bindingKey);
    if (!current) return false;
    // A newer turn may have started while this turn was waiting to finalize.
    if (turnRunId && current.lastTurnRunId && current.lastTurnRunId !== turnRunId) {
      return false;
    }

    const turn =
      current.activeTurn && (!turnRunId || current.activeTurn.runId === turnRunId)
        ? current.activeTurn
        : initialTurn;
    const num = store.ensureNum(current.driverId, current.sessionId);
    const promptText = (turn?.promptText || fallbackPromptText || '').trim();
    const elapsedSec = turn?.startedAt ? Math.max(1, Math.round((Date.now() - turn.startedAt) / 1000)) : null;

    const cards = buildReplyPushCards({
      binding: current,
      num,
      promptText,
      replyText,
      model,
      createdAt: createdAt || new Date().toISOString(),
      elapsedSec,
      terminationReason,
      frozen: false,
    });

    let lastCardMessageId = '';
    const results = [];

    if (turn?.cardMessageId) {
      const p0 = await patchFeishuCard({
        larkAppId: current.larkAppId,
        messageId: turn.cardMessageId,
        card: cards[0],
      });
      if (p0.ok) {
        lastCardMessageId = turn.cardMessageId;
        results.push(true);
      } else {
        log('patch finalize failed, falling back to sendFeishuCard:', p0.error);
        const s0 = await sendFeishuCard({
          larkAppId: current.larkAppId,
          chatId: current.chatId,
          anchor: current.anchor,
          card: cards[0],
        });
        if (!s0.ok) log('sendFeishuCard finalize failed:', s0.error);
        if (s0.ok) lastCardMessageId = s0.messageId;
        results.push(s0.ok);
      }
      for (let i = 1; i < cards.length; i++) {
        const si = await sendFeishuCard({
          larkAppId: current.larkAppId,
          chatId: current.chatId,
          anchor: current.anchor,
          card: cards[i],
        });
        if (!si.ok) log('sendFeishuCard finalize segment failed:', si.error);
        if (si.ok) lastCardMessageId = si.messageId;
        results.push(si.ok);
      }
    } else {
      await freezePreviousCard(current);
      for (let i = 0; i < cards.length; i++) {
        const si = await sendFeishuCard({
          larkAppId: current.larkAppId,
          chatId: current.chatId,
          anchor: current.anchor,
          card: cards[i],
        });
        if (!si.ok) log('sendFeishuCard finalize failed:', si.error);
        if (si.ok) lastCardMessageId = si.messageId;
        results.push(si.ok);
      }
    }

    const latest = store.getBinding(current.bindingKey);
    if (!latest) return results.some(Boolean);
    // A newer turn may have started while this turn's card PATCH was in flight.
    // Do not clear its activeTurn or replace its interactive card metadata.
    if (turnRunId && latest.lastTurnRunId && latest.lastTurnRunId !== turnRunId) {
      return results.some(Boolean);
    }
    latest.activeTurn = null;
    if (lastCardMessageId) {
      latest.lastInteractiveCard = {
        messageId: lastCardMessageId,
        kind: 'reply',
        title: latest.title,
        workspaceName: latest.workspaceName,
        promptText,
        replyText,
        model,
        createdAt: createdAt || new Date().toISOString(),
        elapsedSec,
        terminationReason,
      };
    }
    store.setBinding(latest);
    return results.some(Boolean);
  });
}

async function patchPendingCardOnBinding(
  binding,
  { intermediateText, errorText = '', lastPatchedWatermark } = {}
) {
  const initialTurn = binding?.activeTurn;
  if (!initialTurn || !initialTurn.cardMessageId) return false;
  const expectedRunId = initialTurn.runId || '';
  const expectedCardMessageId = initialTurn.cardMessageId;
  const isError = Boolean(errorText);
  const ref = makeSessionRef(binding.driverId, binding.sessionId);

  return enqueueCardPatch(binding.bindingKey, async () => {
    const current = store.getBinding(binding.bindingKey);
    const turn = current?.activeTurn;
    if (!current || !turn || turn.cardMessageId !== expectedCardMessageId) return false;
    if (expectedRunId && turn.runId !== expectedRunId) return false;
    // Never overwrite a card once final delivery for this session is in flight.
    if (!isError && inFlightDeliveries.has(ref)) return false;

    const elapsedSec = Math.max(1, Math.round((Date.now() - (turn.startedAt || Date.now())) / 1000));
    if (intermediateText !== undefined) {
      turn.intermediateText = intermediateText;
    }
    if (lastPatchedWatermark !== undefined) {
      turn.lastPatchedWatermark = lastPatchedWatermark;
    }
    turn.lastPatchAt = Date.now();
    store.setBinding(current);

    const num = store.ensureNum(current.driverId, current.sessionId);
    const pendingCard = buildPendingTurnCard({
      binding: current,
      num,
      promptText: turn.promptText || '',
      elapsedSec,
      intermediateText: turn.intermediateText || '',
      errorText,
    });
    const r = await patchFeishuCard({
      larkAppId: current.larkAppId,
      messageId: expectedCardMessageId,
      card: pendingCard,
    });
    if (!r.ok) {
      log('patchPendingCardOnBinding failed:', r.error);
    }
    return r.ok;
  });
}

async function ensurePendingCardForWatchedTurn(
  binding,
  { promptText = '', intermediateText = '', baselineWatermark = -1 } = {}
) {
  return enqueueCardPatch(binding.bindingKey, async () => {
    const current = store.getBinding(binding.bindingKey);
    if (!current) return null;
    if (current.activeTurn) return current.activeTurn;
    if (activeSubprocessRuns.has(current.bindingKey)) return null;

    await freezePreviousCard(current);
    const num = store.ensureNum(current.driverId, current.sessionId);
    const pendingCard = buildPendingTurnCard({
      binding: current,
      num,
      promptText,
      elapsedSec: 1,
      intermediateText,
    });
    const sent = await sendFeishuCard({
      larkAppId: current.larkAppId,
      chatId: current.chatId,
      anchor: current.anchor,
      card: pendingCard,
    });
    if (!sent.ok) {
      log('ensurePendingCardForWatchedTurn send failed:', sent.error);
      return null;
    }

    const latest = store.getBinding(current.bindingKey);
    if (!latest || latest.activeTurn) return latest?.activeTurn || null;
    const startedAt = Date.now();
    const runId = randomUUID();
    latest.lastTurnRunId = runId;
    latest.activeTurn = {
      runId,
      cardMessageId: sent.messageId,
      promptText: String(promptText || '').trim(),
      startedAt,
      baselineWatermark,
      lastPatchedWatermark: -1,
      lastPatchAt: startedAt,
      intermediateText: String(intermediateText || '').trim(),
      watched: true,
    };
    store.setBinding(latest);
    return latest.activeTurn;
  });
}

// --- Push/Poll helpers for Antigravity & Live-Watch drivers ---

async function patchIntermediateProgressAgy(
  sessionId,
  { transcriptPath = '', ensureCard = false, baselineWatermark = -1 } = {}
) {
  const ref = makeSessionRef('antigravity', sessionId);
  if (inFlightDeliveries.has(ref)) return;
  const driver = getDriver('antigravity');
  const bindings = store.findBindingsBySession('antigravity', sessionId);
  if (!bindings.length || !driver) return;

  for (const binding of bindings) {
    let turn = binding.activeTurn;
    const effectiveBaseline = turn?.baselineWatermark ?? baselineWatermark;
    const activity =
      typeof driver.getLiveActivity === 'function'
        ? await driver.getLiveActivity(sessionId, {
            sinceWatermark: effectiveBaseline,
            explicitTranscriptPath: transcriptPath,
          })
        : null;
    if (inFlightDeliveries.has(ref)) return;

    if (!turn) {
      if (!ensureCard) continue;
      turn = await ensurePendingCardForWatchedTurn(binding, {
        promptText: activity?.promptText || '',
        intermediateText: activity?.text || '',
        baselineWatermark: effectiveBaseline,
      });
      continue;
    }
    if (!turn.cardMessageId) continue;

    if (activity?.promptText && !turn.promptText) {
      turn.promptText = activity.promptText;
    }

    const nextText = String(activity?.text || '').trim();
    const nextWatermark = activity?.watermark ?? -1;
    const hasNewIntermediate = Boolean(
      nextText &&
        (nextText !== (turn.intermediateText || '') || nextWatermark > (turn.lastPatchedWatermark ?? -1))
    );

    const timeForHeartbeat = Date.now() - (turn.lastPatchAt || 0) >= 10000;
    if (!hasNewIntermediate && !timeForHeartbeat) continue;

    if (hasNewIntermediate) {
      await patchPendingCardOnBinding(binding, {
        intermediateText: nextText,
        lastPatchedWatermark: nextWatermark,
      });
    } else {
      await patchPendingCardOnBinding(binding, {});
    }
  }
}

async function deliverAgyReplyIfNew(sessionId, { transcriptPath = '', terminationReason = '', force = false } = {}) {
  const ref = makeSessionRef('antigravity', sessionId);
  if (inFlightDeliveries.has(ref)) return { delivered: false, reason: 'in_flight' };
  const driver = getDriver('antigravity');
  const bindings = store.findBindingsBySession('antigravity', sessionId);
  if (!bindings.length || !driver) return { delivered: false, reason: 'no_binding' };

  inFlightDeliveries.add(ref);
  try {
    const lastReply = await driver.getLastReply(sessionId, transcriptPath);
    if (!lastReply.found) return { delivered: false, reason: 'no_reply_found' };

    const alreadyDelivered = store.getWatermark('antigravity', sessionId);
    const hasActivePendingCard = bindings.some((b) => Boolean(b.activeTurn?.cardMessageId));

    if (!force && lastReply.watermark <= alreadyDelivered && !hasActivePendingCard) {
      return { delivered: false, reason: 'already_delivered', watermark: lastReply.watermark };
    }

    stopWatch('antigravity', sessionId);
    store.setWatermark('antigravity', sessionId, lastReply.watermark);
    const results = [];
    for (const binding of bindings) {
      if (binding.activeTurn && !binding.activeTurn.promptText && lastReply.lastUserInput) {
        binding.activeTurn.promptText = lastReply.lastUserInput;
      }
      const ok = await finalizeTurnCardOnBinding(binding, {
        replyText: lastReply.content,
        model: lastReply.model,
        createdAt: lastReply.createdAt,
        terminationReason,
      });
      results.push(ok);
    }
    return { delivered: results.some(Boolean), watermark: lastReply.watermark };
  } finally {
    inFlightDeliveries.delete(ref);
  }
}

function stopWatch(driverId, sessionId) {
  const ref = makeSessionRef(driverId, sessionId);
  const existing = activeWatchers.get(ref);
  if (existing) {
    clearInterval(existing.timer);
    activeWatchers.delete(ref);
  }
}

function startWatchAgy(sessionId, baselineWatermark, { ensureCard = false } = {}) {
  stopWatch('antigravity', sessionId);
  const ref = makeSessionRef('antigravity', sessionId);
  const driver = getDriver('antigravity');
  const startedAt = Date.now();
  const maxDurationMs = 15 * 60 * 1000;
  let sawRunning = false;
  let tickBusy = false;

  const timer = setInterval(async () => {
    if (tickBusy) return;
    tickBusy = true;
    try {
      if (Date.now() - startedAt > maxDurationMs) {
        log('watch timeout for', ref.slice(0, 20));
        stopWatch('antigravity', sessionId);
        return;
      }
      if (!store.findBindingsBySession('antigravity', sessionId).length) {
        stopWatch('antigravity', sessionId);
        return;
      }
      const convRes = await driver.getSession(sessionId);
      const runState = convRes?.session?.runState || '';
      if (runState === 'RUN_STATE_RUNNING') {
        sawRunning = true;
        await patchIntermediateProgressAgy(sessionId, { ensureCard, baselineWatermark });
        return;
      }
      const lastReply = await driver.getLastReply(sessionId);
      if (lastReply.found && lastReply.watermark > baselineWatermark && (sawRunning || Date.now() - startedAt > 2500)) {
        log('poller detected completed turn:', ref.slice(0, 20), 'watermark:', lastReply.watermark);
        stopWatch('antigravity', sessionId);
        await deliverAgyReplyIfNew(sessionId);
      } else {
        await patchIntermediateProgressAgy(sessionId, { ensureCard: false, baselineWatermark });
      }
    } catch (e) {
      log('watch error:', e?.message || e);
    } finally {
      tickBusy = false;
    }
  }, 2500);

  activeWatchers.set(ref, { timer, startedAt, baselineWatermark });
}

function startWatchLiveSession(driverId, sessionId, baselineWatermark) {
  stopWatch(driverId, sessionId);
  const ref = makeSessionRef(driverId, sessionId);
  const driver = getDriver(driverId);
  if (!driver || typeof driver.getLiveActivity !== 'function') return;

  const startedAt = Date.now();
  const maxDurationMs = 15 * 60 * 1000;
  let sawRunning = false;
  let tickBusy = false;

  const timer = setInterval(async () => {
    if (tickBusy) return;
    tickBusy = true;
    try {
      if (Date.now() - startedAt > maxDurationMs) {
        log('live watch timeout for', ref.slice(0, 24));
        stopWatch(driverId, sessionId);
        return;
      }
      const bindings = store.findBindingsBySession(driverId, sessionId);
      if (!bindings.length) {
        stopWatch(driverId, sessionId);
        return;
      }
      const watchedBindings = bindings.filter((b) => !activeSubprocessRuns.has(b.bindingKey));
      if (!watchedBindings.length) {
        stopWatch(driverId, sessionId);
        return;
      }

      const [sessRes, activity] = await Promise.all([
        driver.getSession(sessionId),
        driver.getLiveActivity(sessionId),
      ]);
      const isRunning = sessRes?.session?.runState === 'RUN_STATE_RUNNING' || Boolean(activity?.running);

      if (isRunning) {
        sawRunning = true;
        for (const binding of watchedBindings) {
          const fresh = store.getBinding(binding.bindingKey);
          if (!fresh || activeSubprocessRuns.has(fresh.bindingKey)) continue;
          if (!fresh.activeTurn) {
            await ensurePendingCardForWatchedTurn(fresh, {
              promptText: activity?.promptText || '',
              intermediateText: activity?.text || '',
              baselineWatermark,
            });
            continue;
          }
          if (!fresh.activeTurn.watched || !fresh.activeTurn.cardMessageId) continue;
          if (activity?.promptText && !fresh.activeTurn.promptText) {
            fresh.activeTurn.promptText = activity.promptText;
          }
          const nextText = String(activity?.text || '').trim();
          const hasNew = Boolean(nextText && nextText !== (fresh.activeTurn.intermediateText || ''));
          const heartbeat = Date.now() - (fresh.activeTurn.lastPatchAt || 0) >= 10000;
          if (hasNew) {
            await patchPendingCardOnBinding(fresh, { intermediateText: nextText });
          } else if (heartbeat) {
            await patchPendingCardOnBinding(fresh, {});
          }
        }
        return;
      }

      // Session is now IDLE
      const lastReply = await driver.getLastReply(sessionId);
      const hasNewReply = Boolean(lastReply.found && lastReply.watermark > baselineWatermark);
      if (hasNewReply || sawRunning) {
        stopWatch(driverId, sessionId);
        if (lastReply.found && lastReply.watermark >= 0) {
          store.setWatermark(driverId, sessionId, lastReply.watermark);
        }
        for (const binding of watchedBindings) {
          const fresh = store.getBinding(binding.bindingKey);
          if (!fresh || activeSubprocessRuns.has(fresh.bindingKey)) continue;
          if (!fresh.activeTurn?.watched && !hasNewReply) continue;
          if (fresh.activeTurn && !fresh.activeTurn.promptText && lastReply.lastUserInput) {
            fresh.activeTurn.promptText = lastReply.lastUserInput;
          }
          if (lastReply.found && lastReply.content) {
            await finalizeTurnCardOnBinding(fresh, {
              replyText: lastReply.content,
              model: lastReply.model || driverId,
              createdAt: lastReply.createdAt,
            });
          } else if (fresh.activeTurn?.watched) {
            await finalizeTurnCardOnBinding(fresh, {
              replyText: '（原会话本轮已结束，暂无新增文本回复）',
              model: lastReply.model || driverId,
              createdAt: new Date().toISOString(),
            });
          }
        }
        return;
      }

      if (Date.now() - startedAt > 10000) {
        stopWatch(driverId, sessionId);
      }
    } catch (e) {
      log('live watch error:', e?.message || e);
    } finally {
      tickBusy = false;
    }
  }, 2500);

  activeWatchers.set(ref, { timer, startedAt, baselineWatermark });
}

function stopSubprocessRun(bindingKey) {
  const existing = activeSubprocessRuns.get(bindingKey);
  if (existing) {
    if (existing.heartbeatTimer) clearInterval(existing.heartbeatTimer);
    if (existing.progressTimer) clearTimeout(existing.progressTimer);
    activeSubprocessRuns.delete(bindingKey);
    try {
      existing.cancel?.();
    } catch {}
  }
}

// --- Unified Attach & Turn Dispatch ---

async function attachBinding({ driverId, sessionId, chatContext, larkAppId, ownerOpenId, cardMessageId = '' }) {
  const driver = getDriver(driverId);
  if (!driver) return { ok: false, error: `未知 Harness 驱动：${driverId}` };

  const sessRes = await driver.getSession(sessionId);
  if (!sessRes.ok || !sessRes.session) {
    return { ok: false, error: sessRes.error || `未找到该 ${driver.displayName} 会话` };
  }
  const session = sessRes.session;
  if (session.locked && !session.live) {
    return {
      ok: false,
      error: `${driver.displayName} 会话正被 DSH Desktop 或其他进程占用，请先关闭对应会话后再续接。`,
    };
  }
  const num = store.ensureNum(driver.id, session.id);
  const bindingKey = computeBindingKey({ larkAppId, ...chatContext });
  const lastReply = await driver.getLastReply(session.id);

  if (lastReply.found && lastReply.watermark >= 0) {
    store.setWatermark(driver.id, session.id, lastReply.watermark);
  }

  const prevBinding = store.getBinding(bindingKey);
  if (prevBinding && prevBinding.lastInteractiveCard?.messageId && prevBinding.lastInteractiveCard.messageId !== cardMessageId) {
    await freezePreviousCard(prevBinding, cardMessageId);
  }

  const binding = store.setBinding({
    bindingKey,
    driverId: driver.id,
    sessionId: session.id,
    num,
    title: session.title,
    workspace: session.workspace || '',
    workspaceName: session.workspaceName || '',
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
          title: session.title,
          workspaceName: session.workspaceName || '',
          lastReply: lastReply.found
            ? { found: true, content: lastReply.content, createdAt: lastReply.createdAt }
            : { found: false },
        }
      : null,
  });

  if (session.runState === 'RUN_STATE_RUNNING') {
    if (driver.id === 'antigravity') {
      startWatchAgy(session.id, lastReply.watermark, { ensureCard: true });
    } else if (typeof driver.getLiveActivity === 'function') {
      startWatchLiveSession(driver.id, session.id, lastReply.watermark);
    }
  }

  const card = buildAttachedCard({
    binding,
    num,
    session,
    lastReply,
    statusNote: !sessRes.online
      ? `⚠️ ${driver.displayName} 当前离线，请确认对应本地服务或 CLI 可用。`
      : session.runState === 'RUN_STATE_RUNNING'
        ? '🔵 检测到原会话正在运行，将在下方实时同步执行过程并在完成后更新回复。'
        : '',
    frozen: false,
  });

  return { ok: true, binding, num, session, card };
}

async function beginTurnOnBinding(binding, text, { senderLabel = '飞书', inlineCardMessageId = '' } = {}) {
  const driver = getDriver(binding.driverId);
  if (!driver) return { ok: false, error: `未知驱动：${binding.driverId}` };

  const currentReply = await driver.getLastReply(binding.sessionId);
  const baselineWatermark = Math.max(
    store.getWatermark(binding.driverId, binding.sessionId),
    currentReply.watermark ?? -1
  );
  store.setWatermark(binding.driverId, binding.sessionId, baselineWatermark);

  freezePreviousCard(binding, inlineCardMessageId).catch((e) => log('freeze async err:', e?.message || e));

  const num = store.ensureNum(binding.driverId, binding.sessionId);
  const pendingCard = buildPendingTurnCard({
    binding,
    num,
    promptText: text,
    elapsedSec: 0,
  });

  const sent = await sendFeishuCard({
    larkAppId: binding.larkAppId,
    chatId: binding.chatId,
    anchor: binding.anchor,
    card: pendingCard,
  });
  if (!sent.ok) log('sendFeishuCard pending turn failed:', sent.error);

  const startedAt = Date.now();
  const runId = randomUUID();
  binding.lastTurnRunId = runId;
  binding.activeTurn = {
    runId,
    cardMessageId: sent.ok ? sent.messageId : '',
    promptText: text,
    startedAt,
    baselineWatermark,
    lastPatchedWatermark: -1,
    lastPatchAt: startedAt,
    intermediateText: '',
  };
  store.setBinding(binding);

  if (driver.mode === 'push') {
    const singleLine = String(text || '').replace(/\s+/g, ' ').trim();
    const preview = singleLine.length > 72 ? `${singleLine.slice(0, 71)}…` : singleLine;
    const displayTitle = `[${senderLabel}] ${preview || '新消息'}`;

    const sendRes = await driver.sendMessage(binding.sessionId, text, { title: displayTitle });
    if (!sendRes.ok) {
      const errMsg = sendRes.error || sendRes.data?.error || `${driver.displayName} 发送失败`;
      await patchPendingCardOnBinding(binding, { errorText: errMsg });
      binding.activeTurn = null;
      store.setBinding(binding);
      return { ok: false, error: errMsg };
    }
    startWatchAgy(binding.sessionId, baselineWatermark);
    return { ok: true, cardMessageId: binding.activeTurn.cardMessageId };
  }

  // Subprocess-backed drivers (Codex, DeepSeek Harness)
  stopWatch(binding.driverId, binding.sessionId);
  stopSubprocessRun(binding.bindingKey);
  let lastProgressPatch = 0;
  let pendingProgressText = null;
  let progressTimer = null;

  const flushProgress = () => {
    progressTimer = null;
    if (pendingProgressText === null) return;
    const textToPatch = pendingProgressText;
    pendingProgressText = null;
    lastProgressPatch = Date.now();
    const current = store.getBinding(binding.bindingKey);
    if (current?.activeTurn?.runId === runId) {
      patchPendingCardOnBinding(current, { intermediateText: textToPatch }).catch(() => {});
    }
  };

  const heartbeatTimer = setInterval(() => {
    const current = store.getBinding(binding.bindingKey);
    if (!current?.activeTurn || current.activeTurn.runId !== runId) {
      clearInterval(heartbeatTimer);
      if (progressTimer) clearTimeout(progressTimer);
      return;
    }
    if (Date.now() - (current.activeTurn.lastPatchAt || 0) >= 10000) {
      patchPendingCardOnBinding(current, {}).catch(() => {});
    }
  }, 5000);

  const handle = driver.runTurn(binding.sessionId, text, {
    workspace: binding.workspace,
    runId,
    callbackUrl: `http://127.0.0.1:${PORT}/internal/dsh-stop`,
    callbackToken: INTERNAL_TOKEN,
    onProgress: (partialText) => {
      pendingProgressText = partialText;
      const elapsed = Date.now() - lastProgressPatch;
      if (elapsed >= 2500) {
        if (progressTimer) {
          clearTimeout(progressTimer);
          progressTimer = null;
        }
        flushProgress();
      } else if (!progressTimer) {
        progressTimer = setTimeout(flushProgress, Math.max(200, 2500 - elapsed));
        progressTimer.unref?.();
        const activeRun = activeSubprocessRuns.get(binding.bindingKey);
        if (activeRun && activeRun.runId === runId) activeRun.progressTimer = progressTimer;
      }
    },
    onComplete: async ({ content, model, createdAt }) => {
      clearInterval(heartbeatTimer);
      if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      pendingProgressText = null;
      if (activeSubprocessRuns.get(binding.bindingKey)?.runId === runId) {
        activeSubprocessRuns.delete(binding.bindingKey);
      }
      const current = store.getBinding(binding.bindingKey);
      if (!current || current.activeTurn?.runId !== runId) return;
      await finalizeTurnCardOnBinding(current, {
        replyText: content,
        model: model || driver.id,
        createdAt,
      });
    },
    onError: async (errMsg) => {
      clearInterval(heartbeatTimer);
      if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      pendingProgressText = null;
      if (activeSubprocessRuns.get(binding.bindingKey)?.runId === runId) {
        activeSubprocessRuns.delete(binding.bindingKey);
      }
      const current = store.getBinding(binding.bindingKey);
      if (!current || current.activeTurn?.runId !== runId) return;
      await patchPendingCardOnBinding(current, { errorText: errMsg });
      const latest = store.getBinding(binding.bindingKey);
      if (!latest || latest.activeTurn?.runId !== runId) return;
      latest.activeTurn = null;
      store.setBinding(latest);
    },
  });

  activeSubprocessRuns.set(binding.bindingKey, { runId, cancel: handle?.cancel, heartbeatTimer, progressTimer });
  return { ok: true, cardMessageId: binding.activeTurn.cardMessageId };
}

// --- Botmux Command & Card Action Handlers ---

async function handleCommand(body) {
  const { privileges, args = '', chat = {}, sender = {}, larkAppId = '', eventId = '' } = body || {};
  if (!privileges?.canOperate) {
    return {
      schemaVersion: 1,
      reply: { text: '仅限本机 Owner 操作本地 Harness 会话桥接。' },
    };
  }

  const chatContext = {
    chatId: chat.chatId || '',
    chatType: chat.chatType || 'group',
    anchor: chat.anchor || '',
    eventId: eventId || '',
  };
  const bindingKey = computeBindingKey({ larkAppId, ...chatContext });
  const currentBinding = store.getBinding(bindingKey);
  const botDefaultDriver = resolveDefaultDriverForBot(larkAppId);
  const botCfg = getBotConfig(larkAppId);

  const trimmed = String(args || '').trim();
  const spaceIdx = trimmed.indexOf(' ');
  const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

  const renderList = async (rawListArgs) => {
    const parsed = parseListArgs(rawListArgs, botDefaultDriver);
    const listResult = await listSessionsAcrossDrivers({
      harness: parsed.harness,
      limit: parsed.limit,
      page: parsed.page,
      query: parsed.query,
    });
    const autoNote =
      !parsed.harnessExplicit && botCfg?.cliId && parsed.harness !== 'all'
        ? `已按本 Bot (${botCfg.cliId}) 自动匹配`
        : '';
    const card = buildSessionListCard({
      listResult,
      store,
      currentBinding,
      chatContext,
      larkAppId,
      autoSelectedNote: autoNote,
    });
    return { schemaVersion: 1, reply: { card } };
  };

  if (!sub || sub === 'list' || sub === 'ls') {
    return renderList(sub ? rest : '');
  }

  // Shorthand: `/hb 5` or `/hb codex 5` or `/hb all`
  if (/^\d+$/.test(sub) || normalizeHarnessFilter(sub)) {
    return renderList(trimmed);
  }

  if (sub === 'use' || sub === 'attach' || sub === 'bind') {
    if (!rest) {
      return {
        schemaVersion: 1,
        reply: { text: '用法：`/hb use <编号或会话ID前缀>`，或先发 `/hb list 5` 在卡片上直接点击「续接」。' },
      };
    }
    let target = store.resolveRefByQuery(rest, botDefaultDriver === 'all' ? '' : botDefaultDriver);
    if (!target) {
      const searchRes = await listSessionsAcrossDrivers({
        harness: 'all',
        limit: 20,
        query: rest,
        page: 1,
      });
      if (searchRes.items.length === 1) {
        target = { driverId: searchRes.items[0].driverId, sessionId: searchRes.items[0].id };
      } else {
        const prefixHit = searchRes.items.find((i) => i.id.toLowerCase().startsWith(rest.toLowerCase()));
        if (prefixHit) target = { driverId: prefixHit.driverId, sessionId: prefixHit.id };
      }
    }
    if (!target) {
      return { schemaVersion: 1, reply: { text: `未找到编号或 ID 为 \`${rest}\` 的会话。请先发 \`/hb list 8\` 查看编号。` } };
    }
    const res = await attachBinding({
      driverId: target.driverId,
      sessionId: target.sessionId,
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
      stopSubprocessRun(bindingKey);
      stopWatch(prev.driverId, prev.sessionId);
      await freezePreviousCard(prev);
    }
    const removed = store.deleteBinding(bindingKey);
    if (!removed) {
      return { schemaVersion: 1, reply: { text: '当前飞书话题未绑定任何本机 Harness 会话。' } };
    }
    const card = buildDetachedCard({
      prevTitle: prev?.title || '',
      prevDriverId: prev?.driverId || botDefaultDriver,
      chatContext,
      larkAppId,
    });
    return { schemaVersion: 1, reply: { card } };
  }

  if (sub === 'status' || sub === 'current') {
    const healthMap = await getAllDriversHealth();
    const healthLines = Object.values(healthMap).map(
      (h) => `- **${h.displayName}** (${h.shortLabel})：${h.ok ? '🟢 在线' : '🔴 离线'}（${h.detail || '-'}）`
    );
    if (!currentBinding) {
      return {
        schemaVersion: 1,
        reply: {
          text: [
            `**Harness Bridge 状态**（本 Bot 默认驱动：\`${botDefaultDriver}\`）`,
            ...healthLines,
            `- 当前话题：未绑定本机会话（全部活跃绑定：${store.listBindings().length}）`,
            '发 `/hb list 5` 即可在卡片上选择会话续接。',
          ].join('\n'),
        },
      };
    }
    const driver = getDriver(currentBinding.driverId);
    const sessRes = driver ? await driver.getSession(currentBinding.sessionId) : { ok: false };
    const lastReply = driver ? await driver.getLastReply(currentBinding.sessionId) : { found: false };
    const card = buildAttachedCard({
      binding: currentBinding,
      num: store.ensureNum(currentBinding.driverId, currentBinding.sessionId),
      session: sessRes.session || currentBinding,
      lastReply,
      statusNote: healthMap[currentBinding.driverId]?.ok
        ? `${healthMap[currentBinding.driverId].displayName} 正常在线`
        : '⚠️ 对应驱动当前离线',
      frozen: false,
    });
    return { schemaVersion: 1, reply: { card } };
  }

  if (sub === 'history' || sub === 'h') {
    if (!currentBinding) {
      return { schemaVersion: 1, reply: { text: '当前飞书话题尚未续接本机会话。请先发 `/hb list 5` 选择后再查看历史多轮。' } };
    }
    const driver = getDriver(currentBinding.driverId);
    if (!driver || typeof driver.getRecentTurns !== 'function') {
      return { schemaVersion: 1, reply: { text: `当前驱动 ${currentBinding.driverId} 暂不支持多轮历史查询。` } };
    }
    const page = /^\d+$/.test(rest) ? Math.max(1, Number(rest)) : 1;
    const historyResult = await driver.getRecentTurns(currentBinding.sessionId, { page, pageSize: 3 });
    const card = buildHistoryCard({
      binding: currentBinding,
      num: store.ensureNum(currentBinding.driverId, currentBinding.sessionId),
      historyResult,
    });
    return { schemaVersion: 1, reply: { card } };
  }

  if (sub === 'send' || sub === 's') {
    if (!currentBinding) {
      return { schemaVersion: 1, reply: { text: '当前飞书话题尚未续接本机会话。请先发 `/hb list 5` 选择。' } };
    }
    if (!rest) {
      return { schemaVersion: 1, reply: { text: '用法：`/hb send <续聊内容>`（绑定后也可直接发消息）。' } };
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
          '**Harness Bridge 统一指令 `/hb`**（自动按当前 Bot 绑定的 Harness 筛选）',
          '- `/hb list [n]` 或 `/hb 5`：列出本 Bot 对应 Harness 的近 n 条本机会话，卡片顶部可一键切换 `全部 | AGY | Codex | DSH`',
          '- `/hb list [all|agy|codex|dsh] [n] [关键词]`：指定驱动或关键词筛选',
          '- `/hb use <编号>`：按编号续接并查看历史回顾',
          '- 绑定后**直接在本话题发消息**或用最新卡片输入框提交，每轮生成 1 张问答卡（回显提问、实时显示工具调用/推理执行过程并在完成后更新结果，旧卡自动冻结）',
          '- `/hb history [页码]`：分页查看当前已续接会话的多轮历史问答（也可点卡片上的「📜 历史多轮」）',
          '- `/hb send <内容>`：显式发送续聊（适合发送 `/` 开头内容）',
          '- `/hb status`：查看全部驱动健康状态与当前绑定',
          '- `/hb detach`：断开续接，恢复正常 Bot 对话',
        ].join('\n'),
      },
    };
  }

  return {
    schemaVersion: 1,
    reply: { text: `未知子命令 \`${sub}\`。发 \`/hb list 5\` 查看本机会话，或 \`/hb help\` 查看用法。` },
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
      ack: { toast: { type: 'error', content: '仅限本机 Owner 操作 Harness Bridge' } },
    };
  }

  const info = extractCardActionInfo(body);
  log('card-action:', info.actionName, 'app:', info.larkAppId, 'chatId:', info.chatId, 'anchor:', info.anchor);

  const chatContext = {
    chatId: info.chatId,
    chatType: info.chatType,
    anchor: info.anchor,
    eventId: info.eventId,
  };

  if (info.actionName === 'harness-bridge.list') {
    const harness = normalizeHarnessFilter(info.val.harness) || resolveDefaultDriverForBot(info.larkAppId);
    const listResult = await listSessionsAcrossDrivers({
      harness,
      limit: Number(info.val.limit || 8),
      page: Number(info.val.page || 1),
      query: String(info.val.query || ''),
    });
    const bindingKey = computeBindingKey({ larkAppId: info.larkAppId, ...chatContext });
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
        toast: { type: 'info', content: `${listResult.harnessLabel} · 第 ${listResult.page}/${listResult.totalPages} 页` },
        card,
      },
    };
  }

  if (info.actionName === 'harness-bridge.attach') {
    const driverId = String(info.val.driverId || '').trim();
    const sessionId = String(info.val.sid || '').trim();
    if (!driverId || !sessionId) {
      return { schemaVersion: 1, ack: { toast: { type: 'error', content: '缺少驱动或会话 ID' } } };
    }
    const res = await attachBinding({
      driverId,
      sessionId,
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

  if (info.actionName === 'harness-bridge.detach') {
    const bindingKey = String(info.val.bindingKey || computeBindingKey({ larkAppId: info.larkAppId, ...chatContext }));
    const prev = store.getBinding(bindingKey);
    if (prev) {
      stopSubprocessRun(bindingKey);
      stopWatch(prev.driverId, prev.sessionId);
    }
    store.deleteBinding(bindingKey);
    const card = buildDetachedCard({
      prevTitle: prev?.title || '',
      prevDriverId: prev?.driverId || resolveDefaultDriverForBot(info.larkAppId),
      chatContext,
      larkAppId: info.larkAppId,
    });
    return {
      schemaVersion: 1,
      ack: {
        toast: { type: 'success', content: '已断开续接，恢复正常 Bot 对话' },
        card,
      },
    };
  }

  if (info.actionName === 'harness-bridge.history') {
    const bindingKey = String(info.val.bindingKey || computeBindingKey({ larkAppId: info.larkAppId, ...chatContext }));
    const binding =
      store.getBinding(bindingKey) ||
      (info.val.driverId && info.val.sid ? store.findBindingsBySession(info.val.driverId, info.val.sid)[0] : null);
    if (!binding) {
      return { schemaVersion: 1, ack: { toast: { type: 'warning', content: '当前会话已断开绑定' } } };
    }
    const driver = getDriver(binding.driverId);
    if (!driver || typeof driver.getRecentTurns !== 'function') {
      return { schemaVersion: 1, ack: { toast: { type: 'warning', content: '当前驱动暂不支持历史多轮查询' } } };
    }
    const page = Math.max(1, Number(info.val.page || 1));
    const pageSize = Math.min(Math.max(Number(info.val.pageSize || 3), 1), 6);
    const historyResult = await driver.getRecentTurns(binding.sessionId, { page, pageSize });
    const card = buildHistoryCard({
      binding,
      num: store.ensureNum(binding.driverId, binding.sessionId),
      historyResult,
    });
    return {
      schemaVersion: 1,
      ack: {
        toast: {
          type: 'info',
          content: historyResult.total
            ? `历史多轮 · 共 ${historyResult.total} 轮（第 ${historyResult.page}/${historyResult.totalPages} 页）`
            : '暂无历史完成轮次',
        },
        card,
      },
    };
  }

  if (info.actionName === 'harness-bridge.refresh') {
    const bindingKey = String(info.val.bindingKey || computeBindingKey({ larkAppId: info.larkAppId, ...chatContext }));
    const binding =
      store.getBinding(bindingKey) ||
      (info.val.driverId && info.val.sid ? store.findBindingsBySession(info.val.driverId, info.val.sid)[0] : null);
    if (!binding) {
      return { schemaVersion: 1, ack: { toast: { type: 'warning', content: '当前会话已断开绑定' } } };
    }
    const driver = getDriver(binding.driverId);
    const sessRes = driver ? await driver.getSession(binding.sessionId) : { ok: false };
    const lastReply = driver ? await driver.getLastReply(binding.sessionId) : { found: false };
    if (info.openMessageId) {
      binding.lastInteractiveCard = {
        messageId: info.openMessageId,
        kind: 'attached',
        title: sessRes.session?.title || binding.title,
        workspaceName: sessRes.session?.workspaceName || binding.workspaceName,
        lastReply: lastReply.found
          ? { found: true, content: lastReply.content, createdAt: lastReply.createdAt }
          : { found: false },
      };
      store.setBinding(binding);
    }
    if (sessRes.session?.runState === 'RUN_STATE_RUNNING') {
      const ref = makeSessionRef(binding.driverId, binding.sessionId);
      if (!activeWatchers.has(ref) && !activeSubprocessRuns.has(binding.bindingKey)) {
        if (binding.driverId === 'antigravity') {
          startWatchAgy(binding.sessionId, lastReply.watermark, { ensureCard: true });
        } else if (typeof driver?.getLiveActivity === 'function') {
          startWatchLiveSession(binding.driverId, binding.sessionId, lastReply.watermark);
        }
      }
    }
    const card = buildAttachedCard({
      binding,
      num: store.ensureNum(binding.driverId, binding.sessionId),
      session: sessRes.session || binding,
      lastReply,
      statusNote:
        sessRes.session?.runState === 'RUN_STATE_RUNNING'
          ? '🔵 检测到原会话正在运行，将在下方实时同步执行过程并在完成后更新回复。'
          : '',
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

  if (info.actionName.startsWith('harness-bridge.reply')) {
    const replyText = String(info.formValue?.reply_text || '').trim();
    if (!replyText) {
      return { schemaVersion: 1, ack: { toast: { type: 'warning', content: '请输入续聊内容' } } };
    }
    const suffix = info.actionName.replace(/^harness-bridge\.reply\.?/, '').trim();
    let binding = null;
    if (info.val.bindingKey) {
      binding = store.getBinding(info.val.bindingKey);
    }
    if (!binding && suffix) {
      const target = store.resolveRefByQuery(suffix);
      if (target) {
        const candidates = store.findBindingsBySession(target.driverId, target.sessionId);
        binding =
          candidates.find((b) => (!info.larkAppId || b.larkAppId === info.larkAppId) && (!info.chatId || b.chatId === info.chatId)) ||
          candidates[0] ||
          null;
      }
    }
    if (!binding && info.chatId) {
      binding = store.getBinding(computeBindingKey({ larkAppId: info.larkAppId, ...chatContext }));
    }
    if (!binding) {
      return { schemaVersion: 1, ack: { toast: { type: 'error', content: '未找到已绑定的本机会话，请先 /hb list 选择' } } };
    }

    let frozenClickedCard = null;
    if (info.openMessageId && binding.lastInteractiveCard?.messageId === info.openMessageId) {
      frozenClickedCard = buildFrozenCardFromSnapshot(binding, binding.lastInteractiveCard);
    } else if (info.openMessageId) {
      const driver = getDriver(binding.driverId);
      const lastReply = driver ? await driver.getLastReply(binding.sessionId) : { found: false };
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

  const larkAppId = String(body?.larkAppId || '').trim();
  const chatId = String(body?.chatId || '').trim();
  if (!chatId) return { decision: 'allow' };

  const chatBindings = store
    .listBindings()
    .filter((b) => b.chatId === chatId && (!larkAppId || b.larkAppId === larkAppId));
  if (!chatBindings.length) {
    return { decision: 'allow' };
  }

  let rootId = String(body?.rootId || body?.rootMessageId || body?.root_id || '').trim();
  let anchor = String(body?.anchor || '').trim();
  let parentId = String(body?.parentId || body?.parent_id || '').trim();

  const hasThreadBinding = chatBindings.some((b) => b.bindingKey.startsWith('thread:'));
  if (hasThreadBinding && !rootId && !anchor && body?.messageId) {
    const meta = await fetchMessageThreadMeta({ larkAppId, messageId: body.messageId });
    if (meta.ok) {
      rootId = meta.rootId || rootId;
      parentId = meta.parentId || parentId;
    }
  }

  const binding = store.findBindingForPrompt({
    larkAppId,
    chatId,
    rootId,
    anchor,
    parentId,
    senderOpenId: body?.senderOpenId || '',
  });

  if (!binding) {
    return { decision: 'allow' };
  }

  log('prompt-gate intercept ->', binding.driverId, binding.sessionId.slice(0, 8), 'bindingKey:', binding.bindingKey);
  beginTurnOnBinding(binding, content, { senderLabel: '飞书' }).catch((e) =>
    log('beginTurnOnBinding async err:', e?.message || e)
  );
  return {
    decision: 'deny',
    reason: `✅ 已转交本机 ${getDriver(binding.driverId)?.displayName || binding.driverId}（#${binding.num}），进度与回复见下方卡片。发 /hb detach 切回原 Bot。`,
  };
}

async function handleAgyStop(body) {
  const sessionId = String(body?.conversationId || '').trim();
  const fullyIdle = body?.fullyIdle !== false;
  const transcriptPath = String(body?.transcriptPath || '');
  const terminationReason = String(body?.terminationReason || '');
  if (!sessionId) return { ok: true, ignored: true };
  if (!store.findBindingsBySession('antigravity', sessionId).length) {
    return { ok: true, ignored: true, reason: 'unbound' };
  }
  if (!fullyIdle) {
    log('agy-stop (intermediate, fullyIdle=false) for:', sessionId.slice(0, 8));
    await new Promise((r) => setTimeout(r, 250));
    await patchIntermediateProgressAgy(sessionId, { transcriptPath });
    return { ok: true, intermediatePatched: true };
  }
  log('agy-stop (final, fullyIdle=true) for:', sessionId.slice(0, 8), 'reason:', terminationReason);
  await new Promise((r) => setTimeout(r, 300));
  const res = await deliverAgyReplyIfNew(sessionId, { transcriptPath, terminationReason });
  return { ok: true, ...res };
}

async function handleDshStop(body) {
  const sessionId = String(body?.sessionId || '').trim();
  const runId = String(body?.runId || '').trim();
  if (!sessionId || !runId) return { ok: false, ignored: true, reason: 'missing_ids' };

  const bindings = store.findBindingsBySession('dsh', sessionId);
  let delivered = 0;
  for (const binding of bindings) {
    if (!binding.activeTurn || binding.activeTurn.runId !== runId) continue;
    const existing = activeSubprocessRuns.get(binding.bindingKey);
    if (existing?.runId === runId) {
      if (existing.heartbeatTimer) clearInterval(existing.heartbeatTimer);
      if (existing.progressTimer) clearTimeout(existing.progressTimer);
      activeSubprocessRuns.delete(binding.bindingKey);
    }
    if (body.type === 'done') {
      await finalizeTurnCardOnBinding(binding, {
        replyText:
          String(body.content || '').trim() ||
          '（DeepSeek Harness 已完成本轮执行，无额外文本输出）',
        model: String(body.model || 'dsh'),
        createdAt: new Date().toISOString(),
      });
      delivered += 1;
    } else {
      const error = body.error && typeof body.error === 'object' ? body.error : {};
      const message = String(
        error.message || body.message || 'DeepSeek Harness 执行失败'
      );
      await patchPendingCardOnBinding(binding, { errorText: message });
      const latest = store.getBinding(binding.bindingKey);
      if (latest?.activeTurn?.runId === runId) {
        latest.activeTurn = null;
        store.setBinding(latest);
      }
      delivered += 1;
    }
  }
  if (!delivered) log('dsh-stop ignored (no active matching turn):', sessionId.slice(0, 12), runId.slice(0, 8));
  return { ok: true, delivered, ignored: delivered === 0 };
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
      const drivers = await getAllDriversHealth();
      return send(200, {
        ok: true,
        pluginId: 'harness-bridge',
        pid: process.pid,
        port: PORT,
        drivers: Object.fromEntries(Object.entries(drivers).map(([k, v]) => [k, { ok: v.ok, detail: v.detail }])),
        bindingsCount: store.listBindings().length,
      });
    }

    if (req.method === 'GET' && url.pathname === '/status') {
      if (!isAuthorizedBotmux(req) && !isAuthorizedInternal(req)) {
        return send(401, { ok: false, error: 'unauthorized' });
      }
      const [drivers, listRes] = await Promise.all([
        getAllDriversHealth(),
        listSessionsAcrossDrivers({ harness: 'all', limit: 20, page: 1 }),
      ]);
      return send(200, {
        ok: true,
        drivers,
        bindings: store.listBindings(),
        sessions: listRes.items.map((item) => ({
          ...item,
          num: store.ensureNum(item.driverId, item.id),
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
        stopSubprocessRun(key);
        stopWatch(prev.driverId, prev.sessionId);
        await freezePreviousCard(prev);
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

    if (req.method === 'POST' && url.pathname === '/internal/dsh-stop') {
      if (!isAuthorizedInternal(req)) return send(401, { ok: false, error: 'unauthorized' });
      const body = await readJson(req);
      const out = await handleDshStop(body);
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
