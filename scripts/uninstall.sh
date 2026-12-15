#!/usr/bin/env bash
set -euo pipefail

AGY_CONFIG="$HOME/.gemini/config/config.json"
AGY_HOOKS="$HOME/.gemini/config/hooks.json"
SIDECAR_DEST="$HOME/.gemini/config/sidecars/botmux-agy-bridge"
BOTMUX_DATA_DIR="${SESSION_DATA_DIR:-$HOME/.botmux/data}"
BOTMUX_HOOKS="$BOTMUX_DATA_DIR/hooks.json"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
DSH_PROFILE_NAME="${DSH_PROFILE_NAME:-desktop}"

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

echo "==> [1/4] Remove harness-bridge hooks"
if [[ -f "$BOTMUX_HOOKS" ]]; then
  python3 - "$BOTMUX_HOOKS" <<'PY'
import json, sys
p = sys.argv[1]
hooks = json.load(open(p))
if isinstance(hooks, list):
    hooks = [h for h in hooks if "prompt-gate.js" not in str(h.get("command", ""))]
    open(p, "w").write(json.dumps(hooks, indent=2, ensure_ascii=False) + "\n")
PY
fi

if [[ -f "$AGY_HOOKS" ]]; then
  python3 - "$AGY_HOOKS" <<'PY'
import json, sys
p = sys.argv[1]
data = json.load(open(p))
if isinstance(data, dict):
    changed = False
    for k in ("harness-bridge", "agy-bridge"):
        if k in data:
            del data[k]
            changed = True
    if changed:
        open(p, "w").write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
PY
fi

echo "==> [2/4] Disable & remove Antigravity Sidecar"
if [[ -f "$AGY_CONFIG" ]]; then
  python3 - "$AGY_CONFIG" <<'PY'
import json, sys
p = sys.argv[1]
data = json.load(open(p))
if isinstance(data, dict) and isinstance(data.get("sidecars"), dict):
    data["sidecars"].pop("botmux-agy-bridge", None)
    open(p, "w").write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
PY
fi
rm -rf "$SIDECAR_DEST"

echo "==> [3/4] Remove DeepSeek Harness Desktop sidecar"
DSH_PROFILE_MANIFEST="$DSH_HOME_DIR/profiles/$DSH_PROFILE_NAME/package.json"
if [[ -f "$DSH_PROFILE_MANIFEST" ]] && grep -q "@harness-bridge/dsh-sidecar" "$DSH_PROFILE_MANIFEST"; then
  if [[ -n "$DSH_DESKTOP_CLI" ]]; then
    DSH_HOME="$DSH_HOME_DIR" "$DSH_DESKTOP_CLI" plugin --profile "$DSH_PROFILE_NAME" remove @harness-bridge/dsh-sidecar || true
  else
    echo "    DeepSeek Harness Desktop CLI not found; remove @harness-bridge/dsh-sidecar from the DSH profile manually."
  fi
else
  echo "    DSH sidecar not installed in profile '$DSH_PROFILE_NAME'."
fi
rm -rf "$DSH_HOME_DIR/sidecars/harness-bridge-dsh-sidecar"
rm -f "$DSH_HOME_DIR/harness-bridge-sidecar.json"

echo "==> [4/4] Stop & uninstall Botmux plugin"
for pid in harness-bridge agy-bridge; do
  botmux plugin service stop "$pid" >/dev/null 2>&1 || true
  botmux plugin disable "$pid" >/dev/null 2>&1 || true
  botmux plugin uninstall "$pid" --force >/dev/null 2>&1 || true
done

echo "✅ Uninstalled harness-bridge."
