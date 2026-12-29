#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT_DIR=$(realpath -m "$SCRIPT_DIR/../..")
QA_DIR=$(realpath -m "$ROOT_DIR/.qa-linux")
EVIDENCE_DIR="$QA_DIR/evidence"
RUNTIME_DIR="$ROOT_DIR/.qa-r"
mkdir -p "$EVIDENCE_DIR" "$RUNTIME_DIR"
chmod 700 "$RUNTIME_DIR"

BUN_BIN="${BUN_BIN:-$(command -v bun || true)}"
TAURI_DRIVER_BIN="${TAURI_DRIVER_BIN:-$(command -v tauri-driver || true)}"
WEBKIT_WEBDRIVER_BIN="${WEBKIT_WEBDRIVER_BIN:-$(command -v WebKitWebDriver || true)}"
SWAY_BIN="${SWAY_BIN:-$(command -v sway || true)}"
GRIM_BIN="${GRIM_BIN:-$(command -v grim || true)}"
WTYPE_BIN="${WTYPE_BIN:-$(command -v wtype || true)}"

for pair in "BUN_BIN:$BUN_BIN" "TAURI_DRIVER_BIN:$TAURI_DRIVER_BIN" "WEBKIT_WEBDRIVER_BIN:$WEBKIT_WEBDRIVER_BIN" "SWAY_BIN:$SWAY_BIN" "GRIM_BIN:$GRIM_BIN" "WTYPE_BIN:$WTYPE_BIN"; do
  name="${pair%%:*}"
  value="${pair#*:}"
  if [ -z "$value" ] || [ ! -x "$value" ]; then
    echo "Required binary $name missing or not executable: $value" >&2
    exit 1
  fi
done

WAYLAND_SOCKET="$RUNTIME_DIR/wayland-qa"
SWAY_PID=""

cleanup() {
  set +e
  if [ -f "$QA_DIR/fake-proc/opencode.pid" ]; then
    pid=$(cat "$QA_DIR/fake-proc/opencode.pid" 2>/dev/null || true)
    if [[ "$pid" =~ ^[0-9]+$ ]]; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
  pkill -9 -f '^/usr/bin/omo-config-switcher( |$)' 2>/dev/null || true
  if [ -n "${SWAYSOCK:-}" ] && [ -S "${SWAYSOCK:-}" ]; then
    swaymsg exit >/dev/null 2>&1 || true
  fi
  if [ -n "$SWAY_PID" ] && kill -0 "$SWAY_PID" 2>/dev/null; then
    kill -TERM "$SWAY_PID" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      if ! kill -0 "$SWAY_PID" 2>/dev/null; then break; fi
      sleep 0.2
    done
    if kill -0 "$SWAY_PID" 2>/dev/null; then
      kill -KILL "$SWAY_PID" 2>/dev/null || true
    fi
  fi
}
trap cleanup EXIT INT TERM

# Pure Wayland environment: no X server (Xvfb is not used) and XWayland disabled in Sway.
unset DISPLAY || true
unset OPENCODE_DB || true
export HOME="$QA_DIR/home"
export XDG_CONFIG_HOME="$QA_DIR/xdg-config"
export XDG_DATA_HOME="$QA_DIR/xdg-data"
export XDG_CACHE_HOME="$QA_DIR/xdg-cache"
export XDG_RUNTIME_DIR="$RUNTIME_DIR"
export WAYLAND_DISPLAY="wayland-qa"
export XDG_SESSION_TYPE=wayland
export XDG_CURRENT_DESKTOP=sway
export XDG_SESSION_DESKTOP=sway
export WLR_BACKENDS=headless
export WLR_RENDERER=pixman
export WLR_RENDERER_ALLOW_SOFTWARE=1
export WLR_LIBINPUT_NO_DEVICES=1
export WLR_HEADLESS_OUTPUTS=1
export LIBGL_ALWAYS_SOFTWARE=1
export WEBKIT_DISABLE_DMABUF_RENDERER=1
export TAURI_DRIVER_BIN
export WEBKIT_WEBDRIVER_BIN
export GRIM_BIN
export WTYPE_BIN
export QA_DIR
export LANG=C.UTF-8
export LC_ALL=C.UTF-8
# Deliberately exclude $HOME/.opencode/bin so discovery must resolve opencode via fallback dirs.
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

SWAY_CONFIG="$QA_DIR/sway-wayland.conf"
cat > "$SWAY_CONFIG" <<'EOF'
xwayland disable
swaybg_command -
focus_follows_mouse no
font pango:Noto Sans 10
default_border normal
for_window [title="OMO Config Switcher"] floating enable
EOF

# Note: sway itself must not inherit WAYLAND_DISPLAY pointing to its own future socket.
env -u WAYLAND_DISPLAY "$SWAY_BIN" -c "$SWAY_CONFIG" > "$EVIDENCE_DIR/sway-wayland.log" 2>&1 &
SWAY_PID=$!

# Bounded condition polling for Wayland socket and Sway IPC socket.
IPC_SOCKET=""
ACTUAL_WL_SOCKET=""
for _ in $(seq 1 150); do
  if ! kill -0 "$SWAY_PID" 2>/dev/null; then
    echo "Sway exited early; log tail:" >&2
    tail -n 80 "$EVIDENCE_DIR/sway-wayland.log" >&2 || true
    exit 1
  fi
  for candidate in "$RUNTIME_DIR"/sway-ipc.*.sock; do
    if [ -S "$candidate" ]; then IPC_SOCKET="$candidate"; break; fi
  done
  for candidate in "$RUNTIME_DIR"/wayland-*; do
    if [ -S "$candidate" ]; then ACTUAL_WL_SOCKET="$candidate"; break; fi
  done
  if [ -n "$ACTUAL_WL_SOCKET" ] && [ -n "$IPC_SOCKET" ]; then
    break
  fi
  sleep 0.2
done
if [ -n "$ACTUAL_WL_SOCKET" ]; then
  WAYLAND_SOCKET="$ACTUAL_WL_SOCKET"
  WAYLAND_DISPLAY=$(basename "$ACTUAL_WL_SOCKET")
  export WAYLAND_DISPLAY
fi

if [ ! -S "$WAYLAND_SOCKET" ] || [ -z "$IPC_SOCKET" ] || [ ! -S "$IPC_SOCKET" ]; then
  echo "Timed out waiting for Sway Wayland/IPC sockets; log tail:" >&2
  tail -n 120 "$EVIDENCE_DIR/sway-wayland.log" >&2 || true
  exit 1
fi

export SWAYSOCK="$IPC_SOCKET"
for _ in $(seq 1 50); do
  if swaymsg -t get_version >/dev/null 2>&1; then break; fi
  sleep 0.2
done
swaymsg -t get_version | tee "$EVIDENCE_DIR/sway-version.txt"
"$SWAY_BIN" -v | tee -a "$EVIDENCE_DIR/sway-version.txt"
swaymsg -t get_outputs > "$EVIDENCE_DIR/wayland-initial-outputs.json"

# Use a larger headless output so default window placement keeps SSD titlebars on screen.
swaymsg output '*' mode --custom 1600x1000 >/dev/null 2>&1 || true
for _ in $(seq 1 50); do
  if swaymsg -t get_outputs 2>/dev/null | python3 -c 'import sys, json; outs = json.load(sys.stdin); raise SystemExit(0 if outs and outs[0]["rect"]["width"] >= 1500 and outs[0]["rect"]["height"] >= 1000 else 1)' 2>/dev/null; then
    break
  fi
  sleep 0.1
done
swaymsg -t get_outputs > "$EVIDENCE_DIR/wayland-outputs-configured.json"
swaymsg -t get_outputs | python3 -c 'import sys, json; outs = json.load(sys.stdin); raise SystemExit(0 if outs and outs[0]["rect"]["width"] >= 1500 and outs[0]["rect"]["height"] >= 1000 else "Headless output mode did not reach 1600x1000: " + repr(outs))'

# Force GDK on Wayland; use software GL for headless CI (compositing left enabled as on real Wayland desktops).
export GDK_BACKEND=wayland
# Headless Sway has no pointer device (WLR_LIBINPUT_NO_DEVICES=1), which makes GTK use narrow
# overlay-indicator scrollbars. Disable overlay scrolling here to match desktop sessions with a mouse.
export GTK_OVERLAY_SCROLLING=0

{
  echo "WAYLAND_DISPLAY=$WAYLAND_DISPLAY"
  echo "WAYLAND_SOCKET=$WAYLAND_SOCKET"
  echo "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR"
  echo "SWAYSOCK=$SWAYSOCK"
  echo "GDK_BACKEND=$GDK_BACKEND"
  echo "GTK_OVERLAY_SCROLLING=$GTK_OVERLAY_SCROLLING"
  if [ -z "${DISPLAY:-}" ]; then echo "DISPLAY_IS_UNSET=true"; else echo "DISPLAY_IS_UNSET=false"; fi
  echo "SWAY_CONFIG_XWAYLAND=$(grep -E '^xwayland ' "$SWAY_CONFIG")"
  "$SWAY_BIN" -v
} > "$EVIDENCE_DIR/wayland-compositor-info.txt"

# Fixture seeding happens in run-linux-e2e.sh normally; run Python fixture builder once before Wayland harness too.
python3 "$ROOT_DIR/tests/linux-e2e/create_fixture.py" "$QA_DIR" 2>&1 | tee "$EVIDENCE_DIR/wayland-fixture.log"

cd "$ROOT_DIR"
set +e
E2E_MODE=wayland \
E2E_REPORT_PATH="$EVIDENCE_DIR/e2e-report-wayland.json" \
E2E_DRIVER_LABEL_PREFIX="wayland-" \
E2E_SCREENSHOT_MODE="wayland" \
"$BUN_BIN" "$ROOT_DIR/tests/linux-e2e/linux-e2e.mjs" 2>&1 | tee "$EVIDENCE_DIR/wayland-e2e.log"
E2E_RC=$?
set -e

swaymsg -t get_tree > "$EVIDENCE_DIR/wayland-tree-after-e2e.json" 2>/dev/null || true
ls -la "$EVIDENCE_DIR/screenshots/wayland" > "$EVIDENCE_DIR/wayland-screenshots-listing.txt" 2>&1 || true

exit "$E2E_RC"
