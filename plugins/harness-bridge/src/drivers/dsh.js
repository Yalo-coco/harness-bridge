import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { formatActivityMarkdown, pushRollingStep, summarizeToolCall, truncateLine } from '../core/progress.js';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const PROJCACHE_SESSIONS_DIR = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions');
const SESSIONS_ROOT = path.join(DSH_HOME, 'sessions');
// The shipped `sdk` profile serves the public SDK JSON-RPC protocol, keeps
// stored DSH credentials enabled, and can resume existing standard/cordis
// sessions. The headless profile deliberately refuses preset sessions and
// disables the stored credential store, so it is not usable for existing
// Desktop sessions.
const DSH_PROFILE = process.env.HARNESS_BRIDGE_DSH_PROFILE || 'sdk';
const SIDECAR_STATE_FILE =
  process.env.HARNESS_BRIDGE_DSH_SIDECAR_FILE || path.join(DSH_HOME, 'harness-bridge-sidecar.json');
const SIDECAR_TOKEN_HEADER = 'x-harness-bridge-token';
const SIDECAR_PROTOCOL = 1;

let sdkProfileProbe = { key: '', at: 0, ok: false, error: '' };
let sidecarProbeCache = { key: '', at: 0, info: { ok: false } };

function resolveDshBin() {
  const candidates = [
    process.env.HARNESS_BRIDGE_DSH_BIN || '',
    '/opt/homebrew/bin/dsh',
    '/usr/local/bin/dsh',
    path.join(os.homedir(), '.local', 'bin', 'dsh'),
    'dsh',
  ].filter(Boolean);
  for (const p of candidates) {
    if (p === 'dsh' || fs.existsSync(p)) return p;
  }
  return 'dsh';
}

function wsShort(ws) {
  if (!ws) return '';
  const cleaned = String(ws).replace(/\/+$/, '');
  return path.basename(cleaned) || cleaned;
}

function cleanTitle(raw) {
  return String(raw || '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSafeSessionId(sessionId) {
  const s = String(sessionId || '');
  return Boolean(s) && path.basename(s) === s && s !== '.' && s !== '..';
}

function sessionCachePath(sessionId) {
  if (!isSafeSessionId(sessionId)) return '';
  return path.join(PROJCACHE_SESSIONS_DIR, `${sessionId}.json`);
}

function readSessionRecord(sessionId) {
  const file = sessionCachePath(sessionId);
  if (!file) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw?.record || null;
  } catch {
    return null;
  }
}

function readModelSelection(rows) {
  const value = rows?.modelSelection?.val;
  if (typeof value === 'string') {
    return { provider: '', model: value, reasoningEffort: '' };
  }
  const lastUsed = value && typeof value === 'object' ? value.lastUsed || value : {};
  return {
    provider: String(lastUsed?.provider || ''),
    model: String(lastUsed?.model || lastUsed?.modelId || lastUsed?.id || ''),
    reasoningEffort: String(lastUsed?.reasoningEffort || ''),
  };
}

function resolveModelRoute(rows) {
  const selected = readModelSelection(rows);
  return {
    provider: process.env.HARNESS_BRIDGE_DSH_PROVIDER || selected.provider,
    model: process.env.HARNESS_BRIDGE_DSH_MODEL || selected.model,
    reasoningEffort:
      process.env.HARNESS_BRIDGE_DSH_REASONING_EFFORT ?? selected.reasoningEffort ?? '',
  };
}

function readSessionMeta(sessionId) {
  const record = readSessionRecord(sessionId);
  if (!record) return null;
  const rows = record.rows || {};
  const identity = record.identity || {};
  return {
    cwd: String(identity.cwd || rows.workingDirectory?.val || '').trim(),
    ...resolveModelRoute(rows),
  };
}

function extractAssistantText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trim();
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

function formatDshError(err) {
  const message = String(err?.message || err || '未知错误');
  if (/^(DeepSeek Harness 续聊失败|该 DSH 会话|DSH SDK |找不到该 DSH 会话|本轮执行失败)/.test(message)) {
    return message;
  }
  if (/already owned by an active write handle|already open|occupied/i.test(message)) {
    return '该 DSH 会话正被 DSH Desktop 或其他进程占用。请先在桌面端关闭该会话标签页，再从飞书续聊。';
  }
  if (/no adapter registered for provider/i.test(message)) {
    return `DSH SDK 没有装载该会话的模型提供方：${message}。可用 HARNESS_BRIDGE_DSH_PROFILE 指定包含对应 provider 的 DSH profile。`;
  }
  if (/session .* (not found|does not exist)|unknown session/i.test(message)) {
    return `找不到该 DSH 会话：${message}`;
  }
  return `DeepSeek Harness 续聊失败：${message}`;
}

function deferError(onError, message) {
  const timer = setTimeout(() => onError?.(message), 0);
  timer.unref?.();
  return {
    cancel: () => clearTimeout(timer),
  };
}

function buildLockPathMap() {
  const map = new Map();
  try {
    for (const workspaceDir of fs.readdirSync(SESSIONS_ROOT)) {
      const dir = path.join(SESSIONS_ROOT, workspaceDir);
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const lockPath = path.join(dir, entry.name, 'session.lock');
        if (fs.existsSync(lockPath)) map.set(entry.name, lockPath);
      }
    }
  } catch {}
  return map;
}

function detectOpenLocks(lockPaths) {
  return new Promise((resolve) => {
    const paths = [...new Set(lockPaths.filter(Boolean))];
    if (!paths.length) {
      resolve(new Set());
      return;
    }
    execFile('lsof', ['-nP', '-F', 'n', '--', ...paths], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      const open = new Set();
      for (const line of String(stdout || '').split('\n')) {
        if (line.startsWith('n')) open.add(line.slice(1));
      }
      resolve(open);
    });
  });
}

function readProjCacheEntry(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const rec = raw?.record || {};
    const identity = rec.identity || {};
    const rows = rec.rows || {};
    const id = path.basename(filePath, '.json');

    const meta = rows.sessionListMetadata?.val || {};
    if (meta.blank === true) return null;

    const cwd = String(identity.cwd || rows.workingDirectory?.val || '').trim();
    // Skip temporary smoke test / botmux-internal directories
    if (cwd.includes('dsh-botmux-smoke') || cwd.includes('dsh-botmux-bridge-smoke')) return null;

    // Continuable subagent sessions are stored like roots but are not
    // user-facing conversations and must not be driven directly.
    if (rows.subagent?.val?.identity) return null;

    const turns = Array.isArray(rows.turnOutline?.val?.turns) ? rows.turnOutline.val.turns : [];
    const firstPrompt = turns[0]?.prompt || '';
    if (String(firstPrompt).includes('<botmux_routing>')) return null;

    const rawTitle =
      cleanTitle(rows.title?.val) ||
      cleanTitle(firstPrompt) ||
      '(无标题 DSH 会话)';

    const tsMs = Number(meta.lastPromptAt || identity.createdAt || stat.mtimeMs);
    const openTurn = rows.turnBoundary?.val?.openTurnStartSeq;
    const route = resolveModelRoute(rows);

    let lastReply = '';
    let lastUserInput = '';
    for (let i = turns.length - 1; i >= 0; i--) {
      if (!lastReply && turns[i]?.response) lastReply = String(turns[i].response).trim();
      if (!lastUserInput && turns[i]?.prompt) lastUserInput = String(turns[i].prompt).trim();
      if (lastReply && lastUserInput) break;
    }

    return {
      driverId: 'dsh',
      driverLabel: 'DSH',
      id,
      title: rawTitle,
      runState: openTurn !== null && openTurn !== undefined ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
      updateTime: tsMs ? new Date(tsMs).toISOString() : new Date(stat.mtimeMs).toISOString(),
      workspace: cwd,
      workspaceName: wsShort(cwd),
      model: route.model,
      provider: route.provider,
      reasoningEffort: route.reasoningEffort,
      lastReply,
      lastUserInput,
      turnCount: turns.length,
    };
  } catch {
    return null;
  }
}

function probeSdkProfile(bin) {
  const key = `${bin}\n${DSH_PROFILE}`;
  const now = Date.now();
  if (sdkProfileProbe.key === key && now - sdkProfileProbe.at < 60_000) {
    return Promise.resolve(sdkProfileProbe);
  }
  return new Promise((resolve) => {
    execFile(bin, ['--profile', DSH_PROFILE, '--help'], { timeout: 6000 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || stdout || err.message || '')
          .trim()
          .split('\n')
          .slice(-2)
          .join(' ')
          .slice(0, 300);
        sdkProfileProbe = { key, at: now, ok: false, error: detail || 'SDK profile 不可用' };
      } else {
        sdkProfileProbe = { key, at: now, ok: true, error: '' };
      }
      resolve(sdkProfileProbe);
    });
  });
}

function readSidecarState() {
  try {
    const state = JSON.parse(fs.readFileSync(SIDECAR_STATE_FILE, 'utf8'));
    if (!state || state.protocol !== SIDECAR_PROTOCOL) return null;
    if (typeof state.port !== 'number' || state.port <= 0) return null;
    if (typeof state.token !== 'string' || !state.token) return null;
    if (Number.isInteger(state.pid) && state.pid > 0) {
      try {
        process.kill(state.pid, 0);
      } catch {
        return null;
      }
    }
    return state;
  } catch {
    return null;
  }
}

function sidecarHttpJson(state, method, pathname, { body, timeoutMs = 2500 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: '127.0.0.1',
        port: state.port,
        path: pathname,
        method,
        timeout: timeoutMs,
        headers: {
          [SIDECAR_TOKEN_HEADER]: state.token,
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': payload.length }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > 8 * 1024 * 1024) {
            req.destroy(new Error('DSH Desktop 侧桥响应过大'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('DSH Desktop 侧桥响应超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function probeSidecar({ force = false } = {}) {
  const state = readSidecarState();
  if (!state) {
    sidecarProbeCache = { key: '', at: Date.now(), info: { ok: false } };
    return sidecarProbeCache.info;
  }
  const key = `${state.pid}:${state.port}:${state.token}`;
  const now = Date.now();
  if (!force && sidecarProbeCache.key === key && now - sidecarProbeCache.at < 2000) {
    return sidecarProbeCache.info;
  }
  let info = { ok: false };
  try {
    const res = await sidecarHttpJson(state, 'GET', '/health', { timeoutMs: 2500 });
    if (res.status === 200) {
      const health = JSON.parse(res.body || '{}');
      if (health?.ok && health.protocol === SIDECAR_PROTOCOL) {
        info = {
          ok: true,
          state,
          live: new Set(Array.isArray(health.liveSessions) ? health.liveSessions.map(String) : []),
          running: new Set(Array.isArray(health.runningSessions) ? health.runningSessions.map(String) : []),
        };
      }
    }
  } catch {}
  sidecarProbeCache = { key, at: now, info };
  return info;
}

function formatSidecarError(payload) {
  const code = String(payload?.code || '');
  const message = String(payload?.message || '未知错误');
  if (code === 'session/writer-held' || /already owned by an active write handle|already open|occupied/i.test(message)) {
    return '该 DSH 会话正被其他进程占用；请关闭占用该会话的进程后重试（如果占用者是 DSH Desktop 侧桥，请确认侧桥已加载）。';
  }
  if (code === 'session/not-found' || /not found|does not exist/i.test(message)) {
    return `找不到该 DSH 会话：${message}`;
  }
  if (/provider-credentials-unavailable|model-unavailable/i.test(code)) {
    return `DSH Desktop 无法使用该会话的模型：${message}`;
  }
  return `DSH Desktop 侧桥续聊失败：${message}`;
}

function startSidecarTurn(sidecar, sessionId, promptText, opts = {}) {
  const { onProgress, onComplete, onError } = opts;
  const runId = String(opts.runId || randomUUID());
  let finished = false;
  let timer = null;
  let pollTimer = null;
  let pollFailures = 0;
  let lastProgress = '';

  const finishError = (message) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    clearTimeout(pollTimer);
    onError?.(message);
  };

  const finishDone = (payload) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    clearTimeout(pollTimer);
    const content = String(payload?.content || '').trim();
    onComplete?.({
      content: content || '（DeepSeek Harness 已完成本轮执行，无额外文本输出）',
      model: String(payload?.model || 'dsh'),
      createdAt: new Date().toISOString(),
    });
  };

  const poll = async () => {
    if (finished) return;
    try {
      const res = await sidecarHttpJson(
        sidecar.state,
        'GET',
        `/turn?requestId=${encodeURIComponent(runId)}`,
        { timeoutMs: 3000 }
      );
      if (finished) return;
      if (res.status === 401) {
        finishError('DSH Desktop 侧桥鉴权失败（DSH Desktop 可能已重启），请重试或重启 Botmux Host Service。');
        return;
      }
      if (res.status === 404) {
        finishError('DSH Desktop 侧桥丢失了本轮状态（侧桥可能已重启）。');
        return;
      }
      if (res.status !== 200) {
        pollFailures += 1;
        if (pollFailures >= 5) {
          finishError(`DSH Desktop 侧桥轮询失败：HTTP ${res.status}`);
          return;
        }
        pollTimer = setTimeout(poll, 1500);
        pollTimer.unref?.();
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(res.body || '{}');
      } catch {
        parsed = {};
      }
      const turn = parsed?.turn;
      if (!turn) {
        pollFailures += 1;
        if (pollFailures >= 5) {
          finishError('DSH Desktop 侧桥返回了无法识别的轮次状态。');
          return;
        }
        pollTimer = setTimeout(poll, 1500);
        pollTimer.unref?.();
        return;
      }
      pollFailures = 0;
      const sidecarSteps = Array.isArray(turn.steps) ? turn.steps.filter(Boolean) : [];
      const sidecarContent = String(turn.content || '').trim();
      let formattedProgress = formatActivityMarkdown({ steps: sidecarSteps, latestText: sidecarContent });
      if (!formattedProgress) {
        if (turn.status === 'queued') {
          formattedProgress = '📥 已入队，等待 DSH Desktop 执行…';
        } else if (turn.status === 'running') {
          formattedProgress = '🚀 DSH Desktop 正在执行…';
        }
      }
      if (formattedProgress && formattedProgress !== lastProgress) {
        lastProgress = formattedProgress;
        onProgress?.(lastProgress);
      }
      if (turn.status === 'done') {
        finishDone(turn);
        return;
      }
      if (turn.status === 'error') {
        finishError(formatSidecarError(turn.error || { message: 'DSH 本轮执行失败' }));
        return;
      }
      pollTimer = setTimeout(poll, 1500);
      pollTimer.unref?.();
    } catch (err) {
      if (finished) return;
      pollFailures += 1;
      if (pollFailures >= 5) {
        finishError(`DSH Desktop 侧桥连接失败：${err.message}`);
        return;
      }
      pollTimer = setTimeout(poll, 1500);
      pollTimer.unref?.();
    }
  };

  (async () => {
    try {
      const res = await sidecarHttpJson(sidecar.state, 'POST', '/send', {
        body: {
          sessionId,
          text: String(promptText || ''),
          requestId: runId,
          callbackUrl: opts.callbackUrl || '',
          callbackToken: opts.callbackToken || '',
        },
        timeoutMs: 5000,
      });
      if (finished) return;
      if (res.status !== 200) {
        if (res.status === 401) {
          finishError('DSH Desktop 侧桥鉴权失败（DSH Desktop 可能已重启），请重试或重启 Botmux Host Service。');
          return;
        }
        let payload;
        try {
          payload = JSON.parse(res.body || '{}');
        } catch {}
        finishError(
          formatSidecarError(
            payload?.error || { message: String(res.body || '').slice(0, 300) || `HTTP ${res.status}` }
          )
        );
        return;
      }
      void poll();
    } catch (err) {
      finishError(
        err?.code === 'ECONNREFUSED'
          ? 'DSH Desktop 侧桥未连接，请确认 DSH Desktop 正在运行并已加载侧桥插件。'
          : `DSH Desktop 侧桥连接失败：${err.message}`
      );
    }
  })();

  timer = setTimeout(() => {
    finishError('DeepSeek Harness 执行超时（15 分钟）');
  }, 15 * 60 * 1000);

  return {
    cancel: () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(pollTimer);
      void sidecarHttpJson(sidecar.state, 'POST', '/cancel', {
        body: { requestId: runId },
        timeoutMs: 2000,
      }).catch(() => {});
    },
  };
}

export const dshDriver = {
  id: 'dsh',
  shortLabel: 'DSH',
  displayName: 'DeepSeek Harness',
  aliases: ['dsh', 'deepseek', 'deepseek-harness'],
  mode: 'subprocess',

  async health() {
    const bin = resolveDshBin();
    const version = await new Promise((resolve) => {
      execFile(bin, ['--version'], { timeout: 3000 }, (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, detail: String(stderr || err.message || '未检测到 dsh CLI').trim() });
          return;
        }
        resolve({ ok: true, detail: String(stdout || '').trim() });
      });
    });
    if (!version.ok) {
      return { ok: false, detail: '未检测到 dsh CLI', error: version.detail };
    }
    const probe = await probeSdkProfile(bin);
    if (!probe.ok) {
      return {
        ok: false,
        detail: `dsh ${version.detail}（SDK profile "${DSH_PROFILE}" 不可用）`,
        error: probe.error,
      };
    }
    const sidecar = await probeSidecar({ force: true });
    return {
      ok: true,
      detail: `dsh ${version.detail}（SDK JSON-RPC${sidecar.ok ? ' + Desktop 侧桥' : '；Desktop 侧桥未连接'}）`,
      sidecar: sidecar.ok,
    };
  },

  async listSessions({ query = '' } = {}) {
    if (!fs.existsSync(PROJCACHE_SESSIONS_DIR)) {
      return { ok: true, online: true, items: [] };
    }
    const q = String(query || '').trim().toLowerCase();
    const files = fs
      .readdirSync(PROJCACHE_SESSIONS_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => path.join(PROJCACHE_SESSIONS_DIR, f));

    const items = [];
    for (const f of files) {
      const entry = readProjCacheEntry(f);
      if (!entry) continue;
      if (
        !q ||
        entry.title.toLowerCase().includes(q) ||
        entry.workspace.toLowerCase().includes(q) ||
        entry.id.toLowerCase().includes(q)
      ) {
        items.push(entry);
      }
    }
    items.sort((a, b) => (Date.parse(b.updateTime || 0) || 0) - (Date.parse(a.updateTime || 0) || 0));
    const lockMap = buildLockPathMap();
    const openLocks = await detectOpenLocks(items.map((item) => lockMap.get(item.id)).filter(Boolean));
    for (const item of items) {
      const lockPath = lockMap.get(item.id);
      item.locked = Boolean(lockPath && openLocks.has(lockPath));
    }
    const sidecar = await probeSidecar();
    const liveIds = sidecar.ok ? sidecar.live : null;
    const runningIds = sidecar.ok ? sidecar.running : null;
    for (const item of items) {
      item.live = Boolean(liveIds?.has(item.id));
      if (runningIds?.has(item.id)) item.runState = 'RUN_STATE_RUNNING';
    }
    return { ok: true, online: true, items };
  },

  async getSession(sessionId) {
    if (!isSafeSessionId(sessionId)) {
      return { ok: false, online: true, error: 'dsh_session_not_found' };
    }
    const file = sessionCachePath(sessionId);
    if (!file || !fs.existsSync(file)) {
      return { ok: false, online: true, error: 'dsh_session_not_found' };
    }
    const entry = readProjCacheEntry(file);
    if (!entry) {
      return { ok: false, online: true, error: 'dsh_session_unreadable' };
    }
    const lockMap = buildLockPathMap();
    const lockPath = lockMap.get(entry.id);
    entry.locked = Boolean(lockPath && (await detectOpenLocks([lockPath])).has(lockPath));
    const sidecar = await probeSidecar();
    entry.live = Boolean(sidecar.ok && sidecar.live.has(entry.id));
    if (sidecar.ok && sidecar.running.has(entry.id)) entry.runState = 'RUN_STATE_RUNNING';
    return { ok: true, online: true, session: entry };
  },

  async getLastReply(sessionId) {
    if (!isSafeSessionId(sessionId)) {
      return { found: false, watermark: -1, content: '', model: '', createdAt: '', lastUserInput: '' };
    }
    const file = sessionCachePath(sessionId);
    const session = file && fs.existsSync(file) ? readProjCacheEntry(file) : null;
    if (!session) {
      return { found: false, watermark: -1, content: '', model: '', createdAt: '', lastUserInput: '' };
    }
    return {
      found: Boolean(session.lastReply),
      watermark: session.turnCount || 0,
      content: session.lastReply || '',
      model: session.model || 'dsh',
      createdAt: session.updateTime || '',
      lastUserInput: session.lastUserInput || '',
    };
  },

  async getRecentTurns(sessionId, { page = 1, pageSize = 3 } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const safePageSize = Math.min(Math.max(Number(pageSize) || 3, 1), 6);
    if (!isSafeSessionId(sessionId)) {
      return { ok: true, total: 0, page: 1, totalPages: 1, pageSize: safePageSize, turns: [] };
    }
    const record = readSessionRecord(sessionId);
    if (!record) {
      return { ok: true, total: 0, page: 1, totalPages: 1, pageSize: safePageSize, turns: [] };
    }
    const rows = record.rows || {};
    const route = resolveModelRoute(rows);
    const meta = rows.sessionListMetadata?.val || {};
    const lastTs = Number(meta.lastPromptAt || record.identity?.createdAt || 0);
    const lastIso = lastTs ? new Date(lastTs).toISOString() : '';
    const rawTurns = Array.isArray(rows.turnOutline?.val?.turns) ? rows.turnOutline.val.turns : [];

    const completed = [];
    for (let i = 0; i < rawTurns.length; i++) {
      const t = rawTurns[i] || {};
      const reply = String(t.response || '').trim();
      const prompt = String(t.prompt || '').trim();
      if (!reply) continue;
      const ts = Number(t.updatedAt || t.createdAt || t.timestamp || 0);
      completed.push({
        turnIndex: completed.length + 1,
        prompt,
        reply,
        model: String(t.model || route.model || 'dsh'),
        createdAt: ts ? new Date(ts).toISOString() : i === rawTurns.length - 1 ? lastIso : '',
      });
    }

    const total = completed.length;
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const clampedPage = Math.min(safePage, totalPages);
    const reversed = [...completed].reverse();
    const start = (clampedPage - 1) * safePageSize;
    return {
      ok: true,
      total,
      page: clampedPage,
      totalPages,
      pageSize: safePageSize,
      turns: reversed.slice(start, start + safePageSize),
    };
  },

  async getLiveActivity(sessionId) {
    if (!isSafeSessionId(sessionId)) {
      return { found: false, running: false, promptText: '', steps: [], latestText: '', text: '', model: 'dsh', watermark: -1 };
    }
    const record = readSessionRecord(sessionId);
    const rows = record?.rows || {};
    const route = resolveModelRoute(rows);
    const turns = Array.isArray(rows.turnOutline?.val?.turns) ? rows.turnOutline.val.turns : [];
    const openTurn = rows.turnBoundary?.val?.openTurnStartSeq;
    const sidecar = await probeSidecar();
    const running = Boolean(
      (openTurn !== null && openTurn !== undefined) || (sidecar.ok && sidecar.running.has(sessionId))
    );

    let steps = [];
    let latestText = '';
    let promptText = '';
    let model = route.model || 'dsh';

    if (turns.length) {
      const last = turns[turns.length - 1] || {};
      if (running && !String(last.response || '').trim()) {
        promptText = String(last.prompt || '').trim();
      }
    }

    if (sidecar.ok) {
      try {
        const res = await sidecarHttpJson(
          sidecar.state,
          'GET',
          `/session-activity?sessionId=${encodeURIComponent(sessionId)}`,
          { timeoutMs: 2000 }
        );
        if (res.status === 200) {
          const parsed = JSON.parse(res.body || '{}');
          const act = parsed?.activity;
          if (act) {
            if (Array.isArray(act.steps) && act.steps.length) steps = act.steps.slice(-8);
            if (act.latestText) latestText = String(act.latestText).trim();
            if (act.promptText) promptText = String(act.promptText).trim();
            if (act.model) model = String(act.model);
          }
        }
      } catch {}
    }

    const formatted = formatActivityMarkdown({ steps, latestText });
    const text = formatted || (running ? '🚀 DSH 原会话正在执行中…' : '');
    return {
      found: Boolean(text || running),
      running,
      promptText,
      steps,
      latestText,
      text,
      model,
      watermark: turns.length,
    };
  },

  runTurn(sessionId, promptText, opts) {
    if (!isSafeSessionId(sessionId)) {
      return deferError(opts?.onError, '无效的 DSH 会话 ID');
    }
    let inner = null;
    let cancelled = false;
    const outer = {
      cancel: () => {
        cancelled = true;
        try {
          inner?.cancel?.();
        } catch {}
      },
    };
    (async () => {
      const sidecar = await probeSidecar({ force: true });
      if (cancelled) return;
      if (sidecar.ok) {
        inner = startSidecarTurn(sidecar, sessionId, promptText, opts);
      } else {
        inner = this.runSdkTurn(sessionId, promptText, opts);
      }
    })().catch((err) => {
      if (cancelled) return;
      opts?.onError?.(formatDshError(err));
    });
    return outer;
  },

  runSdkTurn(sessionId, promptText, { workspace = '', onProgress, onComplete, onError }) {
    if (!isSafeSessionId(sessionId)) {
      return deferError(onError, '无效的 DSH 会话 ID');
    }
    const meta = readSessionMeta(sessionId);
    if (!meta) {
      return deferError(onError, '找不到该 DSH 会话的 projcache 记录，无法续聊。');
    }
    const route = {
      provider: process.env.HARNESS_BRIDGE_DSH_PROVIDER || meta.provider,
      model: process.env.HARNESS_BRIDGE_DSH_MODEL || meta.model,
      reasoningEffort:
        process.env.HARNESS_BRIDGE_DSH_REASONING_EFFORT ?? meta.reasoningEffort ?? '',
    };
    if (!route.provider || !route.model) {
      return deferError(
        onError,
        '无法确定该 DSH 会话的模型提供方/模型；可设置 HARNESS_BRIDGE_DSH_PROVIDER 和 HARNESS_BRIDGE_DSH_MODEL 后重试。'
      );
    }

    const bin = resolveDshBin();
    const cwd =
      meta.cwd && fs.existsSync(meta.cwd)
        ? meta.cwd
        : workspace && fs.existsSync(workspace)
          ? workspace
          : os.homedir();
    const child = spawn(bin, ['--profile', DSH_PROFILE], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let finished = false;
    let exited = false;
    let nextId = 1;
    let lastAssistantText = '';
    let lastTurnEnd = null;
    const steps = [];
    const pending = new Map();

    const emitSdkProgress = () => {
      const formatted = formatActivityMarkdown({ steps, latestText: lastAssistantText });
      if (formatted) onProgress?.(formatted);
    };

    const rejectPending = (err) => {
      for (const { reject } of pending.values()) reject(err);
      pending.clear();
    };

    const request = (method, params) =>
      new Promise((resolve, reject) => {
        if (exited) {
          reject(new Error('DSH SDK 进程已退出'));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', (err) => {
            if (err && pending.has(id)) {
              pending.delete(id);
              reject(err);
            }
          });
        } catch (err) {
          pending.delete(id);
          reject(err);
        }
      });

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        // DSH provider plugins may write diagnostic lines to stdout.
        // The SDK transport ignores malformed lines; do the same.
        return;
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const waiter = pending.get(msg.id);
        if (!waiter) return;
        pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message || JSON.stringify(msg.error));
          err.code = msg.error.code;
          waiter.reject(err);
        } else {
          waiter.resolve(msg.result);
        }
        return;
      }
      if (msg.method === 'session.event' && msg.params?.sessionId === sessionId) {
        const event = msg.params.event || {};
        if (event.type === 'assistant/message') {
          const contentBlocks = event.data?.message?.content;
          let changed = false;
          for (const stepLabel of extractAssistantSteps(contentBlocks)) {
            if (pushRollingStep(steps, stepLabel, 8)) changed = true;
          }
          const text = extractAssistantText(contentBlocks);
          if (text && text !== lastAssistantText) {
            lastAssistantText = text;
            changed = true;
          }
          if (changed) emitSdkProgress();
        } else if (event.type === 'turn/end') {
          lastTurnEnd = event.data?.reason || null;
        }
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const line of lines) handleLine(line);
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000);
    });

    let timer = null;
    const finishError = (message) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {}
      onError?.(message);
    };

    timer = setTimeout(() => {
      finishError('DeepSeek Harness 执行超时（15 分钟）');
    }, 15 * 60 * 1000);

    child.on('error', (err) => {
      if (finished) return;
      finishError(`启动 dsh 失败：${err.message}`);
    });

    child.on('close', (code, signal) => {
      exited = true;
      clearTimeout(timer);
      rejectPending(new Error(`DSH SDK 进程已退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`));
      if (finished) return;
      const errSummary =
        stderrBuf.trim().split('\n').slice(-4).join('\n') || `exit code ${code ?? signal ?? 'unknown'}`;
      finishError(formatDshError(errSummary));
    });

    const shutdown = async () => {
      if (exited) return;
      try {
        await request('shutdown', {});
      } catch {}
      try {
        child.stdin.end();
      } catch {}
      const killTimer = setTimeout(() => {
        if (!exited) {
          try {
            child.kill('SIGTERM');
          } catch {}
        }
      }, 5000);
      killTimer.unref?.();
    };

    (async () => {
      try {
        const initParams = {
          cwd,
          provider: route.provider,
          model: route.model,
        };
        if (route.reasoningEffort) initParams.reasoningEffort = route.reasoningEffort;
        await request('initialize', initParams);
        await request('session/resume', { sessionId });
        await request('session/prompt', {
          sessionId,
          contentBlocks: [{ type: 'text', text: String(promptText || '') }],
        });
        if (!finished) {
          pushRollingStep(steps, '🚀 已提交，DSH SDK 开始执行…', 8);
          emitSdkProgress();
        }
        await request('session/wait', { sessionId });
        if (finished) return;
        if (lastTurnEnd && lastTurnEnd.kind === 'error') {
          const detail = lastTurnEnd.error?.message || lastTurnEnd.error?.code || '未知错误';
          throw new Error(`本轮执行失败：${detail}`);
        }
        const content = lastAssistantText.trim();
        finished = true;
        clearTimeout(timer);
        onComplete?.({
          content: content || '（DeepSeek Harness 已完成本轮执行，无额外文本输出）',
          model: route.model || 'dsh',
          createdAt: new Date().toISOString(),
        });
        void shutdown();
      } catch (err) {
        if (finished) return;
        finishError(formatDshError(err));
      }
    })();

    return {
      cancel: () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        rejectPending(new Error('DSH 执行已取消'));
        try {
          child.kill('SIGTERM');
        } catch {}
      },
    };
  },
};
