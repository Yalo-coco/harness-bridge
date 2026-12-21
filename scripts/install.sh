#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="$REPO_ROOT/plugins/harness-bridge"
SIDECAR_SRC="$REPO_ROOT/sidecars/antigravity"
SIDECAR_DEST="$HOME/.gemini/config/sidecars/botmux-agy-bridge"
DSH_SIDECAR_SRC="$REPO_ROOT/sidecars/dsh"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
DSH_PROFILE_NAME="${DSH_PROFILE_NAME:-desktop}"
AGY_CONFIG="$HOME/.gemini/config/config.json"
AGY_HOOKS="$HOME/.gemini/config/hooks.json"
BOTMUX_DATA_DIR="${SESSION_DATA_DIR:-$HOME/.botmux/data}"
BOTMUX_HOOKS="$BOTMUX_DATA_DIR/hooks.json"
PLUGIN_HOME="$HOME/.botmux/plugins/harness-bridge"

BOT_APP_ID=""
INSTALL_MODE="copy" # copy (default for end users) or link (for local dev)
SKIP_AGY_SIDECAR="false"
SKIP_DSH_SIDECAR="false"

usage() {
  cat <<'EOF'
Usage: ./scripts/install.sh [options]

Default behavior (no flags needed):
  - Installs & enables `harness-bridge` for ALL Botmux bots on this machine
  - Registers `/hb` command + card-actions + unfiltered `prompt.submit` sync gate
  - Auto-selects the default Harness per Bot based on `cliId` in ~/.botmux/bots.json
  - Uses pure Node Feishu Open API with each bot's credentials in ~/.botmux/bots.json (no lark-cli needed)
  - Installs Antigravity Desktop App Sidecar & Stop Hook if Antigravity is present
  - Installs the DeepSeek Harness Desktop sidecar if DSH Desktop + its profile are present
  - Automatically migrates/removes legacy `agy-bridge` plugin & hooks if present

Options:
  --bot <cli_xxx>      Optional: limit prompt.submit sync gate to a single Lark App ID
                       (default: enabled for ALL bots in ~/.botmux/bots.json)
  --link               Install plugin with `botmux plugin install --link` (recommended for development)
  --no-agy-sidecar     Skip Antigravity Desktop App Sidecar & Stop Hook installation
  --no-dsh-sidecar     Skip DeepSeek Harness Desktop sidecar installation
  --dsh-profile <name> DSH profile to install the sidecar into (default: desktop)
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
    --no-dsh-sidecar)
      SKIP_DSH_SIDECAR="true"
      shift
      ;;
    --dsh-profile)
      DSH_PROFILE_NAME="${2:-}"
      if [[ -z "$DSH_PROFILE_NAME" ]]; then
        echo "--dsh-profile requires a profile name" >&2
        exit 1
      fi
      shift 2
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
NODE_MAJOR="$("$NODE_BIN" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
if [[ "$NODE_MAJOR" -lt 20 ]]; then
  echo "⚠️  Node.js v20+ is recommended (detected: $("$NODE_BIN" -v 2>/dev/null || echo unknown))." >&2
fi
if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "⚠️  'sqlite3' CLI not found in PATH — Codex and Antigravity metadata queries require sqlite3." >&2
fi

DSH_DESKTOP_CLI="${DSH_DESKTOP_CLI:-}"
if [[ -z "$DSH_DESKTOP_CLI" ]]; then
  for candidate in \
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
    "$HOME/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
    "/opt/deepseek-harness/resources/runtime/cli/bin/dsh"; do
    if [[ -x "$candidate" ]]; then
      DSH_DESKTOP_CLI="$candidate"
      break
    fi
  done
fi
if [[ -z "$DSH_DESKTOP_CLI" ]] && command -v dsh >/dev/null 2>&1; then
  dsh_candidate="$(command -v dsh)"
  if grep -q "dsh-desktop-host/lib/cli.js" "$dsh_candidate" 2>/dev/null; then
    DSH_DESKTOP_CLI="$dsh_candidate"
  fi
fi

echo "==> [1/6] Build & validate Botmux plugin (harness-bridge)"
cd "$PLUGIN_DIR"
if [[ -f package-lock.json ]]; then
  npm ci --silent
else
  npm install --silent
fi
npm test

echo "==> [2/6] Migrate legacy agy-bridge (if installed) & install harness-bridge"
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

echo "==> [3/6] Install Antigravity Desktop App Sidecar & Stop Hook (if applicable)"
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

echo "==> [4/6] Install DeepSeek Harness Desktop sidecar (if applicable)"
if [[ "$SKIP_DSH_SIDECAR" == "true" ]]; then
  echo "    Skipped (--no-dsh-sidecar)"
elif [[ ! -f "$DSH_HOME_DIR/profiles/$DSH_PROFILE_NAME/package.json" ]]; then
  echo "    DSH profile '$DSH_PROFILE_NAME' not found under $DSH_HOME_DIR; skipping DSH sidecar."
  echo "    Open DeepSeek Harness Desktop once to initialize its profile, then rerun this installer."
elif [[ -z "$DSH_DESKTOP_CLI" ]]; then
  echo "    DeepSeek Harness Desktop CLI was not found; skipping DSH sidecar."
  echo "    Set DSH_DESKTOP_CLI=/path/to/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh and rerun."
else
  if [[ "$INSTALL_MODE" == "link" ]]; then
    DSH_SIDECAR_INSTALL_PATH="$DSH_SIDECAR_SRC"
  else
    DSH_SIDECAR_INSTALL_PATH="$DSH_HOME_DIR/sidecars/harness-bridge-dsh-sidecar"
    DSH_SIDECAR_TMP="${DSH_SIDECAR_INSTALL_PATH}.tmp.$$"
    rm -rf "$DSH_SIDECAR_TMP"
    mkdir -p "$DSH_SIDECAR_TMP"
    cp -R "$DSH_SIDECAR_SRC/." "$DSH_SIDECAR_TMP/"
    rm -rf "$DSH_SIDECAR_INSTALL_PATH"
    mv "$DSH_SIDECAR_TMP" "$DSH_SIDECAR_INSTALL_PATH"
  fi
  if DSH_HOME="$DSH_HOME_DIR" "$DSH_DESKTOP_CLI" plugin --profile "$DSH_PROFILE_NAME" add "$DSH_SIDECAR_INSTALL_PATH"; then
    echo "    Installed @harness-bridge/dsh-sidecar into DSH profile '$DSH_PROFILE_NAME'."
    echo "    ⚠️  Quit and reopen DeepSeek Harness Desktop once to load the sidecar."
  elif grep -q "@harness-bridge/dsh-sidecar" "$DSH_HOME_DIR/profiles/$DSH_PROFILE_NAME/package.json" 2>/dev/null; then
    echo "    Updated @harness-bridge/dsh-sidecar files in place for DSH profile '$DSH_PROFILE_NAME'."
    echo "    ⚠️  Quit and reopen DeepSeek Harness Desktop once to reload the updated sidecar."
  else
    echo "    ⚠️ DSH sidecar installation failed; continuing with SDK-only DSH support." >&2
  fi
fi

echo "==> [5/6] Configure Botmux prompt.submit Sync Gate"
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

echo "==> [6/6] Health check"
sleep 2
SERVICE_HEALTH="$(curl -sS --max-time 3 http://127.0.0.1:9361/health || echo '{"ok":false}')"
SIDECAR_HEALTH="$(curl -sS --max-time 3 http://127.0.0.1:19471/health || echo '{"ok":false}')"

echo "Plugin Host Service: $SERVICE_HEALTH"
if [[ "$SKIP_AGY_SIDECAR" != "true" && ( -d "$HOME/.gemini" || -d "/Applications/Antigravity.app" ) ]]; then
  echo "Antigravity Sidecar: $SIDECAR_HEALTH"
fi
if [[ "$SKIP_DSH_SIDECAR" != "true" ]]; then
  DSH_SIDECAR_STATE="$DSH_HOME_DIR/harness-bridge-sidecar.json"
  if [[ -f "$DSH_SIDECAR_STATE" ]]; then
    DSH_SIDECAR_HEALTH="$(python3 - "$DSH_SIDECAR_STATE" <<'PY'
import json, os, sys, urllib.request
try:
    state = json.load(open(sys.argv[1]))
    pid = state.get("pid")
    if isinstance(pid, int) and pid > 0:
        try:
            os.kill(pid, 0)
        except OSError:
            print("stale state file (DSH Desktop is not running with the sidecar)")
            raise SystemExit(0)
    request = urllib.request.Request(
        f"http://127.0.0.1:{state['port']}/health",
        headers={"x-harness-bridge-token": state["token"]},
    )
    data = json.load(urllib.request.urlopen(request, timeout=3))
    print(f"ok (connected live sessions: {len(data.get('liveSessions', []))})")
except Exception as exc:
    print(f"configured but not reachable yet: {exc}")
PY
)"
    echo "DSH Desktop Sidecar: $DSH_SIDECAR_HEALTH"
  elif [[ -f "$DSH_HOME_DIR/profiles/$DSH_PROFILE_NAME/package.json" ]] && grep -q "@harness-bridge/dsh-sidecar" "$DSH_HOME_DIR/profiles/$DSH_PROFILE_NAME/package.json"; then
    echo "DSH Desktop Sidecar: installed, waiting for DeepSeek Harness Desktop restart"
  fi
fi
echo "prompt.submit scope: ${BOT_APP_ID:-<all bots in ~/.botmux/bots.json>}"
echo ""
echo "✅ Done! Send '/hb list 5' to ANY Botmux bot in Feishu."
echo "   Each bot automatically defaults to its own Harness based on cliId in ~/.botmux/bots.json,"
echo "   and you can switch between 全部 / AGY / Codex / DSH directly on the card."
if [[ "$SKIP_DSH_SIDECAR" != "true" ]]; then
  echo "   DSH Desktop sidecar: if it was just installed, quit and reopen DeepSeek Harness Desktop once."
fi
