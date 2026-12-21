import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatActivityMarkdown, pushRollingStep, summarizeToolCall, truncateLine } from '../core/progress.js';

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const WRITER_LOCKS_DIR = path.join(CODEX_HOME, 'thread-writer-locks');

function resolveSqlite3() {
  for (const p of ['/usr/bin/sqlite3', '/opt/homebrew/bin/sqlite3', '/usr/local/bin/sqlite3', 'sqlite3']) {
    if (p === 'sqlite3' || fs.existsSync(p)) return p;
  }
  return 'sqlite3';
}

function resolveCodexBin() {
  const candidates = [
    process.env.HARNESS_BRIDGE_CODEX_BIN || '',
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    path.join(os.homedir(), '.local', 'bin', 'codex'),
    'codex',
  ].filter(Boolean);
  for (const p of candidates) {
    if (p === 'codex' || fs.existsSync(p)) return p;
  }
  return 'codex';
}

function findLatestStateDb() {
  try {
    const entries = fs
      .readdirSync(CODEX_HOME)
      .filter((n) => /^state_\d+\.sqlite$/.test(n))
      .map((n) => {
        const full = path.join(CODEX_HOME, n);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return entries[0]?.full || '';
  } catch {
    return '';
  }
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

function normalizePromptText(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .trim();
}

function isInternalUserMessage(raw) {
  const text = String(raw || '').trim();
  if (!text) return true;
  if (/^#\s+AGENTS\.md\b/i.test(text)) return true;
  return /^<(environment_context|user_instructions|heartbeat|subagent_notification|turn_aborted|permissions instructions|collaboration_mode|botmux_[a-z0-9_]+)>/i.test(
    text
  );
}

function isBotmuxManaged(row) {
  const blob = `${row.title || ''} ${row.first_user_message || ''} ${row.preview || ''}`;
  return blob.includes('<botmux_routing>') || blob.includes('<botmux_silent_schedule');
}

function queryThreads(whereClause = 'archived = 0', limit = 120) {
  return new Promise((resolve) => {
    const db = findLatestStateDb();
    if (!db) {
      resolve([]);
      return;
    }
    const sql = `
      SELECT id, rollout_path, created_at, updated_at, updated_at_ms, cwd, title, first_user_message, preview, model, reasoning_effort, source, attached_thread_parent_id, agent_path
      FROM threads
      WHERE ${whereClause}
      ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC
      LIMIT ${Number(limit) || 120};
    `;
    execFile(
      resolveSqlite3(),
      ['-cmd', '.timeout 2000', '-cmd', 'PRAGMA query_only=ON;', '-json', db, sql],
      { timeout: 5000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
      if (err || !stdout.trim()) {
        resolve([]);
        return;
      }
      try {
        const rows = JSON.parse(stdout);
        resolve(Array.isArray(rows) ? rows : []);
      } catch {
        resolve([]);
      }
    });
  });
}

async function getThreadMeta(sessionId) {
  const safeId = String(sessionId || '').replace(/'/g, "''");
  const rows = await queryThreads(`id = '${safeId}'`, 1);
  return rows[0] || null;
}

// Probe Codex thread writer locks (~/.codex/thread-writer-locks/*.lock) via a
// single non-blocking LOCK_SH flock check. Codex holds LOCK_EX while a thread
// has an active writer (Desktop App or TUI), so LOCK_SH|LOCK_NB fails with
// EWOULDBLOCK only when an active writer is alive.
function listActiveWriterLocks(specificIds = null) {
  return new Promise((resolve) => {
    if (!fs.existsSync(WRITER_LOCKS_DIR)) {
      resolve(new Set());
      return;
    }
    let targets = [];
    if (Array.isArray(specificIds)) {
      targets = specificIds
        .map((id) => path.join(WRITER_LOCKS_DIR, `${String(id || '')}.lock`))
        .filter((p) => fs.existsSync(p));
    } else {
      try {
        targets = fs
          .readdirSync(WRITER_LOCKS_DIR)
          .filter((name) => name.endsWith('.lock') && !name.startsWith('.'))
          .map((name) => path.join(WRITER_LOCKS_DIR, name));
      } catch {
        resolve(new Set());
        return;
      }
    }
    if (!targets.length) {
      resolve(new Set());
      return;
    }
    const py = [
      'import fcntl, json, os, sys',
      'locked = []',
      'for p in sys.argv[1:]:',
      '    try:',
      '        fd = os.open(p, os.O_RDONLY)',
      '    except OSError:',
      '        continue',
      '    try:',
      '        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)',
      '        fcntl.flock(fd, fcntl.LOCK_UN)',
      '    except BlockingIOError:',
      '        name = os.path.basename(p)',
      '        locked.append(name[:-5] if name.endswith(".lock") else name)',
      '    except OSError:',
      '        pass',
      '    finally:',
      '        os.close(fd)',
      'print(json.dumps(locked))',
    ].join('\n');
    execFile('python3', ['-c', py, ...targets], { timeout: 3000, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err || !stdout.trim()) {
        resolve(new Set());
        return;
      }
      try {
        const ids = JSON.parse(stdout);
        resolve(new Set(Array.isArray(ids) ? ids : []));
      } catch {
        resolve(new Set());
      }
    });
  });
}

async function isThreadLocked(sessionId) {
  if (!sessionId) return false;
  const set = await listActiveWriterLocks([sessionId]);
  return set.has(sessionId);
}

function detectRolloutRunState(rolloutPath, isLocked) {
  if (!isLocked || !rolloutPath || !fs.existsSync(rolloutPath)) {
    return 'RUN_STATE_IDLE';
  }
  try {
    const stat = fs.statSync(rolloutPath);
    const maxRead = Math.min(stat.size, 256 * 1024);
    const fd = fs.openSync(rolloutPath, 'r');
    const buf = Buffer.alloc(maxRead);
    fs.readSync(fd, buf, 0, maxRead, stat.size - maxRead);
    fs.closeSync(fd);

    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type !== 'event_msg') continue;
      const pType = obj.payload?.type;
      if (pType === 'task_started') return 'RUN_STATE_RUNNING';
      if (pType === 'task_complete' || pType === 'turn_aborted') return 'RUN_STATE_IDLE';
    }
    return 'RUN_STATE_IDLE';
  } catch {
    return 'RUN_STATE_IDLE';
  }
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.join('\n\n').trim();
}

function formatCodexError(errSummary) {
  const text = String(errSummary || '未知错误').trim();
  if (/already has an active writer|thread-store conflict/i.test(text)) {
    return '该 Codex 会话正被桌面端或其他 Codex 进程占用，且队列直连未能接管。请检查桌面端状态或关闭对应会话后重试。';
  }
  return text;
}

function summarizeCodexExecInput(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) return '';
  const cmdMatch = s.match(/cmd\s*:\s*["'`]([^"'`\n]{1,90})/);
  if (cmdMatch && cmdMatch[1]) return cmdMatch[1];
  const toolMatch = s.match(/tools\.([a-zA-Z0-9_]+)\s*\(/);
  if (toolMatch && toolMatch[1]) return `${toolMatch[1]}(…)`;
  return truncateLine(s, 64);
}

function summarizeCodexRolloutStep(obj) {
  const p = obj?.payload || {};
  if (obj?.type === 'response_item') {
    if (p.type === 'reasoning') {
      const summary = Array.isArray(p.summary)
        ? p.summary.map((s) => (typeof s === 'string' ? s : s?.text || '')).filter(Boolean).join(' ')
        : '';
      return summary ? `💭 ${truncateLine(summary, 76)}` : '💭 推理思考中…';
    }
    if (p.type === 'custom_tool_call') {
      const name = String(p.name || 'tool');
      const preview = name === 'exec' ? summarizeCodexExecInput(p.input) : summarizeToolCall(name, p.input || '');
      return name === 'exec' && preview ? `🔧 \`exec\` ${truncateLine(preview, 64)}` : preview || `🔧 \`${name}\``;
    }
    if (p.type === 'function_call') {
      return summarizeToolCall(p.name || 'tool', p.arguments || '');
    }
  }
  return '';
}

function readRolloutTailLines(rolloutPath, maxBytes = 2000 * 1024) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return { lines: [], stat: null };
  const stat = fs.statSync(rolloutPath);
  const maxRead = Math.min(stat.size, maxBytes);
  const fd = fs.openSync(rolloutPath, 'r');
  const buf = Buffer.alloc(maxRead);
  fs.readSync(fd, buf, 0, maxRead, stat.size - maxRead);
  fs.closeSync(fd);
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  // If we started mid-file, drop the potentially truncated first line.
  if (stat.size > maxRead && lines.length > 0) lines.shift();
  return { lines: lines.filter(Boolean), stat };
}

function readRecentTurnsFromRollout(rolloutPath, defaultModel = '', { page = 1, pageSize = 3 } = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.min(Math.max(Number(pageSize) || 3, 1), 6);
  try {
    const { lines, stat } = readRolloutTailLines(rolloutPath, 2000 * 1024);
    if (!stat || !lines.length) {
      return { ok: true, total: 0, page: 1, totalPages: 1, pageSize: safePageSize, turns: [] };
    }

    const turns = [];
    let current = null;
    const flushCurrent = () => {
      if (current && current.reply) {
        turns.push(current);
      }
      current = null;
    };

    let currentModel = defaultModel || '';
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const p = obj.payload || {};
      if (obj.type === 'turn_context' && p.model) {
        currentModel = String(p.model);
        if (current && !current.model) current.model = currentModel;
        continue;
      }
      if (obj.type === 'response_item' && p.type === 'message' && p.role === 'user') {
        const txt = extractTextFromContent(p.content);
        if (txt && !isInternalUserMessage(txt)) {
          flushCurrent();
          current = {
            prompt: txt,
            reply: '',
            model: currentModel,
            createdAt: obj.timestamp || '',
          };
        }
        continue;
      }
      if (obj.type === 'response_item' && p.type === 'message' && p.role === 'assistant') {
        const txt = extractTextFromContent(p.content);
        if (txt) {
          if (!current) current = { prompt: '', reply: '', model: currentModel, createdAt: '' };
          current.reply = txt;
          current.createdAt = obj.timestamp || current.createdAt;
          if (currentModel) current.model = currentModel;
        }
        continue;
      }
      if (obj.type === 'event_msg' && p.type === 'task_complete') {
        const finalTxt = String(p.last_agent_message || '').trim();
        if (finalTxt) {
          if (!current) current = { prompt: '', reply: '', model: currentModel, createdAt: '' };
          current.reply = finalTxt;
          current.createdAt = obj.timestamp || current.createdAt;
          if (currentModel) current.model = currentModel;
        }
        flushCurrent();
      }
    }
    flushCurrent();

    const numbered = turns.map((t, idx) => ({ ...t, turnIndex: idx + 1 }));
    const total = numbered.length;
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const clampedPage = Math.min(safePage, totalPages);
    const reversed = [...numbered].reverse();
    const start = (clampedPage - 1) * safePageSize;
    return {
      ok: true,
      total,
      page: clampedPage,
      totalPages,
      pageSize: safePageSize,
      turns: reversed.slice(start, start + safePageSize),
    };
  } catch {
    return { ok: true, total: 0, page: 1, totalPages: 1, pageSize: safePageSize, turns: [] };
  }
}

function readLiveActivityFromRollout(rolloutPath, isLocked, defaultModel = '') {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) {
    return { found: false, running: false, turnId: '', promptText: '', steps: [], latestText: '', text: '', model: defaultModel, watermark: -1 };
  }
  try {
    const { lines, stat } = readRolloutTailLines(rolloutPath, 512 * 1024);
    if (!stat || !lines.length) {
      return { found: false, running: false, turnId: '', promptText: '', steps: [], latestText: '', text: '', model: defaultModel, watermark: -1 };
    }

    // Locate the most recent task_started and see if it is still open.
    let lastStartIdx = -1;
    let lastStartTurnId = '';
    let closed = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      let obj;
      try {
        obj = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (obj.type !== 'event_msg') continue;
      const pType = obj.payload?.type;
      if (pType === 'task_complete' || pType === 'turn_aborted') {
        closed = true;
      } else if (pType === 'task_started') {
        lastStartIdx = i;
        lastStartTurnId = String(obj.payload?.turn_id || '');
        break;
      }
    }

    const running = Boolean(isLocked && lastStartIdx !== -1 && !closed);
    if (lastStartIdx === -1) {
      return { found: false, running: false, turnId: '', promptText: '', steps: [], latestText: '', text: '', model: defaultModel, watermark: Math.floor(stat.mtimeMs) };
    }

    const steps = [];
    let promptText = '';
    let latestText = '';
    let model = defaultModel || '';
    for (let i = lastStartIdx; i < lines.length; i++) {
      let obj;
      try {
        obj = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const p = obj.payload || {};
      if (obj.type === 'turn_context' && p.model) {
        model = String(p.model);
        continue;
      }
      if (obj.type === 'response_item' && p.type === 'message' && p.role === 'user') {
        const txt = extractTextFromContent(p.content);
        if (txt && !isInternalUserMessage(txt)) promptText = txt;
        continue;
      }
      if (obj.type === 'response_item' && p.type === 'message' && p.role === 'assistant') {
        const txt = extractTextFromContent(p.content);
        if (txt) latestText = txt;
        continue;
      }
      const stepLabel = summarizeCodexRolloutStep(obj);
      if (stepLabel) pushRollingStep(steps, stepLabel, 8);
    }

    const text = formatActivityMarkdown({ steps, latestText });
    return {
      found: Boolean(text || running),
      running,
      turnId: lastStartTurnId,
      promptText,
      steps,
      latestText,
      text,
      model,
      watermark: Math.floor(stat.mtimeMs),
    };
  } catch {
    return { found: false, running: false, turnId: '', promptText: '', steps: [], latestText: '', text: '', model: defaultModel, watermark: -1 };
  }
}

function readLastReplyFromRollout(rolloutPath) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) {
    return { found: false, watermark: -1, content: '', model: '', createdAt: '', lastUserInput: '' };
  }
  try {
    const stat = fs.statSync(rolloutPath);
    // Read tail (up to 1.5 MB) to keep large rollouts fast
    const maxRead = Math.min(stat.size, 1500 * 1024);
    const fd = fs.openSync(rolloutPath, 'r');
    const buf = Buffer.alloc(maxRead);
    fs.readSync(fd, buf, 0, maxRead, stat.size - maxRead);
    fs.closeSync(fd);

    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    let lastAssistant = '';
    let lastAssistantAt = '';
    let lastUser = '';

    for (let i = lines.length - 1; i >= 0; i--) {
      let obj;
      try {
        obj = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const p = obj.payload || {};
      if (!lastAssistant && obj.type === 'response_item' && p.type === 'message' && p.role === 'assistant') {
        const txt = extractTextFromContent(p.content);
        if (txt) {
          lastAssistant = txt;
          lastAssistantAt = obj.timestamp || '';
        }
      }
      if (!lastUser && obj.type === 'response_item' && p.type === 'message' && p.role === 'user') {
        const txt = extractTextFromContent(p.content);
        if (txt && !isInternalUserMessage(txt)) {
          lastUser = txt;
        }
      }
      if (lastAssistant && lastUser) break;
    }

    if (!lastAssistant) {
      return { found: false, watermark: stat.mtimeMs, content: '', model: '', createdAt: '', lastUserInput: lastUser };
    }
    return {
      found: true,
      watermark: Math.floor(stat.mtimeMs),
      content: lastAssistant,
      model: '',
      createdAt: lastAssistantAt || new Date(stat.mtimeMs).toISOString(),
      lastUserInput: lastUser,
    };
  } catch {
    return { found: false, watermark: -1, content: '', model: '', createdAt: '', lastUserInput: '' };
  }
}

export const codexDriver = {
  id: 'codex',
  shortLabel: 'Codex',
  displayName: 'Codex',
  aliases: ['codex', 'cdx', 'codex-app'],
  mode: 'subprocess',

  async health() {
    const bin = resolveCodexBin();
    const db = findLatestStateDb();
    return new Promise((resolve) => {
      execFile(bin, ['--version'], { timeout: 3000 }, (err, stdout) => {
        if (err) {
          resolve({ ok: false, detail: '未检测到 codex CLI', error: err.message });
          return;
        }
        const ver = String(stdout || '').trim();
        resolve({
          ok: true,
          detail: `${ver}${db ? '' : '（无历史 DB）'}`,
        });
      });
    });
  },

  async listSessions({ query = '' } = {}) {
    // Codex persists subagent threads as archived=0 with a JSON `source`
    // (and usually an agent_path). They are internal threads, not user
    // conversations, so exclude them before applying the result limit.
    const [rows, activeWriters] = await Promise.all([
      queryThreads(
        `archived = 0 AND COALESCE(instr(source, '"subagent"'), 0) = 0 AND agent_path IS NULL`,
        150
      ),
      listActiveWriterLocks(),
    ]);
    const q = String(query || '').trim().toLowerCase();
    const items = [];
    for (const r of rows) {
      if (r.attached_thread_parent_id) continue;
      if (isBotmuxManaged(r)) continue;
      const title =
        cleanTitle(r.title) ||
        cleanTitle(r.preview) ||
        cleanTitle(r.first_user_message) ||
        '(无标题 Codex 会话)';
      const tsMs = Number(r.updated_at_ms || (r.updated_at ? r.updated_at * 1000 : 0));
      const updateTime = tsMs ? new Date(tsMs).toISOString() : '';
      const workspace = r.cwd || '';
      const locked = activeWriters.has(r.id);
      const runState = detectRolloutRunState(r.rollout_path || '', locked);
      const item = {
        driverId: 'codex',
        driverLabel: 'Codex',
        id: r.id,
        title,
        runState,
        locked,
        live: locked,
        updateTime,
        workspace,
        workspaceName: wsShort(workspace),
        model: r.model || '',
        rolloutPath: r.rollout_path || '',
      };
      if (
        !q ||
        item.title.toLowerCase().includes(q) ||
        item.workspace.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q)
      ) {
        items.push(item);
      }
    }
    return { ok: true, online: true, items };
  },

  async getSession(sessionId) {
    const safeId = String(sessionId || '').replace(/'/g, "''");
    const [rows, locked] = await Promise.all([
      queryThreads(`id = '${safeId}'`, 1),
      isThreadLocked(sessionId),
    ]);
    const r = rows[0];
    if (!r) return { ok: false, online: true, error: 'codex_session_not_found' };
    if (r.agent_path || String(r.source || '').includes('"subagent"')) {
      return { ok: false, online: true, error: 'codex_session_not_user_facing' };
    }
    const title =
      cleanTitle(r.title) ||
      cleanTitle(r.preview) ||
      cleanTitle(r.first_user_message) ||
      '(无标题 Codex 会话)';
    const tsMs = Number(r.updated_at_ms || (r.updated_at ? r.updated_at * 1000 : 0));
    const runState = detectRolloutRunState(r.rollout_path || '', locked);
    return {
      ok: true,
      online: true,
      session: {
        driverId: 'codex',
        driverLabel: 'Codex',
        id: r.id,
        title,
        runState,
        locked,
        live: locked,
        updateTime: tsMs ? new Date(tsMs).toISOString() : '',
        workspace: r.cwd || '',
        workspaceName: wsShort(r.cwd || ''),
        model: r.model || '',
        rolloutPath: r.rollout_path || '',
      },
    };
  },

  async getLastReply(sessionId) {
    const s = await this.getSession(sessionId);
    if (!s.ok || !s.session?.rolloutPath) {
      return { found: false, watermark: -1, content: '', model: '', createdAt: '', lastUserInput: '' };
    }
    const res = readLastReplyFromRollout(s.session.rolloutPath);
    return { ...res, model: res.model || s.session.model || '' };
  },

  async getRecentTurns(sessionId, { page = 1, pageSize = 3 } = {}) {
    const s = await this.getSession(sessionId);
    if (!s.ok || !s.session?.rolloutPath) {
      return { ok: true, total: 0, page: 1, totalPages: 1, pageSize, turns: [] };
    }
    return readRecentTurnsFromRollout(s.session.rolloutPath, s.session.model || '', { page, pageSize });
  },

  async getLiveActivity(sessionId) {
    const s = await this.getSession(sessionId);
    if (!s.ok || !s.session?.rolloutPath) {
      return { found: false, running: false, turnId: '', promptText: '', steps: [], latestText: '', text: '', model: '', watermark: -1 };
    }
    return readLiveActivityFromRollout(s.session.rolloutPath, Boolean(s.session.locked), s.session.model || '');
  },

  runTurn(sessionId, promptText, { workspace = '', onProgress, onComplete, onError }) {
    const bin = resolveCodexBin();
    const expectedPromptNorm = normalizePromptText(promptText);
    let finished = false;
    let activeCancel = null;

    const finishError = (msg) => {
      if (finished) return;
      finished = true;
      onError?.(formatCodexError(msg));
    };

    const finishComplete = (payload) => {
      if (finished) return;
      finished = true;
      onComplete?.(payload);
    };

    // Route 1: Live thread held by Codex Desktop App / TUI.
    // Use official `codex queue --thread <id> --message <text>` and watch the
    // rollout JSONL for the queued turn to start and complete.
    const startQueuedTurn = (meta) => {
      const rolloutPath = meta?.rollout_path || '';
      if (!rolloutPath || !fs.existsSync(rolloutPath)) {
        finishError('找不到该 Codex 会话的 rollout 日志文件，无法通过队列直连续聊。');
        return;
      }

      let offset = 0;
      try {
        offset = fs.statSync(rolloutPath).size;
      } catch {
        offset = 0;
      }

      let pollTimer = null;
      let timeoutTimer = null;
      let queueChild = null;
      let remainder = Buffer.alloc(0);
      let activeTurnId = '';
      let activeTurnModel = meta?.model ? String(meta.model) : '';
      let targetTurnId = '';
      let lastAssistantMessage = '';
      const steps = [];
      let tickBusy = false;
      const queuedAt = Date.now();

      const emitQueuedProgress = () => {
        const formatted = formatActivityMarkdown({ steps, latestText: lastAssistantMessage });
        if (formatted) onProgress?.(formatted);
      };

      const stopTimers = () => {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
      };

      activeCancel = () => {
        stopTimers();
        if (queueChild) {
          try {
            queueChild.kill('SIGTERM');
          } catch {}
        }
      };

      timeoutTimer = setTimeout(() => {
        stopTimers();
        finishError('Codex 队列执行超时（15 分钟）');
      }, 15 * 60 * 1000);

      queueChild = execFile(
        bin,
        ['queue', '--thread', sessionId, '--message', String(promptText || '')],
        { timeout: 15000, maxBuffer: 1024 * 1024, env: process.env },
        (err, stdout, stderr) => {
          queueChild = null;
          if (finished) return;
          if (err) {
            stopTimers();
            const detail = String(stderr || stdout || err.message || '').trim();
            finishError(`向 Codex 活跃会话入队失败：${detail}`);
            return;
          }
          pushRollingStep(steps, '📥 已加入 Codex 桌面端队列，等待执行…', 8);
          emitQueuedProgress();

          const processLine = (rawLine) => {
            const trimmed = rawLine.trim();
            if (!trimmed) return;
            let obj;
            try {
              obj = JSON.parse(trimmed);
            } catch {
              return;
            }
            const p = obj.payload || {};

            if (obj.type === 'event_msg' && p.type === 'task_started') {
              activeTurnId = String(p.turn_id || '');
              return;
            }

            if (obj.type === 'turn_context' && p.model) {
              if (!targetTurnId || p.turn_id === targetTurnId || p.turn_id === activeTurnId) {
                activeTurnModel = String(p.model);
              }
              return;
            }

            if (obj.type === 'response_item' && p.type === 'message' && p.role === 'user') {
              const txt = normalizePromptText(extractTextFromContent(p.content));
              if (!targetTurnId && activeTurnId && txt && txt === expectedPromptNorm) {
                targetTurnId = activeTurnId;
                lastAssistantMessage = '';
                pushRollingStep(steps, '🚀 Codex 桌面端已开始执行本轮提问', 8);
                emitQueuedProgress();
              }
              return;
            }

            if (obj.type === 'response_item' && p.type === 'message' && p.role === 'assistant') {
              if (targetTurnId && activeTurnId === targetTurnId) {
                const txt = extractTextFromContent(p.content);
                if (txt) {
                  lastAssistantMessage = txt;
                  emitQueuedProgress();
                }
              }
              return;
            }

            if (targetTurnId && activeTurnId === targetTurnId) {
              const stepLabel = summarizeCodexRolloutStep(obj);
              if (stepLabel && pushRollingStep(steps, stepLabel, 8)) {
                emitQueuedProgress();
                return;
              }
            }

            if (obj.type === 'event_msg' && p.type === 'task_complete') {
              const completedId = String(p.turn_id || '');
              if (targetTurnId && completedId === targetTurnId) {
                const finalMsg = String(p.last_agent_message || '').trim() || lastAssistantMessage.trim();
                stopTimers();
                finishComplete({
                  content: finalMsg || '（Codex 已完成本轮执行，无额外文本输出）',
                  model: activeTurnModel || meta?.model || 'codex',
                  createdAt: obj.timestamp || new Date().toISOString(),
                });
              }
              return;
            }

            if (obj.type === 'event_msg' && p.type === 'turn_aborted') {
              const abortedId = String(p.turn_id || '');
              if (targetTurnId && abortedId === targetTurnId) {
                stopTimers();
                finishError('Codex 本轮执行已被中断');
              }
            }
          };

          pollTimer = setInterval(async () => {
            if (finished || tickBusy) return;
            tickBusy = true;
            try {
              const stat = fs.statSync(rolloutPath);
              if (stat.size > offset) {
                const toRead = stat.size - offset;
                const fd = fs.openSync(rolloutPath, 'r');
                const chunk = Buffer.alloc(toRead);
                fs.readSync(fd, chunk, 0, toRead, offset);
                fs.closeSync(fd);
                offset = stat.size;

                const combined = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
                const lastNl = combined.lastIndexOf(0x0a);
                if (lastNl !== -1) {
                  const readyText = combined.subarray(0, lastNl).toString('utf8');
                  remainder = combined.subarray(lastNl + 1);
                  for (const line of readyText.split('\n')) {
                    if (finished) break;
                    processLine(line);
                  }
                } else {
                  remainder = combined;
                }
              }

              // If the desktop/TUI writer closed before picking up our queued prompt,
              // stop waiting and tell the user clearly.
              if (!finished && !targetTurnId && Date.now() - queuedAt > 25_000) {
                const stillLocked = await isThreadLocked(sessionId);
                if (!stillLocked && !finished && !targetTurnId) {
                  stopTimers();
                  finishError('Codex 桌面端已关闭该会话，排队消息未被消费；请重新发送消息以改用离线续聊模式。');
                }
              }
            } catch {
              // Ignore transient stat/read errors while rollout is being flushed.
            } finally {
              tickBusy = false;
            }
          }, 1000);
        }
      );
    };

    // Route 2: Unlocked thread — spawn `codex exec resume --json` directly.
    const startExecResumeTurn = (meta, { allowQueueFallback = true } = {}) => {
      const cwd =
        workspace && fs.existsSync(workspace)
          ? workspace
          : meta?.cwd && fs.existsSync(meta.cwd)
            ? meta.cwd
            : os.homedir();
      const outFile = path.join(os.tmpdir(), `hb-codex-last-${process.pid}-${randomUUID()}.txt`);
      const args = ['exec', 'resume', '--skip-git-repo-check', '--json', '-o', outFile];
      if (meta?.model) args.push('-m', String(meta.model));
      if (meta?.reasoning_effort) {
        args.push('-c', `model_reasoning_effort=${JSON.stringify(String(meta.reasoning_effort))}`);
      }
      args.push(sessionId, '-');

      const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
      let stdoutBuf = '';
      let stderrBuf = '';
      let lastAgentMessage = '';
      let modelName = meta?.model ? String(meta.model) : '';
      const execSteps = [];

      const emitExecProgress = () => {
        const formatted = formatActivityMarkdown({ steps: execSteps, latestText: lastAgentMessage });
        if (formatted) onProgress?.(formatted);
      };

      const cleanup = () => {
        try {
          if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
        } catch {}
      };

      const timer = setTimeout(() => {
        if (finished) return;
        try {
          child.kill('SIGTERM');
        } catch {}
        cleanup();
        finishError('Codex 执行超时（15 分钟）');
      }, 15 * 60 * 1000);

      activeCancel = () => {
        clearTimeout(timer);
        cleanup();
        try {
          child.kill('SIGTERM');
        } catch {}
      };

      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const ev = JSON.parse(trimmed);
            if (ev.model && !modelName) modelName = String(ev.model);
            const item = ev.item || ev.payload || {};
            if (ev.type === 'item.started' || ev.type === 'item.completed') {
              if (item.type === 'command_execution') {
                const cmd = truncateLine(item.command || '', 68);
                if (pushRollingStep(execSteps, cmd ? `🔧 \`shell\` ${cmd}` : '🔧 执行命令…', 8)) {
                  emitExecProgress();
                }
              } else if (item.type === 'mcp_tool_call' || item.type === 'function_call' || item.type === 'custom_tool_call') {
                const label = summarizeToolCall(item.tool || item.name || 'tool', item.arguments || item.input || '');
                if (pushRollingStep(execSteps, label, 8)) emitExecProgress();
              } else if (item.type === 'reasoning') {
                const rText = typeof item.text === 'string' ? truncateLine(item.text, 76) : '';
                if (pushRollingStep(execSteps, rText ? `💭 ${rText}` : '💭 推理思考中…', 8)) {
                  emitExecProgress();
                }
              }
            }
            if (ev.type === 'item.completed' && (item.type === 'agent_message' || item.type === 'message')) {
              const txt = typeof item.text === 'string' ? item.text.trim() : extractTextFromContent(item.content);
              if (txt) {
                lastAgentMessage = txt;
                emitExecProgress();
              }
            }
          } catch {}
        }
      });

      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000);
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        cleanup();
        finishError(`启动 codex 失败：${err.message}`);
      });

      child.on('close', (code) => {
        if (finished) return;
        clearTimeout(timer);
        let finalMsg = '';
        try {
          if (fs.existsSync(outFile)) {
            finalMsg = fs.readFileSync(outFile, 'utf8').trim();
          }
        } catch {}
        cleanup();
        if (!finalMsg) finalMsg = lastAgentMessage.trim();

        if (code === 0) {
          finishComplete({
            content: finalMsg || '（Codex 已完成本轮执行，无额外文本输出）',
            model: modelName || 'codex',
            createdAt: new Date().toISOString(),
          });
          return;
        }

        if (allowQueueFallback && /already has an active writer|thread-store conflict/i.test(stderrBuf)) {
          startQueuedTurn(meta);
          return;
        }

        const errSummary = stderrBuf.trim().split('\n').slice(-4).join('\n') || `exit code ${code}`;
        finishError(errSummary);
      });

      child.stdin.end(String(promptText || ''));
    };

    (async () => {
      try {
        const [meta, locked] = await Promise.all([getThreadMeta(sessionId), isThreadLocked(sessionId)]);
        if (finished) return;
        if (locked) {
          startQueuedTurn(meta);
        } else {
          startExecResumeTurn(meta, { allowQueueFallback: true });
        }
      } catch (err) {
        finishError(`启动 Codex 续聊失败：${err?.message || err}`);
      }
    })();

    return {
      cancel: () => {
        if (finished) return;
        finished = true;
        try {
          activeCancel?.();
        } catch {}
      },
    };
  },
};
