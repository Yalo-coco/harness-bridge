#!/usr/bin/env bash
set -euo pipefail

AGY_CONFIG="$HOME/.gemini/config/config.json"
AGY_HOOKS="$HOME/.gemini/config/hooks.json"
SIDECAR_DEST="$HOME/.gemini/config/sidecars/botmux-agy-bridge"
BOTMUX_DATA_DIR="${SESSION_DATA_DIR:-$HOME/.botmux/data}"
BOTMUX_HOOKS="$BOTMUX_DATA_DIR/hooks.json"

echo "==> [1/3] Remove harness-bridge hooks"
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

echo "==> [2/3] Disable & remove Antigravity Sidecar"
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

echo "==> [3/3] Stop & uninstall Botmux plugin"
for pid in harness-bridge agy-bridge; do
  botmux plugin service stop "$pid" >/dev/null 2>&1 || true
  botmux plugin disable "$pid" >/dev/null 2>&1 || true
  botmux plugin uninstall "$pid" --force >/dev/null 2>&1 || true
done

echo "✅ Uninstalled harness-bridge."
