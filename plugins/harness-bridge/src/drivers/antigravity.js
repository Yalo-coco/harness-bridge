import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatActivityMarkdown, pushRollingStep, summarizeToolCall } from '../core/progress.js';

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
    execFile(
      resolveSqlite3(),
      ['-cmd', '.timeout 2000', '-cmd', 'PRAGMA query_only=ON;', '-json', SUMMARY_DB_PATH, sql],
      { timeout: 5000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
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

function wsShort(ws) {
  if (!ws) return '';
  const cleaned = String(ws).replace(/\/+$/, '');
  return path.basename(cleaned) || cleaned;
}

function extractAgyUserPrompt(obj) {
  if (!obj || typeof obj.content !== 'string') return '';
  const raw = obj.content.trim();
  if (!raw) return '';
  if (obj.source === 'USER_EXPLICIT') {
    const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
    const extracted = (m ? m[1] : raw).trim();
    return extracted;
  }
  if (obj.source === 'SYSTEM' && obj.type === 'SYSTEM_MESSAGE') {
    // Messages injected by our Antigravity sidecar appear as high-priority system messages.
    const m = raw.match(/sender=system\s+priority=MESSAGE_PRIORITY_HIGH\s+content=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/);
    if (m && m[1] && !m[1].trim().startsWith('[Notice]')) {
      return m[1].trim();
    }
  }
  return '';
}

function resolveFullContentMap(fullPath, targetSteps) {
  const result = new Map();
  if (!targetSteps.size || !fs.existsSync(fullPath)) return result;
  try {
    const lines = fs.readFileSync(fullPath, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      let fo;
      try {
        fo = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (targetSteps.has(fo.step_index) && typeof fo.content === 'string' && fo.content.trim()) {
        result.set(fo.step_index, fo.content.trim());
        if (result.size >= targetSteps.size) break;
      }
    }
  } catch {}
  return result;
}

export const antigravityDriver = {
  id: 'antigravity',
  shortLabel: 'AGY',
  displayName: 'Antigravity',
  aliases: ['antigravity', 'agy'],
  mode: 'push',

  async health() {
    const res = await sidecarRequest('GET', '/health', undefined, 3000);
    if (res.ok) {
      return {
        ok: true,
        detail: res.data?.lsVersion || 'sidecar online',
        raw: res.data,
      };
    }
    return {
      ok: false,
      detail: fs.existsSync(SUMMARY_DB_PATH) ? 'Sidecar 离线（仅可读历史）' : '未检测到 Antigravity',
      error: res.error || 'offline',
    };
  },

  async listSessions({ query = '' } = {}) {
    const [liveRes, dbMap] = await Promise.all([
      sidecarRequest('POST', '/list-conversations', { pageSize: 100, includeArchived: false }, 8000),
      querySummariesMetadata(),
    ]);

    const items = [];
    let online = false;

    if (liveRes.ok && Array.isArray(liveRes.data?.data?.conversations)) {
      online = true;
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
          driverId: 'antigravity',
          driverLabel: 'AGY',
          id,
          title,
          runState: conv.state?.runState || 'RUN_STATE_IDLE',
          updateTime: conv.state?.updateTime || meta.lastModifiedTime || '',
          workspace: meta.workspace || '',
          workspaceName: wsShort(meta.workspace || ''),
        });
      }
    } else {
      for (const [id, meta] of dbMap.entries()) {
        if (meta.source === 'CORTEX_TRAJECTORY_SOURCE_CLI') continue;
        if (!fs.existsSync(path.join(AGY_DATA_DIR, 'conversations', `${id}.db`))) continue;
        const title = (meta.title || '').trim() || (meta.preview || '').trim() || '(无标题会话)';
        items.push({
          driverId: 'antigravity',
          driverLabel: 'AGY',
          id,
          title,
          runState: meta.status === 'CASCADE_RUN_STATUS_RUNNING' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
          updateTime: meta.lastModifiedTime || '',
          workspace: meta.workspace || '',
          workspaceName: wsShort(meta.workspace || ''),
        });
      }
    }

    const q = String(query || '').trim().toLowerCase();
    const filtered = q
      ? items.filter(
          (i) =>
            i.title.toLowerCase().includes(q) ||
            i.workspace.toLowerCase().includes(q) ||
            i.id.toLowerCase().includes(q)
        )
      : items;

    return { ok: true, online, items: filtered };
  },

  async getSession(sessionId) {
    const [liveRes, dbMap] = await Promise.all([
      sidecarRequest('POST', '/get-conversation', { conversationId: sessionId }, 8000),
      querySummariesMetadata(),
    ]);
    const meta = dbMap.get(sessionId) || {};
    if (liveRes.ok && liveRes.data?.data?.id) {
      const conv = liveRes.data.data;
      return {
        ok: true,
        online: true,
        session: {
          driverId: 'antigravity',
          driverLabel: 'AGY',
          id: conv.id,
          title:
            (conv.annotations?.title || '').trim() ||
            (conv.state?.summary || '').trim() ||
            (meta.title || '').trim() ||
            '(无标题会话)',
          runState: conv.state?.runState || 'RUN_STATE_IDLE',
          updateTime: conv.state?.updateTime || meta.lastModifiedTime || '',
          workspace: meta.workspace || '',
          workspaceName: wsShort(meta.workspace || ''),
        },
      };
    }
    if (meta.title || fs.existsSync(path.join(AGY_DATA_DIR, 'conversations', `${sessionId}.db`))) {
      return {
        ok: true,
        online: false,
        session: {
          driverId: 'antigravity',
          driverLabel: 'AGY',
          id: sessionId,
          title: (meta.title || meta.preview || '(无标题会话)').trim(),
          runState: 'RUN_STATE_IDLE',
          updateTime: meta.lastModifiedTime || '',
          workspace: meta.workspace || '',
          workspaceName: wsShort(meta.workspace || ''),
        },
      };
    }
    return { ok: false, online: false, error: liveRes.error || 'conversation_not_found' };
  },

  async getLastReply(sessionId, explicitTranscriptPath = '') {
    const logsDir = explicitTranscriptPath
      ? path.dirname(explicitTranscriptPath)
      : path.join(AGY_DATA_DIR, 'brain', sessionId, '.system_generated', 'logs');
    const compactPath = explicitTranscriptPath || path.join(logsDir, 'transcript.jsonl');
    const fullPath = path.join(logsDir, 'transcript_full.jsonl');

    if (!fs.existsSync(compactPath)) {
      return { found: false, watermark: -1, content: '', model: '', createdAt: '', lastUserInput: '' };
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
      if (
        !lastReply &&
        obj.source === 'MODEL' &&
        obj.type === 'PLANNER_RESPONSE' &&
        obj.status === 'DONE' &&
        typeof obj.content === 'string' &&
        obj.content.trim()
      ) {
        lastReply = obj;
      }
      if (!lastUserInput && obj.source === 'USER_EXPLICIT' && typeof obj.content === 'string' && obj.content.trim()) {
        lastUserInput = obj.content.trim();
      }
      if (lastReply && lastUserInput) break;
    }

    if (!lastReply) {
      return { found: false, watermark: -1, content: '', model: '', createdAt: '', lastUserInput };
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
      watermark: typeof lastReply.step_index === 'number' ? lastReply.step_index : -1,
      content: fullContent.trim(),
      model: lastReply.model || '',
      createdAt: lastReply.created_at || '',
      lastUserInput,
    };
  },

  async getRecentTurns(sessionId, { page = 1, pageSize = 3, explicitTranscriptPath = '' } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const safePageSize = Math.min(Math.max(Number(pageSize) || 3, 1), 6);
    const logsDir = explicitTranscriptPath
      ? path.dirname(explicitTranscriptPath)
      : path.join(AGY_DATA_DIR, 'brain', sessionId, '.system_generated', 'logs');
    const compactPath = explicitTranscriptPath || path.join(logsDir, 'transcript.jsonl');
    const fullPath = path.join(logsDir, 'transcript_full.jsonl');

    if (!fs.existsSync(compactPath)) {
      return { ok: true, total: 0, page: 1, totalPages: 1, pageSize: safePageSize, turns: [] };
    }

    const lines = fs.readFileSync(compactPath, 'utf8').split('\n').filter(Boolean);
    const turns = [];
    let current = null;

    const flushCurrent = () => {
      if (current && (current.reply || current.prompt)) {
        turns.push(current);
      }
      current = null;
    };

    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const userPrompt = extractAgyUserPrompt(obj);
      if (userPrompt) {
        flushCurrent();
        current = {
          prompt: userPrompt,
          reply: '',
          model: '',
          createdAt: obj.created_at || '',
          stepIndex: typeof obj.step_index === 'number' ? obj.step_index : -1,
          truncated: false,
        };
        continue;
      }
      if (
        obj.source === 'MODEL' &&
        obj.type === 'PLANNER_RESPONSE' &&
        obj.status === 'DONE' &&
        typeof obj.content === 'string' &&
        obj.content.trim()
      ) {
        if (!current) {
          current = { prompt: '', reply: '', model: '', createdAt: '', stepIndex: -1, truncated: false };
        }
        current.reply = obj.content.trim();
        current.model = obj.model || current.model;
        current.createdAt = obj.created_at || current.createdAt;
        current.stepIndex = typeof obj.step_index === 'number' ? obj.step_index : current.stepIndex;
        current.truncated = Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes('content');
      }
    }
    flushCurrent();

    const numbered = turns
      .filter((t) => t.reply)
      .map((t, idx) => ({ ...t, turnIndex: idx + 1 }));
    const total = numbered.length;
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const clampedPage = Math.min(safePage, totalPages);
    const reversed = [...numbered].reverse();
    const start = (clampedPage - 1) * safePageSize;
    const pageSlice = reversed.slice(start, start + safePageSize);

    const truncatedSteps = new Set(pageSlice.filter((t) => t.truncated && t.stepIndex >= 0).map((t) => t.stepIndex));
    if (truncatedSteps.size) {
      const fullMap = resolveFullContentMap(fullPath, truncatedSteps);
      for (const item of pageSlice) {
        if (item.truncated && fullMap.has(item.stepIndex)) {
          item.reply = fullMap.get(item.stepIndex);
        }
      }
    }

    return {
      ok: true,
      total,
      page: clampedPage,
      totalPages,
      pageSize: safePageSize,
      turns: pageSlice.map(({ turnIndex, prompt, reply, model, createdAt }) => ({
        turnIndex,
        prompt,
        reply,
        model,
        createdAt,
      })),
    };
  },

  async getLiveActivity(sessionId, { sinceWatermark = -1, explicitTranscriptPath = '' } = {}) {
    const logsDir = explicitTranscriptPath
      ? path.dirname(explicitTranscriptPath)
      : path.join(AGY_DATA_DIR, 'brain', sessionId, '.system_generated', 'logs');
    const compactPath = explicitTranscriptPath || path.join(logsDir, 'transcript.jsonl');

    if (!fs.existsSync(compactPath)) {
      return { found: false, watermark: sinceWatermark, steps: [], latestText: '', text: '', promptText: '' };
    }

    const lines = fs.readFileSync(compactPath, 'utf8').split('\n').filter(Boolean);
    const steps = [];
    let latestWatermark = sinceWatermark;
    let latestText = '';
    let promptText = '';

    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : -1;
      if (stepIdx <= sinceWatermark) continue;
      if (stepIdx > latestWatermark) latestWatermark = stepIdx;

      const u = extractAgyUserPrompt(obj);
      if (u) {
        promptText = u;
        continue;
      }

      if (obj.source === 'MODEL' && obj.type === 'PLANNER_RESPONSE') {
        if (Array.isArray(obj.tool_calls) && obj.tool_calls.length) {
          for (const tc of obj.tool_calls) {
            pushRollingStep(steps, summarizeToolCall(tc?.name || 'tool', tc?.args || ''), 8);
          }
        } else if (typeof obj.thinking === 'string' && obj.thinking.trim() && !(obj.content || '').trim()) {
          pushRollingStep(steps, '💭 思考分析中…', 8);
        }
        if (obj.status === 'DONE' && typeof obj.content === 'string' && obj.content.trim()) {
          latestText = obj.content.trim();
        }
      }
    }

    const text = formatActivityMarkdown({ steps, latestText });
    return {
      found: Boolean(text || latestWatermark > sinceWatermark),
      watermark: latestWatermark,
      steps,
      latestText,
      text,
      promptText,
    };
  },

  async sendMessage(sessionId, content, { title = '飞书' } = {}) {
    return sidecarRequest(
      'POST',
      '/send-message',
      {
        conversationId: sessionId,
        title,
        content,
      },
      30000
    );
  },
};
