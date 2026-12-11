#!/usr/bin/env bash
# Builds libtailscale 6e39932 into .tmp/exp9/out: android = AAR with c-shared .so per ABI (Windows NDK), ios = simulator c-archive (Mac).
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
src=$root/.tmp/exp9/libtailscale
out=$root/.tmp/exp9/out
[ -d "$src" ] || git clone -q https://github.com/tailscale/libtailscale "$src"
git -C "$src" checkout -q 6e39932
case "${1:?android or ios}" in
android)
  ndk=$(cygpath -m "$LOCALAPPDATA/Android/Sdk/ndk/28.1.13356709/toolchains/llvm/prebuilt/windows-x86_64/bin")
  cp "$root/scripts/exp9/android.go" "$src/exp9_android.go"
  rm -rf "$out/aar" && mkdir -p "$out/aar"
  for spec in arm64-v8a:arm64:aarch64-linux-android26 armeabi-v7a:arm:armv7a-linux-androideabi26 x86_64:amd64:x86_64-linux-android26; do
    IFS=: read -r abi goarch triple <<<"$spec"
    mkdir -p "$out/aar/jni/$abi"
    (cd "$src" && CGO_ENABLED=1 GOOS=android GOARCH=$goarch GOARM=7 CC="$ndk/clang.exe --target=$triple" \
      go build -buildmode=c-shared -ldflags="-extldflags=-Wl,-soname,libtailscale.so,-z,max-page-size=16384" -o "$out/aar/jni/$abi/libtailscale.so" .)
    rm -f "$out/aar/jni/$abi/libtailscale.h"
    echo "built android $abi"
  done
  printf '<?xml version="1.0" encoding="utf-8"?>\n<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.tailscale.libtailscale">\n  <uses-sdk android:minSdkVersion="26"/>\n</manifest>\n' > "$out/aar/AndroidManifest.xml"
  : > "$out/aar/R.txt"
  python -c "import sys,zipfile; zipfile.ZipFile(sys.argv[1],'w').writestr('META-INF/MANIFEST.MF','Manifest-Version: 1.0\n')" "$out/aar/classes.jar"
  (cd "$out/aar" && python -c "import os,sys,zipfile
z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED)
[z.write(os.path.join(d,f),os.path.relpath(os.path.join(d,f),'.')) for d,_,fs in os.walk('.') for f in fs if not f.endswith('.aar')]" "$out/libtailscale.aar")
  echo "aar $out/libtailscale.aar"
  ;;
ios)
  mkdir -p "$out/ios-sim"
  sdk=$(xcrun --sdk iphonesimulator --show-sdk-path)
  (cd "$src" && CGO_ENABLED=1 GOOS=ios GOARCH=arm64 CC="$(xcrun --sdk iphonesimulator --find clang) -target arm64-apple-ios16.0-simulator -isysroot $sdk" \
    CGO_CFLAGS="-target arm64-apple-ios16.0-simulator -isysroot $sdk" CGO_LDFLAGS="-target arm64-apple-ios16.0-simulator -isysroot $sdk" \
    go build -buildmode=c-archive -o "$out/ios-sim/libtailscale.a" .)
  echo "built ios-sim $out/ios-sim/libtailscale.a"
  ;;
esac
