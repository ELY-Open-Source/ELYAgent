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

OUT="$ROOT/.tmp/exp7-tray"
mkdir -p "$OUT"
rm -f "$OUT"/*.png "$OUT/app.log" "$OUT/waybar.log" "$OUT/pixmap.json"
GEOM="$(hyprctl -j monitors | python3 -c 'import json,sys; m=[m for m in json.load(sys.stdin) if m["name"]=="Virtual-1"][0]; print(m["width"], m["height"])')"
read -r MON_W MON_H <<<"$GEOM"
WAYBAR_GEOM="0,$((MON_H - 32)) ${MON_W}x32"
cat >"$OUT/waybar.jsonc" <<'JSON'
{ "layer": "top", "position": "bottom", "height": 32, "output": "Virtual-1", "modules-right": ["tray"], "tray": { "icon-size": 24, "spacing": 8 } }
JSON
cat >"$OUT/waybar.css" <<'CSS'
window#waybar { background: #111111; }
CSS

list_items() {
  busctl --user -j get-property org.kde.StatusNotifierWatcher /StatusNotifierWatcher org.kde.StatusNotifierWatcher RegisteredStatusNotifierItems \
    | python3 -c 'import json,sys; print("\n".join(sorted(json.load(sys.stdin)["data"])))'
}

PID=""
WAYBAR_PID=""
cleanup() {
  for p in "$PID" "$WAYBAR_PID"; do
    if [ -n "$p" ]; then
      kill "$p" 2>/dev/null || true
      wait "$p" 2>/dev/null || true
    fi
  done
  hyprctl dispatch "hl.dsp.cursor.move({x=100,y=200})" >/dev/null 2>&1 || true
}
trap cleanup EXIT

open_drawer() {
  hyprctl dispatch "hl.dsp.cursor.move({x=1038,y=14})" >/dev/null
  sleep 0.9
  hyprctl dispatch "hl.dsp.cursor.move({x=990,y=14})" >/dev/null
  sleep 0.9
}

waybar -c "$OUT/waybar.jsonc" -s "$OUT/waybar.css" >"$OUT/waybar.log" 2>&1 &
WAYBAR_PID=$!
sleep 2
kill -0 "$WAYBAR_PID" 2>/dev/null || { cat "$OUT/waybar.log"; echo "waybar exited"; exit 1; }
BEFORE="$(list_items)"
grim -g "$WAYBAR_GEOM" "$OUT/waybar-before.png"
open_drawer
grim -g "760,0 300x28" "$OUT/before.png"

cd "$ROOT/scripts/exp7"
nsh build --release -o "$OUT/build"
HOST="$HOME/.nsh/runtime/linux/nsh-linux-host"
test -x "$HOST" || { echo "nsh-linux-host missing at $HOST"; exit 1; }
"$HOST" --bundle "$OUT/build/bundle.nshc" --window-size 400x300 >"$OUT/app.log" 2>&1 &
PID=$!

ITEM=""
for _ in $(seq 1 60); do
  kill -0 "$PID" 2>/dev/null || { cat "$OUT/app.log"; echo "app exited early"; exit 1; }
  AFTER="$(list_items)"
  ITEM="$(python3 -c 'import sys; b=set(sys.argv[1].splitlines()); a=set(sys.argv[2].splitlines()); d=sorted(a-b); print(d[0] if len(d)==1 else "")' "$BEFORE" "$AFTER")"
  if [ -n "$ITEM" ]; then
    break
  fi
  sleep 0.5
done
test -n "$ITEM" || { echo "no new StatusNotifierItem registered"; cat "$OUT/app.log"; exit 1; }
echo "REGISTERED_ITEM=$ITEM"

SERVICE="${ITEM%%/*}"
OBJ="/${ITEM#*/}"
if [ "$SERVICE" = "$ITEM" ]; then
  OBJ="/StatusNotifierItem"
fi

for _ in $(seq 1 20); do
  PIX_LEN="$(busctl --user -j get-property "$SERVICE" "$OBJ" org.kde.StatusNotifierItem IconPixmap | python3 -c 'import json,sys; d=json.load(sys.stdin)["data"]; print(sum(len(x[2]) for x in d))')"
  if [ "$PIX_LEN" -gt 0 ]; then
    break
  fi
  sleep 0.2
done

STATUS="$(busctl --user -j get-property "$SERVICE" "$OBJ" org.kde.StatusNotifierItem Status | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"])')"
TOOLTIP="$(busctl --user -j get-property "$SERVICE" "$OBJ" org.kde.StatusNotifierItem ToolTip | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin)["data"]))')"
MENU_PATH="$(busctl --user -j get-property "$SERVICE" "$OBJ" org.kde.StatusNotifierItem Menu | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"])')"
LAYOUT="$(busctl --user -j call "$SERVICE" "$MENU_PATH" com.canonical.dbusmenu GetLayout iias -- 0 -1 0)"

echo "STATUS=$STATUS PIX_LEN=$PIX_LEN TOOLTIP=$TOOLTIP MENU_PATH=$MENU_PATH"
test "$STATUS" = "Active" || { echo "unexpected Status: $STATUS"; exit 1; }
test "$PIX_LEN" -gt 0 || { echo "IconPixmap is empty"; exit 1; }
echo "$TOOLTIP" | grep -q "Ely Exp7" || { echo "ToolTip missing Ely Exp7: $TOOLTIP"; exit 1; }
echo "$LAYOUT" | grep -q '"Open"' || { echo "dbusmenu missing Open: $LAYOUT"; exit 1; }
echo "$LAYOUT" | grep -q '"Quit"' || { echo "dbusmenu missing Quit: $LAYOUT"; exit 1; }

open_drawer
grim -g "760,0 300x28" "$OUT/during.png"
grim -g "$WAYBAR_GEOM" "$OUT/waybar-during.png"
busctl --user -j get-property "$SERVICE" "$OBJ" org.kde.StatusNotifierItem IconPixmap >"$OUT/pixmap.json"
echo -n "QUICKSHELL_DRAWER "
python3 "$ROOT/scripts/exp7-iconmatch.py" "$OUT/before.png" "$OUT/during.png" "$OUT/pixmap.json"
echo -n "WAYBAR_TRAY "
python3 "$ROOT/scripts/exp7-iconmatch.py" "$OUT/waybar-before.png" "$OUT/waybar-during.png" "$OUT/pixmap.json"

kill "$PID"
wait "$PID" || true
PID=""
sleep 1
FINAL="$(list_items)"
if echo "$FINAL" | grep -Fxq "$ITEM"; then
  echo "item still registered after exit: $ITEM"
  exit 1
fi
echo "TRAY_VERIFY_PASS"
