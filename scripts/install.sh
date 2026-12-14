#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="$REPO_ROOT/plugins/harness-bridge"
SIDECAR_SRC="$REPO_ROOT/sidecars/antigravity"
SIDECAR_DEST="$HOME/.gemini/config/sidecars/botmux-agy-bridge"
AGY_CONFIG="$HOME/.gemini/config/config.json"
AGY_HOOKS="$HOME/.gemini/config/hooks.json"
BOTMUX_DATA_DIR="${SESSION_DATA_DIR:-$HOME/.botmux/data}"
BOTMUX_HOOKS="$BOTMUX_DATA_DIR/hooks.json"
PLUGIN_HOME="$HOME/.botmux/plugins/harness-bridge"

BOT_APP_ID=""
INSTALL_MODE="copy" # copy (default for end users) or link (for local dev)
SKIP_AGY_SIDECAR="false"

usage() {
  cat <<'EOF'
Usage: ./scripts/install.sh [options]

Default behavior (no flags needed):
  - Installs & enables `harness-bridge` for ALL Botmux bots on this machine
  - Registers `/hb` command + card-actions + unfiltered `prompt.submit` sync gate
  - Auto-selects the default Harness per Bot based on `cliId` in ~/.botmux/bots.json
  - Uses pure Node Feishu Open API with each bot's credentials in ~/.botmux/bots.json (no lark-cli needed)
  - Installs Antigravity Desktop App Sidecar & Stop Hook if Antigravity is present
  - Automatically migrates/removes legacy `agy-bridge` plugin & hooks if present

Options:
  --bot <cli_xxx>      Optional: limit prompt.submit sync gate to a single Lark App ID
                       (default: enabled for ALL bots in ~/.botmux/bots.json)
  --link               Install plugin with `botmux plugin install --link` (recommended for development)
  --no-agy-sidecar     Skip Antigravity Desktop App Sidecar & Stop Hook installation
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bot)
      BOT_APP_ID="${2:-}"
      shift 2
      ;;
    --link)
      INSTALL_MODE="link"
      shift
      ;;
    --no-agy-sidecar)
      SKIP_AGY_SIDECAR="true"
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

NODE_BIN="$(command -v node)"

echo "==> [1/5] Build & validate Botmux plugin (harness-bridge)"
cd "$PLUGIN_DIR"
if [[ -f package-lock.json ]]; then
  npm ci --silent
else
  npm install --silent
fi
npm test

echo "==> [2/5] Migrate legacy agy-bridge (if installed) & install harness-bridge"
# Cleanly remove legacy agy-bridge to prevent port 9361 conflict or duplicate hooks
if botmux plugin list 2>/dev/null | grep -q "agy-bridge"; then
  echo "    Detected legacy agy-bridge plugin — stopping & uninstalling..."
  botmux plugin service stop agy-bridge >/dev/null 2>&1 || true
  botmux plugin disable agy-bridge >/dev/null 2>&1 || true
  botmux plugin uninstall agy-bridge --force >/dev/null 2>&1 || true
fi

# Stop running harness-bridge service if upgrading
botmux plugin service stop harness-bridge >/dev/null 2>&1 || true

if [[ "$INSTALL_MODE" == "link" ]]; then
  botmux plugin install "$PLUGIN_DIR" --link
else
  botmux plugin install "$PLUGIN_DIR"
fi

# Enable at machine default so ALL bots & running daemons pick up /hb and card-actions immediately without restart
botmux plugin enable harness-bridge
botmux plugin service start harness-bridge

HOOK_BASE="$PLUGIN_HOME/dist/hooks"
if [[ "$INSTALL_MODE" == "link" ]]; then
  HOOK_BASE="$PLUGIN_DIR/dist/hooks"
fi

echo "==> [3/5] Install Antigravity Desktop App Sidecar & Stop Hook (if applicable)"
if [[ "$SKIP_AGY_SIDECAR" == "true" ]]; then
  echo "    Skipped (--no-agy-sidecar)"
elif [[ -d "$HOME/.gemini" || -d "/Applications/Antigravity.app" ]]; then
  mkdir -p "$SIDECAR_DEST"
  cp "$SIDECAR_SRC/sidecar.json" "$SIDECAR_DEST/sidecar.json"
  cp "$SIDECAR_SRC/server.mjs" "$SIDECAR_DEST/server.mjs"

  mkdir -p "$(dirname "$AGY_CONFIG")"
  if [[ -f "$AGY_CONFIG" ]]; then
    cp -n "$AGY_CONFIG" "${AGY_CONFIG}.bak-pre-harness-bridge" || true
  fi
  python3 - "$AGY_CONFIG" <<'PY'
import json, os, sys
p = sys.argv[1]
data = json.load(open(p)) if os.path.exists(p) else {}
data.setdefault("sidecars", {})
data["sidecars"]["botmux-agy-bridge"] = {"enabled": True}
open(p, "w").write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
PY

  if [[ -f "$AGY_HOOKS" ]]; then
    cp -n "$AGY_HOOKS" "${AGY_HOOKS}.bak-pre-harness-bridge" || true
  fi
  python3 - "$AGY_HOOKS" "$NODE_BIN" "$HOOK_BASE/agy-stop-hook.js" <<'PY'
import json, os, sys
p, node_bin, script = sys.argv[1], sys.argv[2], sys.argv[3]
data = json.load(open(p)) if os.path.exists(p) else {}
# Remove legacy agy-bridge hook key if present
data.pop("agy-bridge", None)
data["harness-bridge"] = {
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
  echo "    Antigravity Sidecar & Stop Hook configured."
else
  echo "    Antigravity not detected (~/.gemini missing); skipping Sidecar."
fi

echo "==> [4/5] Configure Botmux prompt.submit Sync Gate"
mkdir -p "$BOTMUX_DATA_DIR"
if [[ -f "$BOTMUX_HOOKS" ]]; then
  cp -n "$BOTMUX_HOOKS" "${BOTMUX_HOOKS}.bak-pre-harness-bridge" || true
fi
python3 - "$BOTMUX_HOOKS" "$NODE_BIN" "$HOOK_BASE/prompt-gate.js" "$BOT_APP_ID" <<'PY'
import json, os, sys
p, node_bin, script, app_id = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4].strip()
hooks = []
if os.path.exists(p):
    try:
        loaded = json.load(open(p))
        if isinstance(loaded, list):
            # Strip both legacy agy-bridge and previous harness-bridge prompt-gate entries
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
if [[ "$SKIP_AGY_SIDECAR" != "true" && ( -d "$HOME/.gemini" || -d "/Applications/Antigravity.app" ) ]]; then
  echo "Antigravity Sidecar: $SIDECAR_HEALTH"
fi
echo "prompt.submit scope: ${BOT_APP_ID:-<all bots in ~/.botmux/bots.json>}"
echo ""
echo "✅ Done! Send '/hb list 5' to ANY Botmux bot in Feishu."
echo "   Each bot automatically defaults to its own Harness based on cliId in ~/.botmux/bots.json,"
echo "   and you can switch between 全部 / AGY / Codex / DSH directly on the card."
