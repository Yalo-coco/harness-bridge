import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function resolvePluginConfigPath() {
  const home = process.env.BOTMUX_PLUGIN_HOME || path.join(os.homedir(), '.botmux', 'plugins', 'agy-bridge');
  return path.join(home, 'config.json');
}

export function resolveLarkProfile(explicitProfile = '') {
  if (explicitProfile && String(explicitProfile).trim()) {
    return String(explicitProfile).trim();
  }
  if (process.env.AGY_BRIDGE_LARK_PROFILE && process.env.AGY_BRIDGE_LARK_PROFILE.trim()) {
    return process.env.AGY_BRIDGE_LARK_PROFILE.trim();
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(resolvePluginConfigPath(), 'utf8'));
    if (typeof cfg?.larkProfile === 'string' && cfg.larkProfile.trim()) {
      return cfg.larkProfile.trim();
    }
  } catch {}
  return '';
}

function resolveLarkCli() {
  const candidates = [
    process.env.AGY_BRIDGE_LARK_CLI || '',
    '/opt/homebrew/bin/lark-cli',
    '/usr/local/bin/lark-cli',
    path.join(os.homedir(), '.local', 'bin', 'lark-cli'),
    'lark-cli',
  ].filter(Boolean);
  for (const p of candidates) {
    if (p === 'lark-cli' || fs.existsSync(p)) return p;
  }
  return 'lark-cli';
}

function buildProfileArgs(profile) {
  const resolved = resolveLarkProfile(profile);
  return resolved ? ['--profile', resolved] : [];
}

export function sendFeishuCard({ chatId, anchor, card, idempotencyKey = '', profile = '' }) {
  return new Promise((resolve) => {
    const bin = resolveLarkCli();
    const cardJson = JSON.stringify(card);
    const args = [...buildProfileArgs(profile), 'im'];

    const useReply = Boolean(anchor);
    if (useReply) {
      args.push('+messages-reply', '--message-id', anchor, '--reply-in-thread');
    } else {
      args.push('+messages-send', '--chat-id', chatId);
    }

    args.push('--msg-type', 'interactive', '--content', cardJson, '--as', 'bot', '--json');
    if (idempotencyKey) {
      args.push('--idempotency-key', String(idempotencyKey).slice(0, 50));
    }

    execFile(bin, args, { timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, messageId: '', error: err.message, stdout: String(stdout || ''), stderr: String(stderr || '') });
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(stdout);
      } catch {}
      const messageId =
        parsed?.data?.message_id ||
        parsed?.data?.data?.message_id ||
        parsed?.message_id ||
        '';
      resolve({
        ok: parsed?.ok !== false,
        messageId: String(messageId || ''),
        data: parsed,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

export function patchFeishuCard({ messageId, card, profile = '' }) {
  return new Promise((resolve) => {
    const mid = String(messageId || '').trim();
    if (!mid) {
      resolve({ ok: false, error: 'missing_message_id' });
      return;
    }
    const bin = resolveLarkCli();
    const body = JSON.stringify({ content: JSON.stringify(card) });
    const args = [
      ...buildProfileArgs(profile),
      'api',
      'PATCH',
      `/open-apis/im/v1/messages/${encodeURIComponent(mid)}`,
      '--data',
      '-',
      '--as',
      'bot',
      '--json',
    ];
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });

    const outChunks = [];
    const errChunks = [];
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve({ ok: false, error: 'patch_timeout' });
    }, 15000);

    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      let parsed = null;
      try {
        parsed = JSON.parse(stdout);
      } catch {}
      resolve({
        ok: code === 0 && parsed?.ok !== false,
        data: parsed,
        stdout,
        stderr,
        error: code === 0 ? (parsed?.ok === false ? JSON.stringify(parsed?.error || parsed) : null) : stderr || `exit_${code}`,
      });
    });

    child.stdin.end(body);
  });
}

export function fetchMessageThreadMeta(messageId, profile = '') {
  return new Promise((resolve) => {
    const mid = String(messageId || '').trim();
    if (!mid) {
      resolve({ ok: false, rootId: '', parentId: '' });
      return;
    }
    const bin = resolveLarkCli();
    const args = [
      ...buildProfileArgs(profile),
      'api',
      'GET',
      `/open-apis/im/v1/messages/${encodeURIComponent(mid)}`,
      '--as',
      'bot',
    ];
    execFile(bin, args, { timeout: 1800, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) {
        resolve({ ok: false, rootId: '', parentId: '' });
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        const item = parsed?.data?.items?.[0] || parsed?.items?.[0] || {};
        resolve({
          ok: true,
          rootId: String(item.root_id || ''),
          parentId: String(item.parent_id || ''),
          threadId: String(item.thread_id || ''),
        });
      } catch {
        resolve({ ok: false, rootId: '', parentId: '' });
      }
    });
  });
}
