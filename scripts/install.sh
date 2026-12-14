#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="$REPO_ROOT/plugins/agy-bridge"
SIDECAR_SRC="$REPO_ROOT/sidecar/botmux-agy-bridge"
SIDECAR_DEST="$HOME/.gemini/config/sidecars/botmux-agy-bridge"
AGY_CONFIG="$HOME/.gemini/config/config.json"
AGY_HOOKS="$HOME/.gemini/config/hooks.json"
BOTMUX_DATA_DIR="${SESSION_DATA_DIR:-$HOME/.botmux/data}"
BOTMUX_HOOKS="$BOTMUX_DATA_DIR/hooks.json"
PLUGIN_HOME="$HOME/.botmux/plugins/agy-bridge"
PLUGIN_CONFIG="$PLUGIN_HOME/config.json"

BOT_APP_ID=""
LARK_PROFILE=""
INSTALL_MODE="copy" # copy (default for end users) or link (for local dev)

usage() {
  cat <<'EOF'
Usage: ./scripts/install.sh [options]

Options:
  --bot <cli_xxx>            Limit Botmux prompt.submit hook to a specific Lark App ID
                             (if omitted, auto-detects when only 1 bot exists in ~/.botmux/bots.json)
  --lark-profile <profile>   lark-cli profile name used to send/patch Feishu cards
                             (if omitted, uses lark-cli default profile)
  --link                     Install plugin with `botmux plugin install --link` (recommended for development)
  -h, --help                 Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bot)
      BOT_APP_ID="${2:-}"
      shift 2
      ;;
    --lark-profile)
      LARK_PROFILE="${2:-}"
      shift 2
      ;;
    --link)
      INSTALL_MODE="link"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

need_bin() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "❌ Missing required command: $1" >&2
    exit 1
  fi
}

need_bin botmux
need_bin node
need_bin npm
need_bin python3
need_bin lark-cli

NODE_BIN="$(command -v node)"
LARK_BIN="$(command -v lark-cli)"

echo "==> [1/5] Build & validate Botmux plugin (agy-bridge)"
cd "$PLUGIN_DIR"
if [[ -f package-lock.json ]]; then
  npm ci --silent
else
  npm install --silent
fi
npm test

echo "==> [2/5] Install & start Botmux plugin"
# Stop running service first if upgrading
botmux plugin service stop agy-bridge >/dev/null 2>&1 || true

if [[ "$INSTALL_MODE" == "link" ]]; then
  botmux plugin install "$PLUGIN_DIR" --link
else
  botmux plugin install "$PLUGIN_DIR"
fi

# Enable at machine default so running botmux daemons pick up card-actions immediately without restart
botmux plugin enable agy-bridge

mkdir -p "$PLUGIN_HOME"
python3 - "$PLUGIN_CONFIG" "$LARK_PROFILE" <<'PY'
import json, os, sys
cfg_path, profile = sys.argv[1], sys.argv[2].strip()
data = {}
if os.path.exists(cfg_path):
    try:
        data = json.load(open(cfg_path))
        if not isinstance(data, dict):
            data = {}
    except Exception:
        data = {}
if profile:
    data["larkProfile"] = profile
open(cfg_path, "w").write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
os.chmod(cfg_path, 0o600)
PY

botmux plugin service start agy-bridge

echo "==> [3/5] Install & enable Antigravity Desktop App Sidecar"
mkdir -p "$SIDECAR_DEST"
cp "$SIDECAR_SRC/sidecar.json" "$SIDECAR_DEST/sidecar.json"
cp "$SIDECAR_SRC/server.mjs" "$SIDECAR_DEST/server.mjs"

mkdir -p "$(dirname "$AGY_CONFIG")"
if [[ -f "$AGY_CONFIG" ]]; then
  cp -n "$AGY_CONFIG" "${AGY_CONFIG}.bak-pre-agy-bridge" || true
fi
python3 - "$AGY_CONFIG" <<'PY'
import json, os, sys
p = sys.argv[1]
data = json.load(open(p)) if os.path.exists(p) else {}
data.setdefault("sidecars", {})
data["sidecars"]["botmux-agy-bridge"] = {"enabled": True}
open(p, "w").write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
PY

echo "==> [4/5] Configure Antigravity Stop Hook & Botmux prompt.submit Sync Gate"
HOOK_BASE="$PLUGIN_HOME/dist/hooks"
if [[ "$INSTALL_MODE" == "link" ]]; then
  HOOK_BASE="$PLUGIN_DIR/dist/hooks"
fi

if [[ -f "$AGY_HOOKS" ]]; then
  cp -n "$AGY_HOOKS" "${AGY_HOOKS}.bak-pre-agy-bridge" || true
fi
python3 - "$AGY_HOOKS" "$NODE_BIN" "$HOOK_BASE/agy-stop-hook.js" <<'PY'
import json, os, sys
p, node_bin, script = sys.argv[1], sys.argv[2], sys.argv[3]
data = json.load(open(p)) if os.path.exists(p) else {}
data["agy-bridge"] = {
    "Stop": [
        {
            "type": "command",
            "command": f"{node_bin} {script}",
            "timeout": 10,
        }
    ]
}
open(p, "w").write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
PY

# Auto-detect single bot appId if --bot not specified
if [[ -z "$BOT_APP_ID" && -f "$HOME/.botmux/bots.json" ]]; then
  BOT_APP_ID="$(python3 - "$HOME/.botmux/bots.json" <<'PY'
import json, sys
raw = json.load(open(sys.argv[1]))
bots = raw if isinstance(raw, list) else raw.get("bots", [])
ids = [b.get("larkAppId") or b.get("appId") for b in bots if isinstance(b, dict) and (b.get("larkAppId") or b.get("appId"))]
print(ids[0] if len(ids) == 1 else "")
PY
)"
fi

mkdir -p "$BOTMUX_DATA_DIR"
if [[ -f "$BOTMUX_HOOKS" ]]; then
  cp -n "$BOTMUX_HOOKS" "${BOTMUX_HOOKS}.bak-pre-agy-bridge" || true
fi
python3 - "$BOTMUX_HOOKS" "$NODE_BIN" "$HOOK_BASE/prompt-gate.js" "$BOT_APP_ID" <<'PY'
import json, os, sys
p, node_bin, script, app_id = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4].strip()
hooks = []
if os.path.exists(p):
    try:
        loaded = json.load(open(p))
        if isinstance(loaded, list):
            hooks = [h for h in loaded if "prompt-gate.js" not in str(h.get("command", ""))]
    except Exception:
        hooks = []
entry = {
    "event": "prompt.submit",
    "mode": "sync",
    "command": f"{node_bin} {script}",
    "timeoutMs": 3000,
    "onError": "allow",
}
if app_id:
    entry["filter"] = {"larkAppId": app_id}
hooks.append(entry)
open(p, "w").write(json.dumps(hooks, indent=2, ensure_ascii=False) + "\n")
PY

echo "==> [5/5] Health check"
sleep 2
SERVICE_HEALTH="$(curl -sS --max-time 3 http://127.0.0.1:9361/health || echo '{"ok":false}')"
SIDECAR_HEALTH="$(curl -sS --max-time 3 http://127.0.0.1:19471/health || echo '{"ok":false}')"

echo "Plugin Host Service: $SERVICE_HEALTH"
echo "Antigravity Sidecar: $SIDECAR_HEALTH"
echo "lark-cli binary:     $LARK_BIN (profile: ${LARK_PROFILE:-<default>})"
echo "prompt.submit scope: ${BOT_APP_ID:-<all bots>}"
echo ""
echo "✅ Done! Now send '/agy list 5' to your Botmux bot in Feishu."
echo "   (If Antigravity Sidecar shows ok:false, ensure Antigravity Desktop App is running; restart it once if needed.)"
