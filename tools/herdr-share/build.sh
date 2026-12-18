#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${SCRIPT_DIR}"

GO_BIN="${GO_BIN:-}"
if [[ -z "${GO_BIN}" ]]; then
  if command -v go >/dev/null 2>&1; then
    GO_BIN="$(command -v go)"
  elif [[ -n "${NAVI_GO_CACHE:-}" && -x "${NAVI_GO_CACHE}/bin/go" ]]; then
    GO_BIN="${NAVI_GO_CACHE}/bin/go"
  elif [[ -x "${XDG_CACHE_HOME:-${HOME}/.cache}/go/bin/go" ]]; then
    GO_BIN="${XDG_CACHE_HOME:-${HOME}/.cache}/go/bin/go"
  elif [[ -x "/usr/local/go/bin/go" ]]; then
    GO_BIN="/usr/local/go/bin/go"
  else
    echo "Error: go binary not found. Install Go 1.24+ or set GO_BIN." >&2
    exit 1
  fi
fi

export PATH="$(dirname "${GO_BIN}"):${PATH}"

VER="$(sed -n 's/^const Version = "\([^"]*\)"/\1/p' internal/proto/httpapi.go)"
if [[ -z "${VER}" ]]; then
  echo "Error: cannot parse proto.Version from internal/proto/httpapi.go" >&2
  exit 1
fi

MODE="${1:-all}"
echo "Building herdr-share v${VER} with $(${GO_BIN} version) (mode=${MODE}) ..."

if [[ "${SKIP_TEST:-0}" != "1" ]]; then
  "${GO_BIN}" test ./...
fi

mkdir -p dist

outputs=()
build_one() {
  local goos="$1"
  local goarch="$2"
  local out="$3"
  local tmp="${out}.tmp"
  rm -f "${tmp}"
  CGO_ENABLED=0 GOOS="${goos}" GOARCH="${goarch}" \
    "${GO_BIN}" build -trimpath -ldflags '-s -w' -o "${tmp}" ./cmd/herdr-share
  mv -f "${tmp}" "${out}"
  outputs+=("${out}")
  echo "Built: ${out} ($(du -h "${out}" | awk '{print $1}'))"
}

case "${MODE}" in
  host)
    HOST_OS="$("${GO_BIN}" env GOOS)"
    HOST_ARCH="$("${GO_BIN}" env GOARCH)"
    EXT=""
    [[ "${HOST_OS}" == "windows" ]] && EXT=".exe"
    build_one "${HOST_OS}" "${HOST_ARCH}" "dist/herdr-share-${HOST_OS}-${HOST_ARCH}${EXT}"
    ;;
  all|bundle)
    build_one linux amd64 dist/herdr-share-linux-amd64
    build_one linux arm64 dist/herdr-share-linux-arm64
    build_one windows amd64 dist/herdr-share-windows-amd64.exe
    build_one darwin arm64 dist/herdr-share-darwin-arm64
    build_one darwin amd64 dist/herdr-share-darwin-amd64
    ;;
  *)
    echo "Usage: ./build.sh [all|host|bundle]" >&2
    exit 1
    ;;
esac

if [[ "$MODE" == bundle ]]; then
  stage="$(mktemp -d)"
  trap 'rm -rf -- "$stage"' EXIT
  bundle="$stage/herdr-share"
  mkdir -p "$bundle"/{dist,scripts,mod/herdr-share}
  cp "${outputs[@]}" "$bundle/dist/"
  cp scripts/install-colleague.{sh,ps1} "$bundle/scripts/"
  cp ../../herdr/mods/herdr-share/{mod.json,main.js} "$bundle/mod/herdr-share/"
  cp README.md "$bundle/"
  printf 'v%s\n' "$VER" > "$bundle/VERSION.txt"
  archive="$SCRIPT_DIR/herdr-share-bundle-v$VER.zip"
  python3 -m zipfile -c "$archive" "$bundle"
  echo "Built: $archive"
fi
