import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolvePluginHome() {
  const home = process.env.BOTMUX_PLUGIN_HOME || path.join(os.homedir(), '.botmux', 'plugins', 'agy-bridge');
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

export function computeBindingKey({ chatId, anchor }) {
  const cid = String(chatId || '').trim();
  const anc = String(anchor || '').trim();
  if (!cid) return '';
  if (anc && anc !== cid) {
    return `thread:${cid}:${anc}`;
  }
  return `chat:${cid}`;
}

export class BridgeStore {
  constructor() {
    this.home = resolvePluginHome();
    this.statePath = path.join(this.home, 'state.json');
    this.state = this._load();
  }

  _defaultState() {
    return {
      schemaVersion: 1,
      nextNum: 1,
      numByCid: {},
      cidByNum: {},
      bindings: {},
      deliveredSteps: {},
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

  ensureNum(cid) {
    const id = String(cid || '').trim();
    if (!id) return 0;
    if (this.state.numByCid[id]) return this.state.numByCid[id];
    const num = this.state.nextNum++;
    this.state.numByCid[id] = num;
    this.state.cidByNum[String(num)] = id;
    this.save();
    return num;
  }

  resolveCidByRef(ref) {
    const raw = String(ref || '').trim().replace(/^#/, '');
    if (!raw) return null;
    if (/^\d+$/.test(raw)) {
      return this.state.cidByNum[raw] || null;
    }
    const lower = raw.toLowerCase();
    for (const cid of Object.keys(this.state.numByCid)) {
      if (cid.toLowerCase() === lower || cid.toLowerCase().startsWith(lower)) {
        return cid;
      }
    }
    return null;
  }

  getBinding(key) {
    if (!key) return null;
    return this.state.bindings[key] || null;
  }

  findBindingForPrompt({ larkAppId, chatId, chatType, rootId, anchor, parentId, senderOpenId }) {
    const cid = String(chatId || '').trim();
    if (!cid) return null;
    const candidates = [];
    for (const maybeAnchor of [rootId, anchor, parentId]) {
      const a = String(maybeAnchor || '').trim();
      if (a) candidates.push(`thread:${cid}:${a}`);
    }
    if (!rootId && !anchor) {
      candidates.push(`chat:${cid}`);
    } else if (chatType === 'p2p') {
      candidates.push(`chat:${cid}`);
    }
    for (const key of candidates) {
      const b = this.state.bindings[key];
      if (!b) continue;
      if (larkAppId && b.larkAppId && b.larkAppId !== larkAppId) continue;
      if (senderOpenId && b.ownerOpenId && b.ownerOpenId !== senderOpenId) continue;
      return b;
    }
    return null;
  }

  findBindingsByConversationId(conversationId) {
    return Object.values(this.state.bindings).filter((b) => b.conversationId === conversationId);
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

  getDeliveredStep(conversationId) {
    const v = this.state.deliveredSteps[conversationId];
    return typeof v === 'number' ? v : -1;
  }

  setDeliveredStep(conversationId, stepIndex) {
    const prev = this.getDeliveredStep(conversationId);
    if (typeof stepIndex === 'number' && stepIndex > prev) {
      this.state.deliveredSteps[conversationId] = stepIndex;
      this.save();
    }
  }
}
