#!/usr/bin/env bash
# Builds, embeds Core + ely-tailnet, signs, notarizes, and packages Ely-<ver>-macos-<arch>.dmg and the update archive Ely-<ver>-macos-<updater arch>.tar.gz.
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

sign="${ELY_SIGN_IDENTITY:-}"
notary_profile="${ELY_NOTARY_PROFILE:-}"
notary_key="${NOTARY_KEY:-}"
notary_key_id="${NOTARY_KEY_ID:-}"
notary_issuer="${NOTARY_ISSUER:-}"

if [ -n "$sign" ]; then
  security find-identity -v -p codesigning | grep -q -F "\"$sign\"" || {
    echo "package.sh: signing identity \"$sign\" not found in keychain" >&2
    exit 1
  }
fi

mkdir -p "$root/.tmp"
work="$(mktemp -d "$root/.tmp/macos-pkg.XXXXXX")"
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

echo "Packaging Ely.app with nsh..."
pkg_args=(package --target macos --app-version "$version")
if [ -n "$sign" ]; then
  pkg_args+=(--sign "$sign")
fi
(
  cd "$root/app"
  nsh "${pkg_args[@]}" .
)

app="$work/Ely.app"
ditto "$root/app/.nsh/out/Ely.app" "$app"

# Preserve any entitlements applied by nsh before adding helpers and re-signing.
ent="$work/entitlements.plist"
has_ent=0
if codesign -d --entitlements :- "$app" >"$ent" 2>/dev/null && [ -s "$ent" ]; then
  has_ent=1
fi

mkdir -p "$app/Contents/Helpers"
cp "$core_bin" "$app/Contents/Helpers/ely"
cp "$tailnet_bin" "$app/Contents/Helpers/ely-tailnet"
chmod 755 "$app/Contents/Helpers/ely" "$app/Contents/Helpers/ely-tailnet"

if [ -n "$sign" ]; then
  codesign --force --options runtime --timestamp --sign "$sign" "$app/Contents/Helpers/ely-tailnet"
  codesign --force --options runtime --timestamp --sign "$sign" "$app/Contents/Helpers/ely"
  while IFS= read -r -d '' lib; do
    codesign --force --options runtime --timestamp --sign "$sign" "$lib"
  done < <(find "$app/Contents" -type f \( -name '*.dylib' -o -name '*.so' \) -print0)
  if [ "$has_ent" -eq 1 ]; then
    codesign --force --options runtime --timestamp --entitlements "$ent" --sign "$sign" "$app"
  else
    codesign --force --options runtime --timestamp --sign "$sign" "$app"
  fi
else
  codesign --force --deep --sign - "$app"
fi

codesign --verify --deep --strict --verbose=2 "$app"

mkdir -p "$work/dmg"
ditto "$app" "$work/dmg/Ely.app"
ln -s /Applications "$work/dmg/Applications"

dmg="$dist/Ely-${version}-macos-${arch}.dmg"
rm -f "$dmg"
hdiutil create -quiet -volname "Ely" -srcfolder "$work/dmg" -ov -format UDZO "$dmg"

if [ -n "$sign" ]; then
  codesign --force --timestamp --sign "$sign" "$dmg"
  if [ -s "$notary_key" ] && [ -n "$notary_key_id" ] && [ -n "$notary_issuer" ]; then
    echo "Submitting $dmg to Apple notary service (API key: $notary_key_id)..."
    xcrun notarytool submit "$dmg" --key "$notary_key" --key-id "$notary_key_id" --issuer "$notary_issuer" --wait
    xcrun stapler staple "$dmg"
    spctl --assess --type open --context context:primary-signature --verbose "$dmg"
    xcrun stapler staple "$app"
  elif [ -n "$notary_profile" ]; then
    echo "Submitting $dmg to Apple notary service (keychain profile: $notary_profile)..."
    xcrun notarytool submit "$dmg" --keychain-profile "$notary_profile" --wait
    xcrun stapler staple "$dmg"
    spctl --assess --type open --context context:primary-signature --verbose "$dmg"
    xcrun stapler staple "$app"
  else
    echo "package.sh: signed DMG without notarization (no ELY_NOTARY_PROFILE or NOTARY_KEY_*)" >&2
    exit 1
  fi
fi

case "$arch" in
  arm64) update_arch="aarch64" ;;
  *) update_arch="$arch" ;;
esac
archive="$dist/Ely-${version}-macos-${update_arch}.tar.gz"
rm -f "$archive"
COPYFILE_DISABLE=1 tar -czf "$archive" -C "$work" Ely.app

echo "Created macOS installer: $dmg and update archive: $archive"
ls -lh "$dmg" "$archive"
