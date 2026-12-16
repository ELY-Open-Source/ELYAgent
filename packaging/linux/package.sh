#!/usr/bin/env bash
# Builds Ely-<ver>-linux-x86_64.AppImage and ely_<ver>_amd64.deb with bundled Core and ely-tailnet.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
version="${1:-}"
if [ -z "$version" ]; then
  version="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$root/app/nsh.json")"
fi
version="${version#v}"
dist="${ELY_DIST:-$root/dist}"
arch="$(uname -m)"
mkdir -p "$dist"

case "$arch" in
  x86_64)
    deb_arch="amd64"
    nfpm_arch="x86_64"
    pack_sha="ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0"
    runtime_sha="2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d"
    nfpm_sha="0660ca602b2d2d2ae4781a06c692b3eeb9d437ffea05b831d76e41f4a3188783"
    ;;
  *)
    echo "package.sh: unsupported Linux architecture $arch" >&2
    exit 1
    ;;
esac

tools="$root/.tmp/linux-tools"
mkdir -p "$tools"

fetch_tool() {
  local file="$1" url="$2" sha="$3"
  if [ ! -f "$file" ]; then
    curl -fsSL -o "$file" "$url"
  fi
  echo "$sha  $file" | sha256sum -c - >/dev/null
  chmod +x "$file"
}

appimagetool="$tools/appimagetool-1.9.1-$arch.AppImage"
runtime="$tools/type2-runtime-20251108-$arch"
nfpm_tar="$tools/nfpm_2.47.0_Linux_$nfpm_arch.tar.gz"
nfpm="$tools/nfpm-2.47.0-$arch"

fetch_tool "$appimagetool" "https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-$arch.AppImage" "$pack_sha"
fetch_tool "$runtime" "https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-$arch" "$runtime_sha"
fetch_tool "$nfpm_tar" "https://github.com/goreleaser/nfpm/releases/download/v2.47.0/nfpm_2.47.0_Linux_$nfpm_arch.tar.gz" "$nfpm_sha"
if [ ! -x "$nfpm" ]; then
  tar -xzf "$nfpm_tar" -O nfpm >"$nfpm.part"
  chmod +x "$nfpm.part"
  mv "$nfpm.part" "$nfpm"
fi

mkdir -p "$root/.tmp"
work="$(mktemp -d "$root/.tmp/linux-pkg.XXXXXX")"
trap 'rm -rf "$work"' EXIT

echo "Building ely Core ($version)..."
(
  cd "$root/core"
  cargo build --release --bin ely
)
target_dir="$(cd "$root/core" && cargo metadata --no-deps --format-version 1 | python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')"
core_bin="$target_dir/release/ely"
[ -f "$core_bin" ] || { echo "package.sh: missing $core_bin" >&2; exit 1; }

echo "Building ely-tailnet..."
tailnet_bin="$work/ely-tailnet"
(
  cd "$root/tailnet"
  go build -trimpath -ldflags="-s -w" -o "$tailnet_bin" .
)

echo "Packaging Ely Linux bundle with nsh..."
(
  cd "$root/app"
  nsh package --target linux --app-version "$version" .
)

nsh_dir="$root/app/.nsh/out/Ely"
[ -x "$nsh_dir/Ely" ] || { echo "package.sh: missing $nsh_dir/Ely" >&2; exit 1; }

# Stage unified runtime directory (Ely + nsh/ + core/{ely,ely-tailnet}).
stage="$work/stage"
mkdir -p "$stage/core"
cp -R "$nsh_dir/." "$stage/"
cp "$core_bin" "$stage/core/ely"
cp "$tailnet_bin" "$stage/core/ely-tailnet"
chmod 755 "$stage/Ely" "$stage/core/ely" "$stage/core/ely-tailnet"

desktop_file="$work/ely.desktop"
cat >"$desktop_file" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Ely
Comment=Orthographic AI Agent workspace
Exec=ely-app
Icon=ely
Categories=Development;Utility;
Terminal=false
StartupWMClass=Ely
DESKTOP

# 1. Build AppImage
appdir="$work/Ely.AppDir"
mkdir -p "$appdir/usr/bin" "$appdir/usr/share/applications" "$appdir/usr/share/icons/hicolor/512x512/apps"
cp -R "$stage/." "$appdir/usr/bin/"
ln -sf Ely "$appdir/usr/bin/ely-app"
cp "$desktop_file" "$appdir/ely.desktop"
cp "$desktop_file" "$appdir/usr/share/applications/ely.desktop"
cp "$root/app/assets/icon.png" "$appdir/ely.png"
cp "$root/app/assets/icon.png" "$appdir/usr/share/icons/hicolor/512x512/apps/ely.png"
cat >"$appdir/AppRun" <<'APPRUN'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
exec "$HERE/usr/bin/Ely" "$@"
APPRUN
chmod 755 "$appdir/AppRun"

appimage="$dist/Ely-${version}-linux-${arch}.AppImage"
rm -f "$appimage"
ARCH="$arch" "$appimagetool" --appimage-extract-and-run --runtime-file "$runtime" "$appdir" "$appimage"
chmod 755 "$appimage"

# 2. Build Debian package (.deb) via nfpm
nfpm_cfg="$work/nfpm.yaml"
cat >"$nfpm_cfg" <<EOF
name: ely
arch: ${deb_arch}
platform: linux
version: ${version}
section: devel
priority: optional
maintainer: ELY Open Source <opensource@ely.dev>
description: Ely AI Agent workspace with bundled local Core
homepage: https://github.com/ELY-Open-Source/ELYAgent
license: MIT
contents:
  - src: ${stage}/
    dst: /opt/ely
  - src: /opt/ely/Ely
    dst: /usr/bin/ely-app
    type: symlink
  - src: ${desktop_file}
    dst: /usr/share/applications/ely.desktop
  - src: ${root}/app/assets/icon.png
    dst: /usr/share/icons/hicolor/512x512/apps/ely.png
EOF

deb="$dist/ely_${version}_${deb_arch}.deb"
rm -f "$deb"
"$nfpm" package --config "$nfpm_cfg" --packager deb --target "$deb"

echo "Created Linux installers:"
ls -lh "$appimage" "$deb"
