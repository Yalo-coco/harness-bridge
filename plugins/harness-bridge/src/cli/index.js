import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAllDriversHealth, listSessionsAcrossDrivers, normalizeHarnessFilter } from '../drivers/registry.js';

const PORT = Number(process.env.BOTMUX_PLUGIN_HARNESS_BRIDGE_PORT || 9361);

export default {
  'harness-bridge:status': {
    description: 'Check Harness Bridge Host Service and all Harness drivers (Antigravity, Codex, DSH).',
    async run() {
      const drivers = await getAllDriversHealth();
      let serviceHealth = { ok: false, error: 'offline' };
      try {
        const resp = await fetch(`http://127.0.0.1:${PORT}/health`);
        serviceHealth = await resp.json();
      } catch (e) {
        serviceHealth = { ok: false, error: String(e?.message || e) };
      }
      return JSON.stringify({ service: serviceHealth, drivers }, null, 2);
    },
  },
  'harness-bridge:list': {
    description: 'List recent local sessions across Antigravity, Codex, and DeepSeek Harness.',
    async run(ctx) {
      const args = ctx.args || [];
      let harness = 'all';
      let limit = 8;
      let startIdx = 0;
      if (args[0] && normalizeHarnessFilter(args[0])) {
        harness = normalizeHarnessFilter(args[0]);
        startIdx = 1;
      }
      if (args[startIdx] && /^\d+$/.test(args[startIdx])) {
        limit = Number(args[startIdx]);
        startIdx++;
      }
      const query = args.slice(startIdx).join(' ');
      const res = await listSessionsAcrossDrivers({ harness, limit, query });
      return JSON.stringify(res, null, 2);
    },
  },
  'harness-bridge:hooks-status': {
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
