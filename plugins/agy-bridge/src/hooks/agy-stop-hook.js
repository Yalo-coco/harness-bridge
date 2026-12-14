import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.BOTMUX_PLUGIN_AGY_BRIDGE_PORT || 9361);
const TOKEN_PATH = path.join(os.homedir(), '.botmux', 'plugins', 'agy-bridge', 'internal.token');

async function main() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    process.stdout.write('{}\n');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  // Only forward desktop app conversations (skip botmux-terminal CLI sessions)
  const tr = String(payload.transcriptPath || '');
  if (tr.includes('botmux-terminal') || tr.includes('antigravity-cli')) {
    process.stdout.write('{}\n');
    return;
  }

  let token = '';
  try {
    token = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  if (token) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      await fetch(`http://127.0.0.1:${PORT}/internal/agy-stop`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: raw,
        signal: controller.signal,
      });
    } catch {} finally {
      clearTimeout(timer);
    }
  }

  process.stdout.write('{}\n');
}

main().catch(() => {
  process.stdout.write('{}\n');
});
