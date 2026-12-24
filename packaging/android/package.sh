#!/usr/bin/env bash
# Packages release Android APK (Ely-<ver>-android.apk) using nsh package --target android.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
version="${1:-}"
if [ -z "$version" ]; then
  version="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$root/app/nsh.json")"
fi
version="${version#v}"
dist="${ELY_DIST:-$root/dist}"
mkdir -p "$dist"

if [ -z "${ANDROID_HOME:-}" ] && [ -d "$HOME/Library/Android/sdk" ]; then
  export ANDROID_HOME="$HOME/Library/Android/sdk"
fi
if [ -z "${ANDROID_SDK_ROOT:-}" ] && [ -n "${ANDROID_HOME:-}" ]; then
  export ANDROID_SDK_ROOT="$ANDROID_HOME"
fi

ts="$root/app/ext/ely-tailscale"
lib="$ts/prebuilt/android/libtailscale.aar" # Built last, after every ABI.
if [ ! -f "$lib" ] || [ "$ts/go/ely_bridge.go" -nt "$lib" ] || [ "$ts/go/ely_android.go" -nt "$lib" ] || [ "$root/scripts/build-libtailscale.sh" -nt "$lib" ]; then
  echo "Building libtailscale for Android..."
  bash "$root/scripts/build-libtailscale.sh" android
fi

pkg_args=(package --target android --app-version "$version")
if [ -n "${ELY_ANDROID_KEYSTORE:-}" ] && [ -f "${ELY_ANDROID_KEYSTORE}" ]; then
  pkg_args+=(--keystore "$ELY_ANDROID_KEYSTORE")
fi

echo "Packaging Ely $version for Android..."
(
  cd "$root/app"
  nsh "${pkg_args[@]}" .
)

apk_src="$root/app/.nsh/out/Ely.apk"
[ -f "$apk_src" ] || { echo "package.sh: missing $apk_src" >&2; exit 1; }

apk_out="$dist/Ely-${version}-android.apk"
cp "$apk_src" "$apk_out"
echo "Created Android APK: $apk_out"
ls -lh "$apk_out"
