import { getBotConfig } from './bots-config.js';

// In-memory tenant_access_token cache per larkAppId (never persisted or logged)
const tokenCache = new Map(); // appId -> { token, expiresAt }

async function getTenantAccessToken(larkAppId) {
  const bot = getBotConfig(larkAppId);
  if (!bot || !bot.larkAppId || !bot.larkAppSecret) {
    throw new Error(`bot_credentials_not_found:${larkAppId || 'default'}`);
  }
  const cached = tokenCache.get(bot.larkAppId);
  if (cached && cached.token && Date.now() < cached.expiresAt - 5 * 60 * 1000) {
    return { token: cached.token, apiBase: bot.apiBase };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(`${bot.apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        app_id: bot.larkAppId,
        app_secret: bot.larkAppSecret,
      }),
      signal: controller.signal,
    });
    const data = await resp.json();
    if (!resp.ok || data?.code !== 0 || !data?.tenant_access_token) {
      throw new Error(`tenant_token_failed:${data?.code ?? resp.status}:${data?.msg || 'unknown'}`);
    }
    const expireSec = Number(data.expire || 7200);
    tokenCache.set(bot.larkAppId, {
      token: data.tenant_access_token,
      expiresAt: Date.now() + expireSec * 1000,
    });
    return { token: data.tenant_access_token, apiBase: bot.apiBase };
  } finally {
    clearTimeout(timer);
  }
}

async function feishuFetch(larkAppId, method, apiPath, body = undefined, timeoutMs = 15000) {
  const { token, apiBase } = await getTenantAccessToken(larkAppId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
    }
    const resp = await fetch(`${apiBase}${apiPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await resp.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    // Invalidate token cache if Feishu reports invalid/expired token
    if (parsed?.code === 99991663 || parsed?.code === 99991661) {
      tokenCache.delete(larkAppId);
    }
    const ok = resp.ok && (parsed?.code === 0 || parsed?.code === undefined);
    return {
      ok,
      status: resp.status,
      code: parsed?.code,
      msg: parsed?.msg || '',
      data: parsed?.data || null,
      error: ok ? null : `${parsed?.code ?? resp.status}:${parsed?.msg || text.slice(0, 200)}`,
    };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendFeishuCard({ larkAppId, chatId, anchor, card, idempotencyKey = '' }) {
  const uuid = idempotencyKey ? String(idempotencyKey).slice(0, 50) : undefined;
  const content = JSON.stringify(card);
  // Botmux may pass the chat id as the chat-level anchor. Only a distinct
  // thread/message anchor is valid for the reply-to-message endpoint.
  const replyAnchor = anchor && String(anchor) !== String(chatId) ? String(anchor) : '';
  let res;
  if (replyAnchor) {
    res = await feishuFetch(larkAppId, 'POST', `/open-apis/im/v1/messages/${encodeURIComponent(replyAnchor)}/reply`, {
      msg_type: 'interactive',
      content,
      reply_in_thread: true,
      ...(uuid ? { uuid } : {}),
    });
  } else {
    res = await feishuFetch(larkAppId, 'POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
      receive_id: chatId,
      msg_type: 'interactive',
      content,
      ...(uuid ? { uuid } : {}),
    });
  }
  return {
    ok: res.ok,
    messageId: String(res.data?.message_id || ''),
    error: res.error,
    data: res.data,
  };
}

export async function patchFeishuCard({ larkAppId, messageId, card }) {
  const mid = String(messageId || '').trim();
  if (!mid) return { ok: false, error: 'missing_message_id' };
  const res = await feishuFetch(larkAppId, 'PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(mid)}`, {
    content: JSON.stringify(card),
  });
  return { ok: res.ok, error: res.error, data: res.data };
}

export async function fetchMessageThreadMeta({ larkAppId, messageId }) {
  const mid = String(messageId || '').trim();
  if (!mid) return { ok: false, rootId: '', parentId: '', threadId: '' };
  const res = await feishuFetch(larkAppId, 'GET', `/open-apis/im/v1/messages/${encodeURIComponent(mid)}`, undefined, 1800);
  if (!res.ok) return { ok: false, rootId: '', parentId: '', threadId: '' };
  const item = res.data?.items?.[0] || {};
  return {
    ok: true,
    rootId: String(item.root_id || ''),
    parentId: String(item.parent_id || ''),
    threadId: String(item.thread_id || ''),
  };
}
