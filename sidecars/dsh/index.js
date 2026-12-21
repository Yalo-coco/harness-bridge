import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const name = 'harness-bridge-dsh-sidecar';
export const inject = ['sessionController', 'agents'];

const PROTOCOL_VERSION = 1;
const MAX_BODY_BYTES = 1024 * 1024;
const TOKEN_HEADER = 'x-harness-bridge-token';
const TURN_TTL_MS = 10 * 60 * 1000;
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const STATE_FILE =
  process.env.HARNESS_BRIDGE_DSH_SIDECAR_FILE || path.join(DSH_HOME, 'harness-bridge-sidecar.json');

function extractAssistantText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trim();
}

function truncateLine(raw, maxLen = 88) {
  const clean = String(raw || '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function pickToolArgPreview(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of ['cmd', 'command', 'path', 'file_path', 'query', 'url', 'pattern', 'description']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function summarizeToolCall(toolName, rawArgs) {
  const name = String(toolName || 'tool').trim() || 'tool';
  let detail = '';
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{')) {
      try {
        detail = pickToolArgPreview(JSON.parse(trimmed));
      } catch {
        detail = trimmed;
      }
    } else {
      detail = trimmed;
    }
  } else if (rawArgs && typeof rawArgs === 'object') {
    detail = pickToolArgPreview(rawArgs);
  }
  const clean = truncateLine(detail, 64);
  return clean ? `🔧 \`${name}\` ${clean}` : `🔧 \`${name}\``;
}

function pushRollingStep(steps, label, maxSteps = 8) {
  const clean = truncateLine(label, 96);
  if (!clean) return;
  if (steps.length && steps[steps.length - 1] === clean) return;
  steps.push(clean);
  if (steps.length > maxSteps) steps.splice(0, steps.length - maxSteps);
}

function extractAssistantSteps(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'tool_use') {
      out.push(summarizeToolCall(block.name || 'tool', block.input || ''));
    } else if (block.type === 'thinking') {
      const thought = typeof block.thinking === 'string' ? block.thinking : typeof block.text === 'string' ? block.text : '';
      out.push(thought ? `💭 ${truncateLine(thought, 76)}` : '💭 推理思考中…');
    }
  }
  return out;
}

function errorPayload(error) {
  return {
    code: typeof error?.code === 'string' && error.code ? error.code : undefined,
    message: String(error?.message || error || '未知错误'),
  };
}

function tokensEqual(expected, actual) {
  const left = Buffer.from(String(expected || ''));
  const right = Buffer.from(String(actual || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function writeState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
  try {
    fs.chmodSync(STATE_FILE, 0o600);
  } catch {}
}

function removeState(token) {
  try {
    const current = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (current?.token === token) fs.unlinkSync(STATE_FILE);
  } catch {}
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { code: 'payload-too-large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

/**
 * Mount the local sidecar inside the DSH Desktop host process.
 *
 * This mirrors the Antigravity bridge design: the bridge pushes a prompt, then
 * polls turn state, while this host-side service remains the single writer and
 * posts a completion callback when the turn stops.
 */
export function apply(ctx) {
  const token = crypto.randomBytes(32).toString('base64url');
  const turns = new Map(); // requestId -> turn
  const turnsBySession = new Map(); // sessionId -> Set<turn>
  const latestTurn = new Map(); // sessionId -> latest turn number
  const sessionActivity = new Map(); // sessionId -> { running, promptText, steps, latestText, model, updatedAt }
  let server = null;
  let started = false;

  const ensureActivity = (sessionId) => {
    let act = sessionActivity.get(sessionId);
    if (!act) {
      act = { running: false, promptText: '', steps: [], latestText: '', model: '', updatedAt: Date.now() };
      sessionActivity.set(sessionId, act);
    }
    return act;
  };

  const warn = (...args) => {
    try {
      ctx.logger?.warn?.(...args);
    } catch {}
  };

  const addTurn = (turn) => {
    turns.set(turn.requestId, turn);
    let set = turnsBySession.get(turn.sessionId);
    if (!set) {
      set = new Set();
      turnsBySession.set(turn.sessionId, set);
    }
    set.add(turn);
  };

  const removeTurn = (turn) => {
    clearTimeout(turn.cleanupTimer);
    turns.delete(turn.requestId);
    const set = turnsBySession.get(turn.sessionId);
    if (!set) return;
    set.delete(turn);
    if (!set.size) turnsBySession.delete(turn.sessionId);
  };

  const removeQueued = (turn) => {
    if (!turn.messageId || turn.claimed) return;
    try {
      void Promise.resolve(
        ctx.sessionController.updateQueue({
          sessionId: turn.sessionId,
          itemId: turn.messageId,
          action: { kind: 'remove' },
        })
      ).catch(() => {});
    } catch {}
  };

  const cancelTurn = (turn) => {
    try {
      void Promise.resolve(ctx.sessionController.cancel({ sessionId: turn.sessionId })).catch(() => {});
    } catch {}
  };

  const notify = (turn) => {
    if (!turn.callbackUrl || turn.notified) return;
    turn.notified = true;
    const payload = {
      runId: turn.requestId,
      sessionId: turn.sessionId,
      type: turn.status === 'done' ? 'done' : 'error',
      content: turn.lastText,
      model: turn.model,
      provider: turn.provider,
      error: turn.error,
    };
    const headers = { 'content-type': 'application/json' };
    if (turn.callbackToken) headers.authorization = `Bearer ${turn.callbackToken}`;
    void (async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5000);
          timer.unref?.();
          const response = await fetch(turn.callbackUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (response.ok) return;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
      }
    })();
  };

  const completeTurn = (turn, status, error) => {
    if (turn.status === 'done' || turn.status === 'error' || turn.status === 'cancelled') return;
    turn.status = status;
    turn.error = error ? errorPayload(error) : null;
    turn.updatedAt = Date.now();
    notify(turn);
    turn.cleanupTimer = setTimeout(() => removeTurn(turn), TURN_TTL_MS);
    turn.cleanupTimer.unref?.();
  };

  const onSessionEvent = (session, event) => {
    if (!session || !event) return;
    const sessionId = String(session.id);

    if (event.type === 'turn/start') {
      latestTurn.set(sessionId, event.data?.turn);
      sessionActivity.set(sessionId, {
        running: true,
        promptText: '',
        steps: [],
        latestText: '',
        model: '',
        updatedAt: Date.now(),
      });
      return;
    }

    if (event.type === 'agent/inbox/spliced') {
      const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : [];
      for (const message of inserted) {
        const requestId = message?.source?.rpcId;
        const turn = requestId ? turns.get(requestId) : undefined;
        if (!turn || turn.sessionId !== sessionId) continue;
        turn.messageId = message.id;
      }
      return;
    }

    if (event.type === 'user/message') {
      const act = ensureActivity(sessionId);
      const userText = extractAssistantText(event.data?.message?.content || event.data?.content);
      if (userText) {
        act.promptText = userText;
        act.updatedAt = Date.now();
      }
      const requestId = event.data?.source?.rpcId;
      const turn = requestId ? turns.get(requestId) : undefined;
      if (!turn || turn.sessionId !== sessionId) return;
      turn.claimed = true;
      turn.userSeq = event.seq;
      turn.turnNumber = latestTurn.get(sessionId);
      if (turn.status === 'queued') turn.status = 'running';
      turn.updatedAt = Date.now();
      return;
    }

    if (event.type === 'assistant/message') {
      const contentBlocks = event.data?.message?.content;
      const text = extractAssistantText(contentBlocks);
      const stepLabels = extractAssistantSteps(contentBlocks);
      const source = event.data?.message?.source;

      const act = ensureActivity(sessionId);
      act.running = true;
      for (const label of stepLabels) pushRollingStep(act.steps, label, 8);
      if (text) act.latestText = text;
      if (source?.model) act.model = source.model;
      act.updatedAt = Date.now();

      const set = turnsBySession.get(sessionId);
      if (!set || !set.size) return;

      for (const turn of set) {
        if (turn.turnNumber === undefined || turn.turnNumber === null) continue;
        if (event.data?.turn !== turn.turnNumber) continue;
        if (turn.userSeq !== null && event.seq <= turn.userSeq) continue;
        for (const label of stepLabels) pushRollingStep(turn.steps, label, 8);
        if (text) turn.lastText = text;
        if (!text && !stepLabels.length) continue;
        if (source?.provider) turn.provider = source.provider;
        if (source?.model) turn.model = source.model;
        turn.status = 'running';
        turn.updatedAt = Date.now();
      }
      return;
    }

    if (event.type === 'turn/end') {
      const act = sessionActivity.get(sessionId);
      if (act) {
        act.running = false;
        act.updatedAt = Date.now();
      }
      const set = turnsBySession.get(sessionId);
      if (!set || !set.size) return;

      for (const turn of [...set]) {
        if (turn.turnNumber === undefined || turn.turnNumber === null) continue;
        if (event.data?.turn !== turn.turnNumber) continue;
        if (turn.userSeq !== null && event.seq <= turn.userSeq) continue;
        const reason = event.data?.reason;
        if (reason?.kind === 'error') {
          completeTurn(turn, 'error', new Error(reason.error?.message || 'DSH 本轮执行失败'));
        } else if (reason?.kind === 'aborted' || reason?.kind === 'interrupted' || reason?.kind === 'blocked') {
          completeTurn(turn, 'error', new Error(`DSH 本轮已结束：${reason.kind}`));
        } else {
          completeTurn(turn, 'done', null);
        }
      }
    }
  };

  const stopEvents = ctx.on('session/event', onSessionEvent);

  const authorized = (req) => tokensEqual(token, req.headers[TOKEN_HEADER]);

  const handle = async (req, res) => {
    if (!authorized(req)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/health') {
      let liveSessions = [];
      let runningSessions = [];
      try {
        const agents = ctx.agents.list();
        for (const agent of Array.isArray(agents) ? agents : []) {
          const sessionId = String(agent?.session?.id || agent?.id || '');
          if (!sessionId) continue;
          liveSessions.push(sessionId);
          if (agent.status === 'running') runningSessions.push(sessionId);
        }
      } catch {}
      sendJson(res, 200, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        pid: process.pid,
        profile: process.env.DSH_PROFILE || '',
        liveSessions,
        runningSessions,
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/send') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (error) {
        sendJson(res, 400, { ok: false, error: errorPayload(error).message });
        return;
      }
      const sessionId = String(body?.sessionId || '').trim();
      const text = String(body?.text || '');
      if (!sessionId || !text.trim()) {
        sendJson(res, 400, { ok: false, error: 'sessionId and non-empty text are required' });
        return;
      }
      const requestId = String(body?.requestId || '').trim() || crypto.randomUUID();
      const existing = turns.get(requestId);
      if (existing && existing.sessionId === sessionId) {
        sendJson(res, 200, { ok: true, requestId, duplicate: true });
        return;
      }
      const turn = {
        sessionId,
        requestId,
        callbackUrl: String(body?.callbackUrl || ''),
        callbackToken: String(body?.callbackToken || ''),
        status: 'queued',
        claimed: false,
        messageId: '',
        userSeq: null,
        turnNumber: null,
        lastText: '',
        steps: [],
        model: '',
        provider: '',
        error: null,
        notified: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        cleanupTimer: null,
        abort: new AbortController(),
      };
      addTurn(turn);
      try {
        await ctx.sessionController.prompt(
          {
            requestId,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
          },
          turn.abort.signal
        );
      } catch (error) {
        removeTurn(turn);
        sendJson(res, 409, { ok: false, error: errorPayload(error) });
        return;
      }
      sendJson(res, 200, { ok: true, requestId });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/turn') {
      const requestId = String(url.searchParams.get('requestId') || '').trim();
      const turn = requestId ? turns.get(requestId) : undefined;
      if (!turn) {
        sendJson(res, 404, { ok: false, error: { code: 'turn-not-found', message: 'turn not found' } });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        turn: {
          sessionId: turn.sessionId,
          requestId: turn.requestId,
          status: turn.status,
          content: turn.lastText,
          steps: turn.steps || [],
          model: turn.model || 'dsh',
          provider: turn.provider || '',
          error: turn.error,
        },
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/session-activity') {
      const sessionId = String(url.searchParams.get('sessionId') || '').trim();
      const act = sessionId ? sessionActivity.get(sessionId) || null : null;
      sendJson(res, 200, { ok: true, activity: act });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/cancel') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        body = {};
      }
      const requestId = String(body?.requestId || '').trim();
      const turn = requestId ? turns.get(requestId) : undefined;
      if (!turn) {
        sendJson(res, 200, { ok: true, ignored: true });
        return;
      }
      if (turn.status === 'done' || turn.status === 'error' || turn.status === 'cancelled') {
        sendJson(res, 200, { ok: true, ignored: true });
        return;
      }
      turn.status = 'cancelled';
      try {
        turn.abort?.abort();
      } catch {}
      if (turn.claimed) cancelTurn(turn);
      else removeQueued(turn);
      removeTurn(turn);
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
  };

  ctx.effect(() => {
    server = http.createServer((req, res) => {
      handle(req, res).catch((error) => {
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: errorPayload(error).message });
        else {
          try {
            if (!res.writableEnded) res.end();
          } catch {}
        }
      });
    });
    server.on('error', (error) => {
      warn('harness-bridge sidecar HTTP server failed', error);
    });
    const requestedPort = Number(process.env.HARNESS_BRIDGE_DSH_SIDECAR_PORT || 0);
    server.listen(Number.isInteger(requestedPort) && requestedPort >= 0 ? requestedPort : 0, '127.0.0.1', () => {
      started = true;
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      writeState({
        protocol: PROTOCOL_VERSION,
        pid: process.pid,
        port,
        token,
        profile: process.env.DSH_PROFILE || '',
        startedAt: new Date().toISOString(),
      });
    });

    return async () => {
      stopEvents();
      for (const turn of [...turns.values()]) {
        clearTimeout(turn.cleanupTimer);
        removeTurn(turn);
      }
      if (server) {
        await new Promise((resolve) => {
          try {
            server.closeAllConnections?.();
            server.close(() => resolve());
          } catch {
            resolve();
          }
        });
      }
      if (started) removeState(token);
    };
  }, 'harness-bridge-dsh-sidecar');
}
