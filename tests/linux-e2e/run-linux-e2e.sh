#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT_DIR=$(realpath -m "$SCRIPT_DIR/../..")
QA_DIR=$(realpath -m "$ROOT_DIR/.qa-linux")
EVIDENCE_DIR="$QA_DIR/evidence"
mkdir -p "$EVIDENCE_DIR"

BUN_BIN="${BUN_BIN:-$(command -v bun || true)}"
TAURI_DRIVER_BIN="${TAURI_DRIVER_BIN:-$(command -v tauri-driver || true)}"
WEBKIT_WEBDRIVER_BIN="${WEBKIT_WEBDRIVER_BIN:-$(command -v WebKitWebDriver || true)}"

for pair in "BUN_BIN:$BUN_BIN" "TAURI_DRIVER_BIN:$TAURI_DRIVER_BIN" "WEBKIT_WEBDRIVER_BIN:$WEBKIT_WEBDRIVER_BIN"; do
  name="${pair%%:*}"
  value="${pair#*:}"
  if [ -z "$value" ] || [ ! -x "$value" ]; then
    echo "Required binary $name missing or not executable: $value" >&2
    exit 1
  fi
done

cleanup() {
  if [ -f "$QA_DIR/fake-proc/opencode.pid" ]; then
    pid=$(cat "$QA_DIR/fake-proc/opencode.pid" 2>/dev/null || true)
    if [[ "$pid" =~ ^[0-9]+$ ]]; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
  pkill -9 -f '^/usr/bin/omo-config-switcher( |$)' 2>/dev/null || true
}
trap cleanup EXIT INT TERM

export HOME="$QA_DIR/home"
export XDG_CONFIG_HOME="$QA_DIR/xdg-config"
export XDG_DATA_HOME="$QA_DIR/xdg-data"
export XDG_CACHE_HOME="$QA_DIR/xdg-cache"
export LIBGL_ALWAYS_SOFTWARE=1
export WEBKIT_DISABLE_DMABUF_RENDERER=1
export TAURI_DRIVER_BIN
export WEBKIT_WEBDRIVER_BIN
export QA_DIR
export LANG=C.UTF-8
export LC_ALL=C.UTF-8
unset OPENCODE_DB || true

# Deliberately exclude $HOME/.opencode/bin so discovery must resolve opencode via fallback/CLI.
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

python3 "$ROOT_DIR/tests/linux-e2e/create_fixture.py" "$QA_DIR" 2>&1 | tee -a "$EVIDENCE_DIR/e2e-fixture.log"

cd "$ROOT_DIR"
"$BUN_BIN" "$ROOT_DIR/tests/linux-e2e/linux-e2e.mjs"
