#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
USER_ID="$(id -u)"
export XDG_RUNTIME_DIR="/run/user/$USER_ID"
export WAYLAND_DISPLAY="wayland-1"
export DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR}/bus"
SIG="$(hyprctl -j instances | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["instance"])')"
test -n "$SIG" || { echo "no Hyprland instance"; exit 1; }
export HYPRLAND_INSTANCE_SIGNATURE="$SIG"

MON="$(hyprctl -j monitors | python3 -c 'import json,sys; m=[m for m in json.load(sys.stdin) if m["name"]=="Virtual-1"][0]; print(m["width"], m["height"], round(m["refreshRate"]))')"
read -r MON_W MON_H RATE <<<"$MON"
echo "MONITOR Virtual-1 ${MON_W}x${MON_H}@${RATE}"
cd "$ROOT"
python3 scripts/exp7-perf.py --hz "$RATE" --json-out .tmp/exp7-omarchy.json
