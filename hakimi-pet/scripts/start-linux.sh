#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

unset ELECTRON_RUN_AS_NODE

if [ -z "${HAKIMI_PET_DATA_DIR:-}" ]; then
  export HAKIMI_PET_DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/kiminet-pet"
fi

ELECTRON_BIN=""
if [ -x "$APP_DIR/node_modules/.bin/electron" ]; then
  ELECTRON_BIN="$APP_DIR/node_modules/.bin/electron"
elif command -v electron >/dev/null 2>&1; then
  ELECTRON_BIN="$(command -v electron)"
else
  echo "[Kiminet-Pet] 未找到 Electron。请先在 hakimi-pet 目录执行 npm install，或在 NixOS 下运行 nix run。" >&2
  exit 1
fi

EXTRA_FLAGS=(--class=kiminet-pet)
if [ -n "${WAYLAND_DISPLAY:-}" ]; then
  EXTRA_FLAGS+=(--ozone-platform=wayland --enable-wayland-ime --wayland-text-input-version=3)
fi

if [ -n "${KIMINET_PET_ELECTRON_FLAGS:-}" ]; then
  # shellcheck disable=SC2206
  USER_FLAGS=($KIMINET_PET_ELECTRON_FLAGS)
  EXTRA_FLAGS+=("${USER_FLAGS[@]}")
fi

exec "$ELECTRON_BIN" "$APP_DIR" "${EXTRA_FLAGS[@]}" "$@"
