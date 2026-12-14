import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSidecarHealth, listDesktopConversations } from '../service/antigravity.js';

const PORT = Number(process.env.BOTMUX_PLUGIN_AGY_BRIDGE_PORT || 9361);

export default {
  'agy-bridge:status': {
    description: 'Check Antigravity Bridge Host Service, Sidecar health, and active bindings.',
    async run() {
      const sidecar = await getSidecarHealth();
      let serviceHealth = { ok: false, error: 'offline' };
      try {
        const resp = await fetch(`http://127.0.0.1:${PORT}/health`);
        serviceHealth = await resp.json();
      } catch (e) {
        serviceHealth = { ok: false, error: String(e?.message || e) };
      }
      return JSON.stringify({ service: serviceHealth, sidecar: sidecar.ok ? sidecar.data : sidecar }, null, 2);
    },
  },
  'agy-bridge:list': {
    description: 'List recent local Antigravity Desktop App conversations.',
    async run(ctx) {
      const n = Number(ctx.args?.[0] || 8);
      const query = (ctx.args || []).slice(1).join(' ');
      const res = await listDesktopConversations({ limit: Number.isFinite(n) ? n : 8, query });
      return JSON.stringify(res, null, 2);
    },
  },
  'agy-bridge:hooks-status': {
    description: 'Check whether Botmux prompt.submit and Antigravity Stop hooks are installed.',
    run() {
      const botmuxHooks = path.join(os.homedir(), '.botmux', 'data', 'hooks.json');
      const agyHooks = path.join(os.homedir(), '.gemini', 'config', 'hooks.json');
      const hasPromptGate = fs.existsSync(botmuxHooks) && fs.readFileSync(botmuxHooks, 'utf8').includes('prompt-gate.js');
      const hasStopHook = fs.existsSync(agyHooks) && fs.readFileSync(agyHooks, 'utf8').includes('agy-stop-hook.js');
      return JSON.stringify({ botmuxHooks, hasPromptGate, agyHooks, hasStopHook }, null, 2);
    },
  },
};
