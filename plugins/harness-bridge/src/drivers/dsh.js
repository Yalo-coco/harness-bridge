import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const PROJCACHE_SESSIONS_DIR = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions');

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

    const turns = Array.isArray(rows.turnOutline?.val?.turns) ? rows.turnOutline.val.turns : [];
    const firstPrompt = turns[0]?.prompt || '';
    if (String(firstPrompt).includes('<botmux_routing>')) return null;

    const rawTitle =
      cleanTitle(rows.title?.val) ||
      cleanTitle(firstPrompt) ||
      '(无标题 DSH 会话)';

    const tsMs = Number(meta.lastPromptAt || identity.createdAt || stat.mtimeMs);
    const openTurn = rows.turnBoundary?.val?.openTurnStartSeq;
    const modelSel = rows.modelSelection?.val;
    const model =
      typeof modelSel === 'string'
        ? modelSel
        : String(modelSel?.model || modelSel?.modelId || modelSel?.id || '');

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
      model,
      lastReply,
      lastUserInput,
      turnCount: turns.length,
    };
  } catch {
    return null;
  }
}

export const dshDriver = {
  id: 'dsh',
  shortLabel: 'DSH',
  displayName: 'DeepSeek Harness',
  aliases: ['dsh', 'deepseek', 'deepseek-harness'],
  mode: 'subprocess',

  async health() {
    const bin = resolveDshBin();
    return new Promise((resolve) => {
      execFile(bin, ['--version'], { timeout: 3000 }, (err, stdout) => {
        if (err) {
          resolve({ ok: false, detail: '未检测到 dsh CLI', error: err.message });
          return;
        }
        resolve({
          ok: true,
          detail: `dsh ${String(stdout || '').trim()}`,
        });
      });
    });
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
    return { ok: true, online: true, items };
  },

  async getSession(sessionId) {
    const file = path.join(PROJCACHE_SESSIONS_DIR, `${sessionId}.json`);
    if (!fs.existsSync(file)) {
      return { ok: false, online: true, error: 'dsh_session_not_found' };
    }
    const entry = readProjCacheEntry(file);
    if (!entry) {
      return { ok: false, online: true, error: 'dsh_session_unreadable' };
    }
    return { ok: true, online: true, session: entry };
  },

  async getLastReply(sessionId) {
    const s = await this.getSession(sessionId);
    if (!s.ok || !s.session) {
      return { found: false, watermark: -1, content: '', model: '', createdAt: '', lastUserInput: '' };
    }
    return {
      found: Boolean(s.session.lastReply),
      watermark: s.session.turnCount || 0,
      content: s.session.lastReply || '',
      model: s.session.model || 'dsh',
      createdAt: s.session.updateTime || '',
      lastUserInput: s.session.lastUserInput || '',
    };
  },

  runTurn(sessionId, promptText, { workspace = '', onComplete, onError }) {
    const bin = resolveDshBin();
    const cwd = workspace && fs.existsSync(workspace) ? workspace : os.homedir();
    const args = ['--profile', 'headless', '--session-id', sessionId, '-'];

    const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    let stdoutBuf = '';
    let stderrBuf = '';
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      onError?.('DeepSeek Harness 执行超时（15 分钟）');
    }, 15 * 60 * 1000);

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000);
    });

    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      onError?.(`启动 dsh 失败：${err.message}`);
    });

    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const reply = stdoutBuf.trim();
      if (code === 0) {
        onComplete?.({
          content: reply || '（DeepSeek Harness 已完成本轮执行，无额外文本输出）',
          model: 'dsh',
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
        try {
          child.kill('SIGTERM');
        } catch {}
      },
    };
  },
};
