import { DRIVERS, getDriver } from '../drivers/registry.js';

function formatTimeCST(isoStr) {
  if (!isoStr) return '-';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr).slice(0, 16);
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return fmt.format(d).replace(/\//g, '-');
}

function escapeMdTitle(str) {
  return String(str || '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(str, maxLen) {
  const s = String(str || '');
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

function formatDuration(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  if (n < 60) return `${n}s`;
  const m = Math.floor(n / 60);
  const r = n % 60;
  return r ? `${m}m${r}s` : `${m}m`;
}

function driverShortLabel(driverId) {
  return getDriver(driverId)?.shortLabel || String(driverId || '').toUpperCase();
}

function driverDisplayName(driverId) {
  return getDriver(driverId)?.displayName || String(driverId || '');
}

function buildPromptBlock(promptText) {
  const clean = String(promptText || '').trim();
  if (!clean) return null;
  if (clean.length <= 500) {
    const quoted = clean
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n');
    return {
      tag: 'markdown',
      content: `💬 **你的提问**\n${quoted}`,
    };
  }
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: {
        tag: 'plain_text',
        content: `💬 你的提问：${escapeMdTitle(truncateText(clean, 50))}`,
      },
    },
    border: { color: 'grey', corner_radius: '5px' },
    elements: [{ tag: 'markdown', content: truncateText(clean, 2400) }],
  };
}

export function splitMarkdownSafe(text, maxChars = 3400) {
  const raw = String(text || '').trim();
  if (!raw) return ['（本轮无文本输出）'];
  if (raw.length <= maxChars) return [raw];

  const lines = raw.split('\n');
  const chunks = [];
  let buf = [];
  let bufLen = 0;
  let openFence = null;

  const flush = () => {
    if (!buf.length) return;
    let chunk = buf.join('\n');
    if (openFence !== null) chunk += '\n```';
    chunks.push(chunk);
    buf = [];
    bufLen = 0;
    if (openFence !== null) {
      const reopen = '```' + openFence;
      buf.push(reopen);
      bufLen += reopen.length + 1;
    }
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^```([^\s`]*)/);
    if (bufLen + line.length + 1 > maxChars && buf.length > 0) {
      flush();
    }
    buf.push(line);
    bufLen += line.length + 1;
    if (fenceMatch) {
      if (openFence === null) openFence = fenceMatch[1] || '';
      else openFence = null;
    }
  }
  if (buf.length > 0) {
    let chunk = buf.join('\n');
    if (openFence !== null) chunk += '\n```';
    chunks.push(chunk);
  }
  return chunks;
}

export function buildSessionListCard({
  listResult,
  store,
  currentBinding,
  chatContext,
  larkAppId,
  autoSelectedNote = '',
}) {
  const { harness, harnessLabel, online, healthMap, total, page, totalPages, limit, query, items } = listResult;
  const elements = [];

  // Filter pill bar: 全部 | AGY | Codex | DSH
  const filterTabs = [
    { id: 'all', label: '全部' },
    ...DRIVERS.map((d) => ({
      id: d.id,
      label: `${healthMap?.[d.id]?.ok ? '🟢' : '⚪'} ${d.shortLabel}`,
    })),
  ];

  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '6px',
    columns: filterTabs.map((tab) => ({
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: tab.label },
          type: harness === tab.id ? 'primary_filled' : 'default',
          size: 'tiny',
          behaviors: [
            {
              type: 'callback',
              value: {
                action: 'harness-bridge.list',
                harness: tab.id,
                page: 1,
                limit,
                query,
                chatId: chatContext.chatId,
                chatType: chatContext.chatType,
                anchor: chatContext.anchor || '',
                eventId: chatContext.eventId || '',
                larkAppId: larkAppId || '',
              },
            },
          ],
        },
      ],
    })),
  });

  if (!online && harness === 'antigravity') {
    elements.push({
      tag: 'markdown',
      content:
        '⚠️ **Antigravity Sidecar 当前未连接**（仅展示只读缓存列表）。请确认本机 Antigravity Desktop App 正在运行且 `botmux-agy-bridge` Sidecar 已启用。',
    });
  } else if (!online && harness !== 'all') {
    elements.push({
      tag: 'markdown',
      content: `⚠️ **${harnessLabel} 驱动当前不可用**：${healthMap?.[harness]?.detail || '未检测到 CLI'}`,
    });
  }

  if (currentBinding) {
    const curNum = store.ensureNum(currentBinding.driverId, currentBinding.sessionId);
    const curTag = driverShortLabel(currentBinding.driverId);
    elements.push({
      tag: 'markdown',
      content: `📌 当前话题已续接：**#${curNum} [${curTag}] ${escapeMdTitle(truncateText(currentBinding.title, 40))}**（直接发消息即可续聊）`,
    });
  }

  const hasLiveDsh = items.some((item) => item.live && item.driverId === 'dsh');
  const hasLiveCodex = items.some((item) => item.live && item.driverId === 'codex');
  if (hasLiveDsh || hasLiveCodex) {
    const note =
      hasLiveDsh && hasLiveCodex
        ? '🟢 桌面端活会话直连已就绪，已打开的会话也可以直接从飞书续接。'
        : hasLiveCodex
          ? '🟢 Codex 活跃会话支持队列直连（`codex queue`），已打开或运行中的会话也可直接从飞书续聊。'
          : '🟢 DSH Desktop 侧桥已连接，桌面端已打开的会话也可以直接从飞书续接。';
    elements.push({
      tag: 'markdown',
      content: note,
    });
  }

  if (items.some((item) => item.locked && !item.live)) {
    elements.push({
      tag: 'markdown',
      content: '🔒 标记为「占用中」的会话正被其他进程打开，需先关闭占用后再续接。',
    });
  }

  elements.push({ tag: 'hr' });

  if (!items.length) {
    elements.push({
      tag: 'markdown',
      content: query
        ? `在 **${harnessLabel}** 中未找到匹配 \`${query}\` 的本机会话。`
        : `当前 **${harnessLabel}** 没有可接入的本机会话（可点击上方切换其它 Harness）。`,
    });
  } else {
    for (const item of items) {
      const num = store.ensureNum(item.driverId, item.id);
      const isCurrent =
        currentBinding &&
        currentBinding.driverId === item.driverId &&
        currentBinding.sessionId === item.id;
      const isRunning = item.runState === 'RUN_STATE_RUNNING';
      const isLocked = Boolean(item.locked);
      const isLive = Boolean(item.live);
      const isBlocked = isLocked && !isLive;
      const statusBadge = isBlocked
        ? '🔒 占用中'
        : isLive
          ? isRunning
            ? '🔵 桌面运行中'
            : '🟢 桌面已打开'
          : isRunning
            ? '🔵 运行中'
            : '🟢 空闲';
      const timeStr = formatTimeCST(item.updateTime);
      const ws = item.workspaceName ? ` · \`${item.workspaceName}\`` : '';
      const shortId = item.id.slice(0, 8);
      const title = escapeMdTitle(truncateText(item.title, 46));
      const tagPrefix = harness === 'all' ? `\`${item.driverLabel}\` ` : '';

      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 5,
            vertical_align: 'center',
            elements: [
              {
                tag: 'markdown',
                content: `**#${num}** ${tagPrefix}${title}\n<font color='grey'>${statusBadge} · ${timeStr}${ws} · ${shortId}</font>`,
              },
            ],
          },
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            vertical_align: 'center',
            elements: [
              {
                tag: 'button',
                text: {
                  tag: 'plain_text',
                  content: isCurrent ? '已续接' : isBlocked ? '占用中' : '续接',
                },
                type: isCurrent || isBlocked ? 'default' : 'primary_filled',
                size: 'small',
                width: 'fill',
                disabled: Boolean(isCurrent || isBlocked),
                behaviors: [
                  {
                    type: 'callback',
                    value: {
                      action: 'harness-bridge.attach',
                      driverId: item.driverId,
                      sid: item.id,
                      num,
                      chatId: chatContext.chatId,
                      chatType: chatContext.chatType,
                      anchor: chatContext.anchor || '',
                      eventId: chatContext.eventId || '',
                      larkAppId: larkAppId || '',
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
    }
  }

  elements.push({ tag: 'hr' });

  const navColumns = [];
  if (page > 1) {
    navColumns.push({
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '⬅️ 上一页' },
          type: 'default',
          size: 'small',
          behaviors: [
            {
              type: 'callback',
              value: {
                action: 'harness-bridge.list',
                harness,
                page: page - 1,
                limit,
                query,
                chatId: chatContext.chatId,
                chatType: chatContext.chatType,
                anchor: chatContext.anchor || '',
                eventId: chatContext.eventId || '',
                larkAppId: larkAppId || '',
              },
            },
          ],
        },
      ],
    });
  }
  if (page < totalPages) {
    navColumns.push({
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '下一页 ➡️' },
          type: 'default',
          size: 'small',
          behaviors: [
            {
              type: 'callback',
              value: {
                action: 'harness-bridge.list',
                harness,
                page: page + 1,
                limit,
                query,
                chatId: chatContext.chatId,
                chatType: chatContext.chatType,
                anchor: chatContext.anchor || '',
                eventId: chatContext.eventId || '',
                larkAppId: larkAppId || '',
              },
            },
          ],
        },
      ],
    });
  }
  navColumns.push({
    tag: 'column',
    width: 'auto',
    elements: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '🔄 刷新' },
        type: 'default',
        size: 'small',
        behaviors: [
          {
            type: 'callback',
            value: {
              action: 'harness-bridge.list',
              harness,
              page,
              limit,
              query,
              chatId: chatContext.chatId,
              chatType: chatContext.chatType,
              anchor: chatContext.anchor || '',
              eventId: chatContext.eventId || '',
              larkAppId: larkAppId || '',
            },
          },
        ],
      },
    ],
  });

  if (currentBinding) {
    navColumns.push({
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '⏏ 断开续接' },
          type: 'danger',
          size: 'small',
          behaviors: [
            {
              type: 'callback',
              value: {
                action: 'harness-bridge.detach',
                bindingKey: currentBinding.bindingKey,
                chatId: chatContext.chatId,
                chatType: chatContext.chatType,
                anchor: chatContext.anchor || '',
                eventId: chatContext.eventId || '',
                larkAppId: larkAppId || '',
              },
            },
          ],
        },
      ],
    });
  }

  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns: navColumns,
  });

  elements.push({
    tag: 'markdown',
    content: `<font color='grey'>第 ${page}/${totalPages} 页 · 共 ${total} 条 · 用法：/hb list [all|agy|codex|dsh] [n] [关键词] 或 /hb use 编号</font>`,
  });

  const subtitleParts = [
    autoSelectedNote || `视图：${harnessLabel}`,
    query ? `关键词「${query}」` : '',
    `每页 ${limit} 条`,
  ].filter(Boolean);

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: online ? 'blue' : 'orange',
      title: {
        tag: 'plain_text',
        content: `Harness Bridge · ${harnessLabel}（近 ${Math.min(limit, total)} 条）`,
      },
      subtitle: { tag: 'plain_text', content: subtitleParts.join(' · ') },
    },
    body: { elements },
  };
}

export function buildAttachedCard({ binding, num, session, lastReply, statusNote = '', frozen = false }) {
  const isRunning = session?.runState === 'RUN_STATE_RUNNING';
  const isLocked = Boolean(session?.locked);
  const isLive = Boolean(session?.live);
  const isBlocked = isLocked && !isLive;
  const statusBadge = isBlocked
    ? '🔒 占用中'
    : isLive
      ? isRunning
        ? '🔵 桌面运行中'
        : '🟢 桌面已打开'
      : isRunning
        ? '🔵 运行中'
        : '🟢 空闲';
  const ws = session?.workspaceName || binding.workspaceName || '';
  const shortId = binding.sessionId.slice(0, 8);
  const title = escapeMdTitle(truncateText(session?.title || binding.title, 60));
  const hName = driverDisplayName(binding.driverId);
  const hTag = driverShortLabel(binding.driverId);

  const elements = [
    {
      tag: 'markdown',
      content: [
        `**目标会话**：#${num} \`${hTag}\` ${title}`,
        `**状态**：${statusBadge}${ws ? ` · 目录：\`${ws}\`` : ''} · ID：\`${shortId}\``,
        statusNote ? `**提示**：${statusNote}` : '',
        frozen
          ? `<font color='grey'>已转入下方最新问答卡片继续。</font>`
          : '现在**直接在本话题发消息**（或使用下方输入框），每轮会生成一张独立问答卡并原地更新进度与回复。发 `/hb detach` 切回正常 Bot 对话。',
      ]
        .filter(Boolean)
        .join('\n'),
    },
  ];

  if (lastReply?.found && lastReply.content) {
    const recapText = truncateText(lastReply.content, 2400);
    elements.push({
      tag: 'collapsible_panel',
      expanded: !frozen && recapText.length <= 500,
      header: {
        title: {
          tag: 'plain_text',
          content: `📜 历史回顾 · 上一条回复（${formatTimeCST(lastReply.createdAt)}）`,
        },
      },
      border: { color: 'grey', corner_radius: '5px' },
      elements: [{ tag: 'markdown', content: recapText }],
    });
  }

  if (!frozen) {
    elements.push({
      tag: 'form',
      name: `hb_form_${shortId}`,
      elements: [
        {
          tag: 'input',
          name: 'reply_text',
          required: true,
          width: 'fill',
          placeholder: {
            tag: 'plain_text',
            content: '输入续聊内容（也可以直接在本话题打字发送）...',
          },
        },
        {
          tag: 'button',
          name: `harness-bridge.reply.${num}`,
          text: { tag: 'plain_text', content: '发送到原会话' },
          type: 'primary_filled',
          form_action_type: 'submit',
          value: {
            action: 'harness-bridge.reply',
            driverId: binding.driverId,
            sid: binding.sessionId,
            num,
            bindingKey: binding.bindingKey,
          },
        },
      ],
    });

    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '📜 历史多轮' },
              type: 'default',
              size: 'small',
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    action: 'harness-bridge.history',
                    driverId: binding.driverId,
                    sid: binding.sessionId,
                    bindingKey: binding.bindingKey,
                    page: 1,
                    pageSize: 3,
                    chatId: binding.chatId,
                    chatType: binding.chatType,
                    anchor: binding.anchor || '',
                    larkAppId: binding.larkAppId || '',
                  },
                },
              ],
            },
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '🔄 拉取最新回复' },
              type: 'default',
              size: 'small',
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    action: 'harness-bridge.refresh',
                    driverId: binding.driverId,
                    sid: binding.sessionId,
                    bindingKey: binding.bindingKey,
                  },
                },
              ],
            },
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '📋 切换会话' },
              type: 'default',
              size: 'small',
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    action: 'harness-bridge.list',
                    harness: binding.driverId,
                    page: 1,
                    limit: 8,
                    query: '',
                    chatId: binding.chatId,
                    chatType: binding.chatType,
                    anchor: binding.anchor || '',
                    larkAppId: binding.larkAppId || '',
                  },
                },
              ],
            },
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '⏏ 断开续接' },
              type: 'danger',
              size: 'small',
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    action: 'harness-bridge.detach',
                    bindingKey: binding.bindingKey,
                    chatId: binding.chatId,
                    chatType: binding.chatType,
                    anchor: binding.anchor || '',
                    larkAppId: binding.larkAppId || '',
                  },
                },
              ],
            },
          ],
        },
      ],
    });
  }

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: frozen ? 'grey' : 'green',
      title: { tag: 'plain_text', content: `${frozen ? '📌' : '✅'} 已续接 · #${num} [${hTag}] ${truncateText(title, 32)}` },
      subtitle: {
        tag: 'plain_text',
        content: frozen ? '历史记录 · 请在下方最新卡片继续操作' : `${hName} · 双向实时桥接中`,
      },
    },
    body: { elements },
  };
}

export function buildPendingTurnCard({
  binding,
  num,
  promptText,
  elapsedSec = 0,
  intermediateText = '',
  errorText = '',
}) {
  const shortId = binding.sessionId.slice(0, 8);
  const title = escapeMdTitle(truncateText(binding.title, 34));
  const hName = driverDisplayName(binding.driverId);
  const hTag = driverShortLabel(binding.driverId);
  const elements = [];

  const promptBlock = buildPromptBlock(promptText);
  if (promptBlock) elements.push(promptBlock);

  elements.push({ tag: 'hr' });

  if (errorText) {
    elements.push({
      tag: 'markdown',
      content: `🔴 **执行失败**：${truncateText(errorText, 1200)}`,
    });
  } else if (intermediateText && intermediateText.trim()) {
    elements.push({
      tag: 'markdown',
      content: `🔵 **执行过程**（已耗时 ${formatDuration(elapsedSec)}，仍在执行中…）\n\n${truncateText(intermediateText.trim(), 2800)}`,
    });
  } else {
    elements.push({
      tag: 'markdown',
      content: `⏳ **${hName} 原会话正在处理…**（已耗时 ${formatDuration(elapsedSec)}，完成后将原地更新本卡片）`,
    });
  }

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: errorText ? 'red' : 'wathet',
      title: {
        tag: 'plain_text',
        content: `${errorText ? '🔴 执行失败' : '🔵 处理中'} · #${num} [${hTag}] ${title}`,
      },
      subtitle: {
        tag: 'plain_text',
        content: `${binding.workspaceName ? `${binding.workspaceName} · ` : ''}${hName} · ID ${shortId}`,
      },
    },
    body: { elements },
  };
}

export function buildReplyPushCards({
  binding,
  num,
  promptText = '',
  replyText,
  model,
  createdAt,
  elapsedSec = null,
  terminationReason = '',
  frozen = false,
}) {
  const chunks = splitMarkdownSafe(replyText, 3400);
  const shortId = binding.sessionId.slice(0, 8);
  const title = escapeMdTitle(truncateText(binding.title, 36));
  const hName = driverDisplayName(binding.driverId);
  const hTag = driverShortLabel(binding.driverId);
  const isError = terminationReason === 'ERROR';
  const isCanceled = terminationReason === 'USER_CANCELED';
  const template = frozen ? 'grey' : isError ? 'red' : isCanceled ? 'orange' : 'blue';
  const statusIcon = isError ? '🔴' : isCanceled ? '🟠' : '🟢';

  return chunks.map((chunk, idx) => {
    const isLast = idx === chunks.length - 1;
    const partSuffix = chunks.length > 1 ? ` (${idx + 1}/${chunks.length})` : '';
    const elements = [];

    if (idx === 0) {
      const metaParts = [
        binding.workspaceName ? `目录 \`${binding.workspaceName}\`` : '',
        model ? `模型 \`${model}\`` : '',
        elapsedSec !== null && elapsedSec !== undefined ? `耗时 ${formatDuration(elapsedSec)}` : '',
        createdAt ? formatTimeCST(createdAt) : '',
      ].filter(Boolean);
      if (metaParts.length) {
        elements.push({
          tag: 'markdown',
          content: `<font color='grey'>${metaParts.join(' · ')}</font>`,
        });
      }

      const promptBlock = buildPromptBlock(promptText);
      if (promptBlock) {
        elements.push(promptBlock);
        elements.push({ tag: 'hr' });
      }
    }

    const shouldCollapse =
      (frozen && chunk.length > 700) || (!frozen && chunk.length > 1800 && chunks.length === 1);
    if (shouldCollapse) {
      elements.push({
        tag: 'markdown',
        content: `${statusIcon} **本轮回复**`,
      });
      elements.push({
        tag: 'collapsible_panel',
        expanded: !frozen,
        header: {
          title: {
            tag: 'plain_text',
            content: frozen ? '展开查看历史回复全文' : '展开 / 折叠本轮完整回复',
          },
        },
        border: { color: 'grey', corner_radius: '5px' },
        elements: [{ tag: 'markdown', content: chunk }],
      });
    } else {
      elements.push({
        tag: 'markdown',
        content: `${idx === 0 ? `${statusIcon} **本轮回复**\n\n` : ''}${chunk}`,
      });
    }

    if (isLast && !frozen) {
      elements.push({ tag: 'hr' });
      elements.push({
        tag: 'form',
        name: `hb_reply_${shortId}_${Date.now().toString(36).slice(-4)}`,
        elements: [
          {
            tag: 'input',
            name: 'reply_text',
            required: true,
            width: 'fill',
            placeholder: {
              tag: 'plain_text',
              content: '在此输入续聊，或直接在本话题发消息...',
            },
          },
          {
            tag: 'button',
            name: `harness-bridge.reply.${num}`,
            text: { tag: 'plain_text', content: '继续发送' },
            type: 'primary_filled',
            form_action_type: 'submit',
            value: {
              action: 'harness-bridge.reply',
              driverId: binding.driverId,
              sid: binding.sessionId,
              num,
              bindingKey: binding.bindingKey,
            },
          },
        ],
      });
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        columns: [
          {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '📜 历史多轮' },
                type: 'default',
                size: 'small',
                behaviors: [
                  {
                    type: 'callback',
                    value: {
                      action: 'harness-bridge.history',
                      driverId: binding.driverId,
                      sid: binding.sessionId,
                      bindingKey: binding.bindingKey,
                      page: 1,
                      pageSize: 3,
                      chatId: binding.chatId,
                      chatType: binding.chatType,
                      anchor: binding.anchor || '',
                      larkAppId: binding.larkAppId || '',
                    },
                  },
                ],
              },
            ],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '📋 切换会话' },
                type: 'default',
                size: 'small',
                behaviors: [
                  {
                    type: 'callback',
                    value: {
                      action: 'harness-bridge.list',
                      harness: binding.driverId,
                      page: 1,
                      limit: 8,
                      query: '',
                      chatId: binding.chatId,
                      chatType: binding.chatType,
                      anchor: binding.anchor || '',
                      larkAppId: binding.larkAppId || '',
                    },
                  },
                ],
              },
            ],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '⏏ 断开续接' },
                type: 'danger',
                size: 'small',
                behaviors: [
                  {
                    type: 'callback',
                    value: {
                      action: 'harness-bridge.detach',
                      bindingKey: binding.bindingKey,
                      chatId: binding.chatId,
                      chatType: binding.chatType,
                      anchor: binding.anchor || '',
                      larkAppId: binding.larkAppId || '',
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
    }

    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        template,
        title: { tag: 'plain_text', content: `#${num} [${hTag}] ${title}${partSuffix}` },
        subtitle: {
          tag: 'plain_text',
          content: frozen
            ? `已归档 · ${hName} ID ${shortId} · 请在下方最新卡片续聊`
            : `${hName} · ID ${shortId}`,
        },
      },
      body: { elements },
    };
  });
}

export function buildHistoryCard({ binding, num, historyResult }) {
  const shortId = binding.sessionId.slice(0, 8);
  const title = escapeMdTitle(truncateText(binding.title, 34));
  const hName = driverDisplayName(binding.driverId);
  const hTag = driverShortLabel(binding.driverId);

  const total = Number(historyResult?.total || 0);
  const page = Math.max(1, Number(historyResult?.page || 1));
  const totalPages = Math.max(1, Number(historyResult?.totalPages || 1));
  const pageSize = Math.max(1, Number(historyResult?.pageSize || 3));
  const turns = Array.isArray(historyResult?.turns) ? historyResult.turns : [];

  const elements = [];

  if (!turns.length) {
    elements.push({
      tag: 'markdown',
      content: '当前会话暂无可展示的历史完成轮次。',
    });
  } else {
    const startRank = (page - 1) * pageSize + 1;
    const endRank = startRank + turns.length - 1;
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>按时间倒序展示最近第 ${startRank}～${endRank} 条（共 ${total} 轮完成记录）· 单轮超长回复已摘要截断</font>`,
    });

    turns.forEach((turn, idx) => {
      const promptClean = String(turn.prompt || '').trim();
      const replyClean = String(turn.reply || '').trim();
      const promptHeader = promptClean ? escapeMdTitle(truncateText(promptClean, 28)) : '对话记录';
      const timeLabel = turn.createdAt ? formatTimeCST(turn.createdAt) : '';
      const panelTitle = `第 ${turn.turnIndex} 轮 · ${promptHeader}${timeLabel ? ` · ${timeLabel}` : ''}`;

      const bodyParts = [];
      const metaParts = [
        turn.model ? `模型 \`${turn.model}\`` : '',
        timeLabel ? timeLabel : '',
      ].filter(Boolean);
      if (metaParts.length) {
        bodyParts.push(`<font color='grey'>${metaParts.join(' · ')}</font>`);
      }
      if (promptClean) {
        const quoted = truncateText(promptClean, 360)
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n');
        bodyParts.push(`💬 **提问**\n${quoted}`);
      }
      if (replyClean) {
        bodyParts.push(`🟢 **回复**\n${truncateText(replyClean, 1400)}`);
      }

      elements.push({
        tag: 'collapsible_panel',
        expanded: page === 1 && idx === 0 && replyClean.length <= 500,
        header: {
          title: {
            tag: 'plain_text',
            content: truncateText(panelTitle, 64),
          },
        },
        border: { color: 'grey', corner_radius: '5px' },
        elements: [
          {
            tag: 'markdown',
            content: bodyParts.join('\n\n') || '（无内容）',
          },
        ],
      });
    });
  }

  const navCols = [];
  const baseValue = {
    driverId: binding.driverId,
    sid: binding.sessionId,
    bindingKey: binding.bindingKey,
    pageSize,
    chatId: binding.chatId,
    chatType: binding.chatType,
    anchor: binding.anchor || '',
    larkAppId: binding.larkAppId || '',
  };

  if (page > 1) {
    navCols.push({
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '← 较新' },
          type: 'default',
          size: 'small',
          behaviors: [
            {
              type: 'callback',
              value: { ...baseValue, action: 'harness-bridge.history', page: page - 1 },
            },
          ],
        },
      ],
    });
  }

  if (page < totalPages) {
    navCols.push({
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '较早 →' },
          type: 'default',
          size: 'small',
          behaviors: [
            {
              type: 'callback',
              value: { ...baseValue, action: 'harness-bridge.history', page: page + 1 },
            },
          ],
        },
      ],
    });
  }

  navCols.push({
    tag: 'column',
    width: 'auto',
    elements: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '🔄 刷新历史' },
        type: 'default',
        size: 'small',
        behaviors: [
          {
            type: 'callback',
            value: { ...baseValue, action: 'harness-bridge.history', page },
          },
        ],
      },
    ],
  });

  navCols.push({
    tag: 'column',
    width: 'auto',
    elements: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '↩ 返回续接卡' },
        type: 'primary_filled',
        size: 'small',
        behaviors: [
          {
            type: 'callback',
            value: { ...baseValue, action: 'harness-bridge.refresh' },
          },
        ],
      },
    ],
  });

  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns: navCols,
  });

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'indigo',
      title: {
        tag: 'plain_text',
        content: `📜 历史多轮 · #${num} [${hTag}] ${title}`,
      },
      subtitle: {
        tag: 'plain_text',
        content: `共 ${total} 轮 · 第 ${page}/${totalPages} 页 · ${hName} ID ${shortId}`,
      },
    },
    body: { elements },
  };
}

export function buildDetachedCard({ prevTitle = '', prevDriverId = '', chatContext, larkAppId }) {
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'grey',
      title: { tag: 'plain_text', content: '⏏ 已断开本机 Harness 续接' },
      subtitle: {
        tag: 'plain_text',
        content: prevTitle ? `原会话：${truncateText(prevTitle, 48)}` : '已恢复正常 Bot 对话',
      },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: '本飞书会话已恢复为**正常 Bot 对话**。本机原会话不受影响，仍在本地保留。',
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '📋 重新选择本机会话' },
          type: 'primary_filled',
          size: 'small',
          width: 'fill',
          behaviors: [
            {
              type: 'callback',
              value: {
                action: 'harness-bridge.list',
                harness: prevDriverId || 'all',
                page: 1,
                limit: 8,
                query: '',
                chatId: chatContext?.chatId || '',
                chatType: chatContext?.chatType || '',
                anchor: chatContext?.anchor || '',
                larkAppId: larkAppId || '',
              },
            },
          ],
        },
      ],
    },
  };
}
