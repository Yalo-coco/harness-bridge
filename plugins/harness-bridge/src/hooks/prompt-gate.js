import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.BOTMUX_PLUGIN_HARNESS_BRIDGE_PORT || 9361);
const TOKEN_PATH = path.join(os.homedir(), '.botmux', 'plugins', 'harness-bridge', 'internal.token');

function allow() {
  process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
}

async function main() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return allow();

  let token = '';
  try {
    token = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
  } catch {
    return allow();
  }
  if (!token) return allow();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const resp = await fetch(`http://127.0.0.1:${PORT}/internal/prompt-gate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: raw,
      signal: controller.signal,
    });
    if (!resp.ok) return allow();
    const json = await resp.json();
    if (json && (json.decision === 'deny' || json.decision === 'allow')) {
      process.stdout.write(JSON.stringify(json) + '\n');
      return;
    }
    allow();
  } catch {
    allow();
  } finally {
    clearTimeout(timer);
  }
}

main().catch(() => allow());
