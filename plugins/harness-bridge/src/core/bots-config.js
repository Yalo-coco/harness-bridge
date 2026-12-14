import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BOTS_CONFIG_PATH = process.env.BOTS_CONFIG || path.join(os.homedir(), '.botmux', 'bots.json');

let cache = { mtimeMs: 0, loadedAt: 0, byAppId: new Map(), list: [] };

function resolveApiBase(domain) {
  const d = String(domain || '').trim().toLowerCase();
  if (!d || d === 'feishu' || d.includes('feishu.cn')) return 'https://open.feishu.cn';
  if (d === 'lark' || d.includes('larksuite.com')) return 'https://open.larksuite.com';
  if (d.startsWith('http://') || d.startsWith('https://')) return d.replace(/\/+$/, '');
  return 'https://open.feishu.cn';
}

export function mapCliIdToDriver(cliId) {
  const raw = String(cliId || '').trim().toLowerCase();
  if (!raw) return 'all';
  if (raw === 'antigravity' || raw === 'agy') return 'antigravity';
  if (raw === 'codex' || raw === 'codex-app' || raw.startsWith('codex')) return 'codex';
  if (raw === 'dsh' || raw === 'deepseek' || raw === 'deepseek-harness') return 'dsh';
  return 'all';
}

export function loadBotsConfig() {
  try {
    const stat = fs.statSync(BOTS_CONFIG_PATH);
    if (cache.mtimeMs === stat.mtimeMs && Date.now() - cache.loadedAt < 30000) {
      return cache;
    }
    const raw = JSON.parse(fs.readFileSync(BOTS_CONFIG_PATH, 'utf8'));
    const bots = Array.isArray(raw) ? raw : Array.isArray(raw?.bots) ? raw.bots : [];
    const byAppId = new Map();
    const list = [];
    for (const b of bots) {
      if (!b || typeof b !== 'object') continue;
      const appId = String(b.larkAppId || b.appId || '').trim();
      const appSecret = String(b.larkAppSecret || b.appSecret || '').trim();
      if (!appId) continue;
      const entry = {
        name: b.name || '',
        larkAppId: appId,
        larkAppSecret: appSecret,
        cliId: String(b.cliId || '').trim(),
        defaultDriver: mapCliIdToDriver(b.cliId),
        apiBase: resolveApiBase(b.larkDomain || b.domain),
      };
      byAppId.set(appId, entry);
      list.push(entry);
    }
    cache = { mtimeMs: stat.mtimeMs, loadedAt: Date.now(), byAppId, list };
    return cache;
  } catch {
    return cache;
  }
}

export function getBotConfig(larkAppId) {
  const cfg = loadBotsConfig();
  if (larkAppId && cfg.byAppId.has(larkAppId)) {
    return cfg.byAppId.get(larkAppId);
  }
  return cfg.list[0] || null;
}

export function resolveDefaultDriverForBot(larkAppId) {
  const bot = getBotConfig(larkAppId);
  return bot ? bot.defaultDriver : 'all';
}
