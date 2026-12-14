import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";

const PORT = Number(process.env.AGY_BRIDGE_SIDECAR_PORT || 19471);
const HOST = "127.0.0.1";
const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  path.join(process.env.HOME || "", ".gemini/antigravity/sidecar_data/botmux-agy-bridge/data");
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

const TOKEN_PATH = path.join(DATA_DIR, "bridge.token");
function loadOrCreateToken() {
  try {
    const existing = fs.readFileSync(TOKEN_PATH, "utf8").trim();
    if (existing.length >= 32) return existing;
  } catch {}
  const tok = crypto.randomBytes(32).toString("base64url");
  fs.writeFileSync(TOKEN_PATH, tok + "\n", { mode: 0o600 });
  return tok;
}
const AUTH_TOKEN = loadOrCreateToken();

function safeCompare(a, b) {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > 4 * 1024 * 1024) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function runAgentApi(args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    execFile("agentapi", args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: process.env }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
        error: err ? err.message : null,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
      });
    });
  });
}

async function callConversationService(method, payload = {}) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) {
    return { ok: false, status: 503, error: "missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN" };
  }
  const url = `http://${addr}/product.v1.ConversationService/${method}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": csrf,
    },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { ok: resp.ok, status: resp.status, data };
}

const server = http.createServer(async (req, res) => {
  const send = (status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(body);
  };

  if (req.method === "GET" && req.url === "/health") {
    return send(200, {
      ok: true,
      pid: process.pid,
      port: PORT,
      appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR || "",
      lsVersion: process.env.ANTIGRAVITY_LS_VERSION || "",
      hasLsAddress: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
      hasCsrfToken: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
    });
  }

  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!safeCompare(token, AUTH_TOKEN)) {
    return send(401, { ok: false, error: "unauthorized" });
  }

  if (req.method === "POST" && req.url === "/list-conversations") {
    try {
      const body = await readJson(req);
      const r = await callConversationService("ListConversations", {
        pageSize: Math.min(Math.max(Number(body.pageSize || 30), 1), 100),
        includeArchived: Boolean(body.includeArchived),
        ...(body.pageToken ? { pageToken: String(body.pageToken) } : {}),
      });
      return send(r.ok ? 200 : r.status || 500, r);
    } catch (e) {
      return send(400, { ok: false, error: String(e.message || e) });
    }
  }

  if (req.method === "POST" && req.url === "/get-conversation") {
    try {
      const body = await readJson(req);
      const conversationId = String(body.conversationId || "").trim();
      if (!conversationId) return send(400, { ok: false, error: "missing conversationId" });
      const r = await callConversationService("GetConversation", { conversationId });
      return send(r.ok ? 200 : r.status || 500, r);
    } catch (e) {
      return send(400, { ok: false, error: String(e.message || e) });
    }
  }

  if (req.method === "POST" && req.url === "/create-conversation") {
    try {
      const body = await readJson(req);
      const r = await callConversationService("CreateConversation", body);
      return send(r.ok ? 200 : r.status || 500, r);
    } catch (e) {
      return send(400, { ok: false, error: String(e.message || e) });
    }
  }

  if (req.method === "POST" && req.url === "/delete-conversation") {
    try {
      const body = await readJson(req);
      const conversationId = String(body.conversationId || "").trim();
      if (!conversationId) return send(400, { ok: false, error: "missing conversationId" });
      const r = await callConversationService("DeleteConversation", { conversationId });
      return send(r.ok ? 200 : r.status || 500, r);
    } catch (e) {
      return send(400, { ok: false, error: String(e.message || e) });
    }
  }

  if (req.method === "POST" && req.url === "/send-message") {
    try {
      const body = await readJson(req);
      const conversationId = String(body.conversationId || "").trim();
      const content = String(body.content || "");
      const title = body.title ? String(body.title) : "";
      if (!conversationId || !content.trim()) {
        return send(400, { ok: false, error: "missing conversationId or content" });
      }
      const args = ["send-message"];
      if (title) args.push(`--title=${title}`);
      args.push(conversationId, content);
      const r = await runAgentApi(args, 30000);
      return send(r.ok ? 200 : 500, r);
    } catch (e) {
      return send(400, { ok: false, error: String(e.message || e) });
    }
  }

  if (req.method === "POST" && req.url === "/get-metadata") {
    try {
      const body = await readJson(req);
      const conversationId = String(body.conversationId || "").trim();
      if (!conversationId) return send(400, { ok: false, error: "missing conversationId" });
      const r = await runAgentApi(["get-conversation-metadata", conversationId], 15000);
      return send(r.ok ? 200 : 500, r);
    } catch (e) {
      return send(400, { ok: false, error: String(e.message || e) });
    }
  }

  return send(404, { ok: false, error: "not_found" });
});

server.listen(PORT, HOST, () => {
  console.log(`[botmux-agy-bridge-sidecar] listening on http://${HOST}:${PORT}`);
});
