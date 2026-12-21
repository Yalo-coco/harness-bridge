export function truncateLine(raw, maxLen = 88) {
  const clean = String(raw || '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function pushRollingStep(steps, label, maxSteps = 8) {
  const clean = truncateLine(label, 96);
  if (!clean) return false;
  if (steps.length > 0 && steps[steps.length - 1] === clean) {
    return false;
  }
  steps.push(clean);
  if (steps.length > maxSteps) {
    steps.splice(0, steps.length - maxSteps);
  }
  return true;
}

export function summarizeToolCall(name, rawArgs = '') {
  const tool = String(name || 'tool').trim() || 'tool';
  let detail = '';
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        detail = pickToolArgPreview(parsed);
      } catch {
        detail = trimmed;
      }
    } else {
      detail = trimmed;
    }
  } else if (rawArgs && typeof rawArgs === 'object') {
    detail = pickToolArgPreview(rawArgs);
  }
  const cleanDetail = truncateLine(detail, 64);
  return cleanDetail ? `🔧 \`${tool}\` ${cleanDetail}` : `🔧 \`${tool}\``;
}

function pickToolArgPreview(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of [
    'cmd',
    'command',
    'CommandLine',
    'path',
    'Path',
    'file_path',
    'query',
    'url',
    'pattern',
    'task_name',
    'toolSummary',
    'Description',
  ]) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim().replace(/\\"/g, '"').replace(/^"|"$/g, '');
    }
  }
  return '';
}

export function formatActivityMarkdown({ steps = [], latestText = '', maxSteps = 8, maxTextLen = 1800 } = {}) {
  const parts = [];
  const visibleSteps = Array.isArray(steps) ? steps.slice(-maxSteps).filter(Boolean) : [];
  if (visibleSteps.length) {
    parts.push(`**执行步骤（最近 ${visibleSteps.length} 步）**\n${visibleSteps.map((s) => `- ${s}`).join('\n')}`);
  }
  const cleanText = String(latestText || '').trim();
  if (cleanText) {
    const clipped = cleanText.length > maxTextLen ? `${cleanText.slice(0, maxTextLen - 1)}…` : cleanText;
    parts.push(visibleSteps.length ? `**最新输出**\n${clipped}` : clipped);
  }
  return parts.join('\n\n').trim();
}
