#!/usr/bin/env bash
set -euo pipefail

SRC_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"

mkdir -p "$APP_HOME/mods" "$APP_HOME/layouts" "$APP_HOME/themes"

for d in "$SRC_ROOT"/mods/*; do
  [ -d "$d" ] || continue
  name="$(basename "$d")"
  mkdir -p "$APP_HOME/mods/$name"
  cp -R "$d"/. "$APP_HOME/mods/$name/"
  echo "Installed mod: $name"
done

for f in "$SRC_ROOT"/layouts/*.json; do
  [ -f "$f" ] || continue
  cp "$f" "$APP_HOME/layouts/$(basename "$f")"
  echo "Installed layout: $(basename "$f")"
done

if [ -d "$SRC_ROOT/themes" ]; then
  for f in "$SRC_ROOT"/themes/*.json; do
    [ -f "$f" ] || continue
    cp "$f" "$APP_HOME/themes/$(basename "$f")"
    echo "Installed theme: $(basename "$f")"
  done
fi

KEYS_FILE="$APP_HOME/keys.json"
REC_FILE="$SRC_ROOT/keys.recommended.json"
if [ -f "$REC_FILE" ] && command -v python3 >/dev/null 2>&1; then
  [ -f "$KEYS_FILE" ] && cp "$KEYS_FILE" "$KEYS_FILE.bak"
  python3 - "$KEYS_FILE" "$REC_FILE" <<'PY'
import json, os, sys
keys_path, rec_path = sys.argv[1], sys.argv[2]
cur = {}
if os.path.exists(keys_path):
    with open(keys_path, "r", encoding="utf-8") as f:
        cur = json.load(f)
with open(rec_path, "r", encoding="utf-8") as f:
    rec = json.load(f)
cur.setdefault("global", {}).update(rec.get("global", {}))
with open(keys_path, "w", encoding="utf-8") as f:
    json.dump(cur, f, indent=2, ensure_ascii=False)
    f.write("\n")
PY
  echo "Merged keybindings into: $KEYS_FILE"
else
  echo "Note: Merge $REC_FILE into $KEYS_FILE manually if needed."
fi

if command -v herdr-app >/dev/null 2>&1; then
  herdr-app do layout.switch '{"name":"main-custom"}' || true
fi
echo "Done."
