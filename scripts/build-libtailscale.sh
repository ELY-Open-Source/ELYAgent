#!/usr/bin/env bash
# Builds libtailscale 6e39932 with Ely mobile bridge exports into app/ext/ely-tailscale/prebuilt/.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
src=$root/.tmp/libtailscale
ext=$root/app/ext/ely-tailscale
out=$ext/prebuilt

[ -d "$src" ] || git clone -q https://github.com/tailscale/libtailscale "$src"
git -C "$src" checkout -q 6e39932
cp "$ext/go/ely_bridge.go" "$src/ely_bridge.go"

case "${1:?android, ios-sim, or ios}" in
android)
  if [ -n "${ANDROID_NDK_HOME:-}" ]; then
    ndk_root=$ANDROID_NDK_HOME
  elif [ -n "${LOCALAPPDATA:-}" ]; then
    ndk_base=$(cygpath -m "$LOCALAPPDATA/Android/Sdk/ndk")
    ndk_root=$(ls -d "$ndk_base"/* 2>/dev/null | sort -V | tail -n 1)
  else
    ndk_base="${ANDROID_HOME:-$HOME/Library/Android/sdk}/ndk"
    ndk_root=$(ls -d "$ndk_base"/* 2>/dev/null | sort -V | tail -n 1)
  fi
  [ -n "${ndk_root:-}" ] && [ -d "$ndk_root" ] || { echo "Android NDK not found; set ANDROID_NDK_HOME" >&2; exit 1; }
  if [ -d "$ndk_root/toolchains/llvm/prebuilt/windows-x86_64/bin" ]; then
    ndk="$ndk_root/toolchains/llvm/prebuilt/windows-x86_64/bin"
    clang="$ndk/clang.exe"
  elif [ -d "$ndk_root/toolchains/llvm/prebuilt/darwin-x86_64/bin" ]; then
    ndk="$ndk_root/toolchains/llvm/prebuilt/darwin-x86_64/bin"
    clang="$ndk/clang"
  else
    ndk="$ndk_root/toolchains/llvm/prebuilt/linux-x86_64/bin"
    clang="$ndk/clang"
  fi
  cp "$ext/go/ely_android.go" "$src/ely_android.go"
  rm -rf "$out/android" && mkdir -p "$out/android/aar" "$out/android/jni"
  for spec in arm64-v8a:arm64:aarch64-linux-android26 armeabi-v7a:arm:armv7a-linux-androideabi26 x86_64:amd64:x86_64-linux-android26; do
    IFS=: read -r abi goarch triple <<<"$spec"
    mkdir -p "$out/android/aar/jni/$abi" "$out/android/jni/$abi"
    (cd "$src" && CGO_ENABLED=1 GOOS=android GOARCH=$goarch GOARM=7 CC="$clang --target=$triple" \
      go build -buildmode=c-shared -ldflags="-extldflags=-Wl,-soname,libtailscale.so,-z,max-page-size=16384" \
      -o "$out/android/aar/jni/$abi/libtailscale.so" .)
    rm -f "$out/android/aar/jni/$abi/libtailscale.h"
    cp "$out/android/aar/jni/$abi/libtailscale.so" "$out/android/jni/$abi/libtailscale.so"
    echo "built android $abi"
  done
  printf '<?xml version="1.0" encoding="utf-8"?>\n<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.tailscale.libtailscale">\n  <uses-sdk android:minSdkVersion="26"/>\n</manifest>\n' > "$out/android/aar/AndroidManifest.xml"
  : > "$out/android/aar/R.txt"
  py=$(command -v python3 || command -v python)
  "$py" -c "import sys,zipfile; zipfile.ZipFile(sys.argv[1],'w').writestr('META-INF/MANIFEST.MF','Manifest-Version: 1.0\n')" "$out/android/aar/classes.jar"
  (cd "$out/android/aar" && "$py" -c "import os,sys,zipfile
z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED)
[z.write(os.path.join(d,f),os.path.relpath(os.path.join(d,f),'.')) for d,_,fs in os.walk('.') for f in fs if not f.endswith('.aar')]" "$out/android/libtailscale.aar")
  rm -rf "$out/android/aar"
  echo "built $out/android/libtailscale.aar"
  ;;
ios-sim)
  rm -f "$src/ely_android.go"
  mkdir -p "$out/ios-sim"
  sdk=$(xcrun --sdk iphonesimulator --show-sdk-path)
  cc=$(xcrun --sdk iphonesimulator --find clang)
  (cd "$src" && CGO_ENABLED=1 GOOS=ios GOARCH=arm64 CC="$cc -target arm64-apple-ios16.0-simulator -isysroot $sdk" \
    CGO_CFLAGS="-target arm64-apple-ios16.0-simulator -isysroot $sdk" CGO_LDFLAGS="-target arm64-apple-ios16.0-simulator -isysroot $sdk" \
    go build -buildmode=c-archive -o "$out/ios-sim/libtailscale.a" .)
  echo "built $out/ios-sim/libtailscale.a"
  ;;
ios)
  rm -f "$src/ely_android.go"
  mkdir -p "$out/ios"
  sdk=$(xcrun --sdk iphoneos --show-sdk-path)
  cc=$(xcrun --sdk iphoneos --find clang)
  (cd "$src" && CGO_ENABLED=1 GOOS=ios GOARCH=arm64 CC="$cc -target arm64-apple-ios16.0 -isysroot $sdk" \
    CGO_CFLAGS="-target arm64-apple-ios16.0 -isysroot $sdk" CGO_LDFLAGS="-target arm64-apple-ios16.0 -isysroot $sdk" \
    go build -buildmode=c-archive -o "$out/ios/libtailscale.a" .)
  echo "built $out/ios/libtailscale.a"
  ;;
*)
  echo "usage: $0 <android|ios-sim|ios>" >&2
  exit 2
  ;;
esac
