#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ARCH="amd64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
esac

BIN="${1:-$ROOT/dist/herdr-share-${OS}-${ARCH}}"
if [ ! -f "$BIN" ]; then
  echo "Binary not found: $BIN (run ./build.sh first)" >&2
  exit 1
fi

MOD_SRC="$ROOT/mod/herdr-share"
if [ ! -d "$MOD_SRC" ]; then
  MOD_SRC="$ROOT/../../herdr/mods/herdr-share"
fi
if [ ! -f "$MOD_SRC/mod.json" ]; then
  echo 'Cannot find the Herdr Share mod' >&2
  exit 1
fi

chmod +x "$BIN"
"$BIN" install-mux --mod-src "$MOD_SRC"
echo ""
echo "Done! Reopen herdr-app once, then press Cmd/Ctrl+Shift+S or Cmd/Ctrl+Shift+P -> 'Share / Join Space'."
