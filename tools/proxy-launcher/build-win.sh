#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CACHE_ROOT="${NAVI_XWIN_CACHE:-/zmye/.cache/rust-xwin}"

export PATH="${CACHE_ROOT}/cargo/bin:${HOME}/.cargo/bin:${PATH}"
export CARGO_HOME="${CACHE_ROOT}/cargo"
export XWIN_CACHE_DIR="${CACHE_ROOT}/xwin"
export CARGO_TARGET_DIR="${CACHE_ROOT}/target-navi-proxy"
export GPUI_SHADERS_DIR="${GPUI_SHADERS_DIR:-${CACHE_ROOT}/gpui-shaders-0.3.0}"

PROFILE="${1:-release}"
cd "${SCRIPT_DIR}"

if [[ "${PROFILE}" == "debug" ]]; then
  cargo xwin build --target x86_64-pc-windows-msvc
  echo "Built: ${CARGO_TARGET_DIR}/x86_64-pc-windows-msvc/debug/navi-proxy.exe"
else
  cargo xwin build --release --target x86_64-pc-windows-msvc
  echo "Built: ${CARGO_TARGET_DIR}/x86_64-pc-windows-msvc/release/navi-proxy.exe"
fi
