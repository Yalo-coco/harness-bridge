import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SIDECAR_BASE = process.env.AGY_BRIDGE_SIDECAR_URL || 'http://127.0.0.1:19471';
const AGY_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const SIDECAR_TOKEN_PATH = path.join(AGY_DATA_DIR, 'sidecar_data', 'botmux-agy-bridge', 'data', 'bridge.token');
const SUMMARY_DB_PATH = path.join(AGY_DATA_DIR, 'conversation_summaries.db');

function resolveSqlite3() {
  for (const p of ['/usr/bin/sqlite3', '/opt/homebrew/bin/sqlite3', '/usr/local/bin/sqlite3', 'sqlite3']) {
    if (p === 'sqlite3' || fs.existsSync(p)) return p;
  }
  return 'sqlite3';
}

function readSidecarToken() {
  try {
    return fs.readFileSync(SIDECAR_TOKEN_PATH, 'utf8').trim();
  } catch {
    return '';
  }
}

async function sidecarRequest(method, endpoint, body = undefined, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {};
    if (endpoint !== '/health') {
      const tok = readSidecarToken();
      if (tok) headers.Authorization = `Bearer ${tok}`;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const resp = await fetch(`${SIDECAR_BASE}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
    return { ok: resp.ok && json?.ok !== false, status: resp.status, data: json };
  } catch (err) {
    return { ok: false, status: 0, error: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function getSidecarHealth() {
  return sidecarRequest('GET', '/health', undefined, 3000);
}

function querySummariesMetadata() {
  return new Promise((resolve) => {
    if (!fs.existsSync(SUMMARY_DB_PATH)) {
      resolve(new Map());
      return;
    }
    const sql = `
      SELECT conversation_id, title, preview, step_count, workspace_uris, last_modified_time, status, source
      FROM conversation_summaries
      WHERE parent_conversation_id = ''
      ORDER BY last_modified_time DESC
      LIMIT 200;
    `;
    execFile(resolveSqlite3(), ['-readonly', '-json', SUMMARY_DB_PATH, sql], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout.trim()) {
        resolve(new Map());
        return;
      }
      try {
        const rows = JSON.parse(stdout);
        const map = new Map();
        for (const r of rows) {
          let workspace = '';
          try {
            const uris = JSON.parse(r.workspace_uris || '[]');
            if (Array.isArray(uris) && uris[0]) {
              workspace = String(uris[0]).replace(/^file:\/\//, '');
            }
          } catch {}
          map.set(r.conversation_id, {
            title: r.title || '',
            preview: r.preview || '',
            stepCount: Number(r.step_count || 0),
            workspace,
            lastModifiedTime: r.last_modified_time || '',
            status: r.status || '',
            source: r.source || '',
          });
        }
        resolve(map);
      } catch {
        resolve(new Map());
      }
    });
  });
}

export function workspaceShortName(workspace) {
  if (!workspace) return '';
  const cleaned = String(workspace).replace(/\/+$/, '');
  return path.basename(cleaned) || cleaned;
}

export function formatTimeCST(isoStr) {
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

export async function listDesktopConversations({ limit = 8, query = '', page = 1 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 8, 1), 20);
  const safePage = Math.max(Number(page) || 1, 1);

  const [liveRes, dbMap] = await Promise.all([
    sidecarRequest('POST', '/list-conversations', { pageSize: 100, includeArchived: false }, 8000),
    querySummariesMetadata(),
  ]);

  let items = [];
  let sidecarOnline = false;

  if (liveRes.ok && Array.isArray(liveRes.data?.data?.conversations)) {
    sidecarOnline = true;
    for (const conv of liveRes.data.data.conversations) {
      const id = conv.id;
      if (!id) continue;
      const meta = dbMap.get(id) || {};
      const title =
        (conv.annotations?.title || '').trim() ||
        (conv.state?.summary || '').trim() ||
        (meta.title || '').trim() ||
        (meta.preview || '').trim() ||
        '(无标题会话)';
      items.push({
        id,
        title,
        runState: conv.state?.runState || 'RUN_STATE_IDLE',
        updateTime: conv.state?.updateTime || meta.lastModifiedTime || '',
        workspace: meta.workspace || '',
        workspaceName: workspaceShortName(meta.workspace || ''),
        stepCount: meta.stepCount || 0,
        projectId: conv.metadata?.projectId || '',
      });
    }
  } else {
    // Fallback to read-only SQLite listing (only real desktop app conversations)
    for (const [id, meta] of dbMap.entries()) {
      if (meta.source === 'CORTEX_TRAJECTORY_SOURCE_CLI') continue;
      if (!fs.existsSync(path.join(AGY_DATA_DIR, 'conversations', `${id}.db`))) continue;
      const title = (meta.title || '').trim() || (meta.preview || '').trim() || '(无标题会话)';
      items.push({
        id,
        title,
        runState: meta.status === 'CASCADE_RUN_STATUS_RUNNING' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
        updateTime: meta.lastModifiedTime || '',
        workspace: meta.workspace || '',
        workspaceName: workspaceShortName(meta.workspace || ''),
        stepCount: meta.stepCount || 0,
        projectId: '',
      });
    }
  }

  items.sort((a, b) => {
    const ta = Date.parse(a.updateTime || 0) || 0;
    const tb = Date.parse(b.updateTime || 0) || 0;
    return tb - ta;
  });

  const q = String(query || '').trim().toLowerCase();
  if (q) {
    items = items.filter((item) => {
      return (
        item.title.toLowerCase().includes(q) ||
        item.workspace.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q)
      );
    });
  }

  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const clampedPage = Math.min(safePage, totalPages);
  const start = (clampedPage - 1) * safeLimit;
  const pageItems = items.slice(start, start + safeLimit);

  return {
    sidecarOnline,
    total,
    page: clampedPage,
    totalPages,
    limit: safeLimit,
    query: q,
    items: pageItems,
  };
}

export async function getDesktopConversation(conversationId) {
  const [liveRes, dbMap] = await Promise.all([
    sidecarRequest('POST', '/get-conversation', { conversationId }, 8000),
    querySummariesMetadata(),
  ]);
  const meta = dbMap.get(conversationId) || {};
  if (liveRes.ok && liveRes.data?.data?.id) {
    const conv = liveRes.data.data;
    return {
      ok: true,
      sidecarOnline: true,
      conversation: {
        id: conv.id,
        title:
          (conv.annotations?.title || '').trim() ||
          (conv.state?.summary || '').trim() ||
          (meta.title || '').trim() ||
          '(无标题会话)',
        runState: conv.state?.runState || 'RUN_STATE_IDLE',
        updateTime: conv.state?.updateTime || meta.lastModifiedTime || '',
        workspace: meta.workspace || '',
        workspaceName: workspaceShortName(meta.workspace || ''),
        stepCount: meta.stepCount || 0,
      },
    };
  }
  if (meta.title || fs.existsSync(path.join(AGY_DATA_DIR, 'conversations', `${conversationId}.db`))) {
    return {
      ok: true,
      sidecarOnline: false,
      conversation: {
        id: conversationId,
        title: (meta.title || meta.preview || '(无标题会话)').trim(),
        runState: 'RUN_STATE_IDLE',
        updateTime: meta.lastModifiedTime || '',
        workspace: meta.workspace || '',
        workspaceName: workspaceShortName(meta.workspace || ''),
        stepCount: meta.stepCount || 0,
      },
    };
  }
  return { ok: false, sidecarOnline: liveRes.ok, error: liveRes.error || 'conversation_not_found' };
}

export async function sendMessageToDesktopConversation(conversationId, content, title = 'Feishu') {
  return sidecarRequest(
    'POST',
    '/send-message',
    {
      conversationId,
      title,
      content,
    },
    30000
  );
}

export function readTranscriptLastReply(conversationId, explicitTranscriptPath = '') {
  const logsDir = explicitTranscriptPath
    ? path.dirname(explicitTranscriptPath)
    : path.join(AGY_DATA_DIR, 'brain', conversationId, '.system_generated', 'logs');
  const compactPath = explicitTranscriptPath || path.join(logsDir, 'transcript.jsonl');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');

  if (!fs.existsSync(compactPath)) {
    return { found: false, stepIndex: -1, content: '', model: '', createdAt: '', lastUserInput: '' };
  }

  const lines = fs.readFileSync(compactPath, 'utf8').split('\n').filter(Boolean);
  let lastReply = null;
  let lastUserInput = '';

  for (let i = lines.length - 1; i >= 0; i--) {
    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!lastReply && obj.source === 'MODEL' && obj.type === 'PLANNER_RESPONSE' && obj.status === 'DONE' && typeof obj.content === 'string' && obj.content.trim()) {
      lastReply = obj;
    }
    if (!lastUserInput && obj.source === 'USER_EXPLICIT' && typeof obj.content === 'string' && obj.content.trim()) {
      lastUserInput = obj.content.trim();
    }
    if (lastReply && lastUserInput) break;
  }

  if (!lastReply) {
    return { found: false, stepIndex: -1, content: '', model: '', createdAt: '', lastUserInput };
  }

  let fullContent = lastReply.content;
  const truncated = Array.isArray(lastReply.truncated_fields) && lastReply.truncated_fields.includes('content');
  if (truncated && fs.existsSync(fullPath)) {
    try {
      const fullLines = fs.readFileSync(fullPath, 'utf8').split('\n').filter(Boolean);
      for (let i = fullLines.length - 1; i >= 0; i--) {
        const fo = JSON.parse(fullLines[i]);
        if (fo.step_index === lastReply.step_index && typeof fo.content === 'string' && fo.content.trim()) {
          fullContent = fo.content;
          break;
        }
      }
    } catch {}
  }

  return {
    found: true,
    stepIndex: typeof lastReply.step_index === 'number' ? lastReply.step_index : -1,
    content: fullContent.trim(),
    model: lastReply.model || '',
    createdAt: lastReply.created_at || '',
    lastUserInput,
  };
}
