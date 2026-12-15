import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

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
      SELECT id, rollout_path, created_at, updated_at, updated_at_ms, cwd, title, first_user_message, preview, model, source, attached_thread_parent_id, agent_path
      FROM threads
      WHERE ${whereClause}
      ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC
      LIMIT ${Number(limit) || 120};
    `;
    execFile(resolveSqlite3(), ['-readonly', '-json', db, sql], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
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

function getThreadMetaSync(sessionId) {
  const db = findLatestStateDb();
  if (!db) return null;
  const safeId = String(sessionId || '').replace(/'/g, "''");
  const sql = `
    SELECT id, cwd, model, reasoning_effort
    FROM threads
    WHERE id = '${safeId}'
    LIMIT 1;
  `;
  try {
    const stdout = execFileSync(resolveSqlite3(), ['-readonly', '-json', db, sql], {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    }).toString();
    const rows = JSON.parse(stdout || '[]');
    return Array.isArray(rows) ? rows[0] || null : null;
  } catch {
    return null;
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
    const rows = await queryThreads(
      `archived = 0 AND COALESCE(instr(source, '"subagent"'), 0) = 0 AND agent_path IS NULL`,
      150
    );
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
      const item = {
        driverId: 'codex',
        driverLabel: 'Codex',
        id: r.id,
        title,
        runState: 'RUN_STATE_IDLE',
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
    const rows = await queryThreads(`id = '${safeId}'`, 1);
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
    return {
      ok: true,
      online: true,
      session: {
        driverId: 'codex',
        driverLabel: 'Codex',
        id: r.id,
        title,
        runState: 'RUN_STATE_IDLE',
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

  runTurn(sessionId, promptText, { workspace = '', onProgress, onComplete, onError }) {
    const bin = resolveCodexBin();
    const meta = getThreadMetaSync(sessionId);
    const cwd =
      workspace && fs.existsSync(workspace)
        ? workspace
        : meta?.cwd && fs.existsSync(meta.cwd)
          ? meta.cwd
          : os.homedir();
    const outFile = path.join(os.tmpdir(), `hb-codex-last-${process.pid}-${Date.now()}.txt`);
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
    let finished = false;

    const cleanup = () => {
      try {
        if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
      } catch {}
    };

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      cleanup();
      onError?.('Codex 执行超时（15 分钟）');
    }, 15 * 60 * 1000);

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
          if (ev.type === 'item.completed' && (item.type === 'agent_message' || item.type === 'message')) {
            const txt = typeof item.text === 'string' ? item.text.trim() : extractTextFromContent(item.content);
            if (txt) {
              lastAgentMessage = txt;
              onProgress?.(txt);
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
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cleanup();
      onError?.(`启动 codex 失败：${err.message}`);
    });

    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      let finalMsg = '';
      try {
        if (fs.existsSync(outFile)) {
          finalMsg = fs.readFileSync(outFile, 'utf8').trim();
        }
      } catch {}
      cleanup();
      if (!finalMsg) finalMsg = lastAgentMessage.trim();

      if (code === 0 && finalMsg) {
        onComplete?.({
          content: finalMsg,
          model: modelName || 'codex',
          createdAt: new Date().toISOString(),
        });
      } else if (code === 0) {
        onComplete?.({
          content: '（Codex 已完成本轮执行，无额外文本输出）',
          model: modelName || 'codex',
          createdAt: new Date().toISOString(),
        });
      } else {
        const errSummary = stderrBuf.trim().split('\n').slice(-4).join('\n') || `exit code ${code}`;
        onError?.(errSummary);
      }
    });

    child.stdin.end(String(promptText || ''));
    return {
      cancel: () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cleanup();
        try {
          child.kill('SIGTERM');
        } catch {}
      },
    };
  },
};
