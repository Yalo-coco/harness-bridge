import { antigravityDriver } from './antigravity.js';
import { codexDriver } from './codex.js';
import { dshDriver } from './dsh.js';

export const DRIVERS = [antigravityDriver, codexDriver, dshDriver];

const BY_ID = new Map();
const BY_ALIAS = new Map();

for (const d of DRIVERS) {
  BY_ID.set(d.id, d);
  for (const a of d.aliases || [d.id]) {
    BY_ALIAS.set(String(a).toLowerCase(), d);
  }
}

export function getDriver(idOrAlias) {
  if (!idOrAlias) return null;
  const key = String(idOrAlias).trim().toLowerCase();
  return BY_ID.get(key) || BY_ALIAS.get(key) || null;
}

export function normalizeHarnessFilter(raw) {
  const k = String(raw || '').trim().toLowerCase();
  if (!k || k === 'all' || k === '全部') return 'all';
  const d = getDriver(k);
  return d ? d.id : '';
}

export async function getAllDriversHealth() {
  const entries = await Promise.all(
    DRIVERS.map(async (d) => {
      const h = await d.health().catch((e) => ({ ok: false, detail: String(e?.message || e) }));
      return [d.id, { id: d.id, shortLabel: d.shortLabel, displayName: d.displayName, ...h }];
    })
  );
  return Object.fromEntries(entries);
}

export async function listSessionsAcrossDrivers({ harness = 'all', limit = 8, query = '', page = 1 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 8, 1), 20);
  const safePage = Math.max(Number(page) || 1, 1);

  const selectedDrivers = harness === 'all' ? DRIVERS : [getDriver(harness)].filter(Boolean);
  const targetDrivers = selectedDrivers.length ? selectedDrivers : DRIVERS;

  const [results, healthMap] = await Promise.all([
    Promise.all(
      targetDrivers.map(async (d) => {
        try {
          return await d.listSessions({ query });
        } catch (err) {
          return { ok: false, online: false, items: [], error: String(err?.message || err) };
        }
      })
    ),
    getAllDriversHealth(),
  ]);

  let items = [];
  for (const r of results) {
    if (Array.isArray(r.items)) items.push(...r.items);
  }

  items.sort((a, b) => (Date.parse(b.updateTime || 0) || 0) - (Date.parse(a.updateTime || 0) || 0));

  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const clampedPage = Math.min(safePage, totalPages);
  const start = (clampedPage - 1) * safeLimit;
  const pageItems = items.slice(start, start + safeLimit);

  const activeDriver = harness === 'all' ? null : getDriver(harness);
  const activeOnline = activeDriver ? Boolean(healthMap[activeDriver.id]?.ok) : Object.values(healthMap).some((h) => h.ok);

  return {
    harness: activeDriver ? activeDriver.id : 'all',
    harnessLabel: activeDriver ? activeDriver.displayName : '全部 Harness',
    online: activeOnline,
    healthMap,
    total,
    page: clampedPage,
    totalPages,
    limit: safeLimit,
    query: String(query || '').trim(),
    items: pageItems,
  };
}
