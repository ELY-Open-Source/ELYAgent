#!/usr/bin/env bash
# Runs phone/exp9.test.tsx on android|ios; at "@@bg" sends the app to the background for 30 s, then brings it back; driver lines go to <log>.drive.
set -euo pipefail
target=${1:?android or ios}
here=$(cd "$(dirname "$0")" && pwd)
log=$here/../../.tmp/exp9-$target.log
: "${EXP9_CONTROL_URL:?}" "${EXP9_AUTHKEY:?}" "${EXP9_MACHINES:?comma list of the 3 helper hostnames}"
case $target in
android) adb=("$LOCALAPPDATA/Android/Sdk/platform-tools/adb.exe" -s emulator-5554); dev=emulator-5554 ;;
ios) dev=${EXP9_SIM:?simulator UDID} ;;
*) echo "unknown target $target" >&2; exit 2 ;;
esac
: > "$log"
: > "$log.drive"
pid=
stayon=
finish() {
  local rc=$?
  set +e
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid"
    echo "drive: killed nsh test $pid" >> "$log.drive"
  fi
  if [ -n "$stayon" ]; then
    if "${adb[@]}" shell settings put global stay_on_while_plugged_in "$stayon"; then
      echo "drive: stay_on_while_plugged_in restored to $stayon" >> "$log.drive"
    else
      echo "drive: failed to restore stay_on_while_plugged_in to $stayon" >> "$log.drive"
      [ "$rc" -ne 0 ] || rc=1
    fi
  fi
  echo "drive: exit $rc" >> "$log.drive"
  cat "$log" "$log.drive"
  exit $rc
}
trap finish EXIT
if [ "$target" = android ]; then
  stayon=$("${adb[@]}" shell settings get global stay_on_while_plugged_in | tr -d '\r')
  "${adb[@]}" shell svc power stayon true
  "${adb[@]}" shell input keyevent KEYCODE_WAKEUP
fi
cd "$here/phone"
nsh test exp9.test.tsx --target "$target" --device "$dev" >> "$log" 2>&1 &
pid=$!
until grep -q "@@bg" "$log" || ! kill -0 "$pid" 2>/dev/null; do sleep 1; done
if ! grep -q "@@bg" "$log"; then
  echo "drive: the test ended before @@bg; background and resume not run" >> "$log.drive"
  wait "$pid" || true
  exit 1
fi
case $target in
android)
  comp=$("${adb[@]}" shell dumpsys activity activities | grep -m1 "ResumedActivity" | grep -o "u0 [^ ]*" | sed 's/u0 //' || true)
  [ -n "$comp" ] || { echo "drive: no resumed activity" >> "$log.drive"; exit 1; }
  echo "drive: background $comp" >> "$log.drive"
  "${adb[@]}" shell input keyevent KEYCODE_HOME
  sleep 30
  echo "drive: foreground $comp" >> "$log.drive"
  "${adb[@]}" shell am start -n "$comp" -f 0x10020000 >> "$log.drive"
  "${adb[@]}" shell dumpsys activity activities | grep -m1 "ResumedActivity" >> "$log.drive"
  ;;
ios)
  app=$(xcrun simctl spawn "$dev" launchctl list | grep -o "UIKitApplication:[^[]*" | grep -v "com.apple" | head -1 | cut -d: -f2 || true)
  [ -n "$app" ] || { echo "drive: no app on $dev" >> "$log.drive"; exit 1; }
  echo "drive: background $app" >> "$log.drive"
  xcrun simctl launch "$dev" com.apple.Preferences > /dev/null
  sleep 30
  echo "drive: foreground $app" >> "$log.drive"
  xcrun simctl launch "$dev" "$app" > /dev/null
  ;;
esac
wait "$pid"
