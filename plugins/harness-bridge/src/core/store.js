import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolvePluginHome() {
  const home = process.env.BOTMUX_PLUGIN_HOME || path.join(os.homedir(), '.botmux', 'plugins', 'harness-bridge');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}

export function loadOrCreateInternalToken() {
  const tokenPath = path.join(resolvePluginHome(), 'internal.token');
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {}
  const token = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(tokenPath, token + '\n', { mode: 0o600 });
  return token;
}

export function safeCompare(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function makeSessionRef(driverId, sessionId) {
  return `${String(driverId || '').trim()}:${String(sessionId || '').trim()}`;
}

export function parseSessionRef(ref) {
  const idx = String(ref || '').indexOf(':');
  if (idx === -1) return { driverId: '', sessionId: String(ref || '') };
  return { driverId: ref.slice(0, idx), sessionId: ref.slice(idx + 1) };
}

export function computeBindingKey({ larkAppId, chatId, anchor }) {
  const app = String(larkAppId || 'default').trim();
  const cid = String(chatId || '').trim();
  const anc = String(anchor || '').trim();
  if (!cid) return '';
  if (anc && anc !== cid) {
    return `thread:${app}:${cid}:${anc}`;
  }
  return `chat:${app}:${cid}`;
}

export class BridgeStore {
  constructor() {
    this.home = resolvePluginHome();
    this.statePath = path.join(this.home, 'state.json');
    this.state = this._load();
  }

  _defaultState() {
    return {
      schemaVersion: 2,
      nextNum: 1,
      numByRef: {},
      refByNum: {},
      bindings: {},
      deliveredWatermarks: {},
    };
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      return {
        ...this._defaultState(),
        ...(raw && typeof raw === 'object' ? raw : {}),
      };
    } catch {
      return this._defaultState();
    }
  }

  save() {
    const tmp = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.statePath);
  }

  ensureNum(driverId, sessionId) {
    const ref = makeSessionRef(driverId, sessionId);
    if (!driverId || !sessionId) return 0;
    if (this.state.numByRef[ref]) return this.state.numByRef[ref];
    const num = this.state.nextNum++;
    this.state.numByRef[ref] = num;
    this.state.refByNum[String(num)] = ref;
    this.save();
    return num;
  }

  resolveRefByQuery(query, preferredDriver = '') {
    const raw = String(query || '').trim().replace(/^#/, '');
    if (!raw) return null;
    if (/^\d+$/.test(raw)) {
      const ref = this.state.refByNum[raw];
      return ref ? parseSessionRef(ref) : null;
    }
    if (raw.includes(':')) {
      const parsed = parseSessionRef(raw);
      if (parsed.driverId && parsed.sessionId) return parsed;
    }
    const lower = raw.toLowerCase();
    const matches = [];
    for (const ref of Object.keys(this.state.numByRef)) {
      const parsed = parseSessionRef(ref);
      if (parsed.sessionId.toLowerCase() === lower || parsed.sessionId.toLowerCase().startsWith(lower)) {
        matches.push(parsed);
      }
    }
    if (!matches.length) return null;
    if (preferredDriver) {
      const pref = matches.find((m) => m.driverId === preferredDriver);
      if (pref) return pref;
    }
    return matches[0];
  }

  getBinding(key) {
    if (!key) return null;
    return this.state.bindings[key] || null;
  }

  findBindingForPrompt({ larkAppId, chatId, rootId, anchor, parentId, senderOpenId }) {
    const app = String(larkAppId || 'default').trim();
    const cid = String(chatId || '').trim();
    if (!cid) return null;

    const candidates = [];
    for (const maybeAnchor of [rootId, anchor, parentId]) {
      const a = String(maybeAnchor || '').trim();
      if (a) candidates.push(`thread:${app}:${cid}:${a}`);
    }
    if (!rootId && !anchor) {
      candidates.push(`chat:${app}:${cid}`);
    }
    for (const key of candidates) {
      const b = this.state.bindings[key];
      if (!b) continue;
      if (senderOpenId && b.ownerOpenId && b.ownerOpenId !== senderOpenId) continue;
      return b;
    }
    return null;
  }

  findBindingsBySession(driverId, sessionId) {
    return Object.values(this.state.bindings).filter(
      (b) => b.driverId === driverId && b.sessionId === sessionId
    );
  }

  setBinding(binding) {
    this.state.bindings[binding.bindingKey] = binding;
    this.save();
    return binding;
  }

  deleteBinding(bindingKey) {
    const existed = Boolean(this.state.bindings[bindingKey]);
    delete this.state.bindings[bindingKey];
    if (existed) this.save();
    return existed;
  }

  listBindings() {
    return Object.values(this.state.bindings);
  }

  getWatermark(driverId, sessionId) {
    const ref = makeSessionRef(driverId, sessionId);
    const v = this.state.deliveredWatermarks[ref];
    return typeof v === 'number' ? v : -1;
  }

  setWatermark(driverId, sessionId, value) {
    const ref = makeSessionRef(driverId, sessionId);
    const prev = this.getWatermark(driverId, sessionId);
    if (typeof value === 'number' && value > prev) {
      this.state.deliveredWatermarks[ref] = value;
      this.save();
    }
  }
}
