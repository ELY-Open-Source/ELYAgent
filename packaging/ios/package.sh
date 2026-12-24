#!/usr/bin/env bash
# Builds the App Store signed Ely-<ver>-ios.ipa and, unless ELY_IOS_UPLOAD=0, uploads it to TestFlight with asc.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
version="${1:-}"
if [ -z "$version" ]; then
  version="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$root/app/nsh.json")"
fi
version="${version#v}"
dist="${ELY_DIST:-$root/dist}"
app_id="${ELY_ASC_APP:-6847917530}"
signing="${ELY_IOS_SIGNING:?ELY_IOS_SIGNING must name a folder with dist.key, dist.cer and ely-appstore.mobileprovision}"
upload="${ELY_IOS_UPLOAD:-1}"
for f in dist.key dist.cer ely-appstore.mobileprovision; do
  [ -f "$signing/$f" ] || { echo "package.sh: missing $signing/$f" >&2; exit 1; }
done
mkdir -p "$dist" "$root/.tmp"

ts="$root/app/ext/ely-tailscale"
lib="$ts/prebuilt/ios/libtailscale.a"
if [ ! -f "$lib" ] || [ "$ts/go/ely_bridge.go" -nt "$lib" ] || [ "$root/scripts/build-libtailscale.sh" -nt "$lib" ]; then
  echo "Building libtailscale for iOS..."
  bash "$root/scripts/build-libtailscale.sh" ios
fi

build="${ELY_IOS_BUILD:-}"
if [ -z "$build" ]; then
  build="$(asc builds next-build-number --app "$app_id" --version "$version" --platform IOS --output json | python3 -c 'import json,sys; print(json.load(sys.stdin)["nextBuildNumber"])')"
fi
echo "Ely $version (build $build) for iOS"

listing="$(security list-keychains -d user)"
entries="$(sed -e 's/^ *"//' -e 's/"$//' <<<"$listing")"
old_keychains=()
while IFS= read -r k; do
  if [ -n "$k" ]; then old_keychains+=("$k"); fi
done <<<"$entries"
[ "${#old_keychains[@]}" -gt 0 ] || { echo "package.sh: empty keychain search list" >&2; exit 1; }
password="$(uuidgen)"
work="$(mktemp -d "$root/.tmp/ios-pkg.XXXXXX")"
keychain="$work/signing.keychain-db"
cleanup() {
  local rc=$? failed=0
  security list-keychains -d user -s "${old_keychains[@]}" || { echo "package.sh: could not restore the keychain search list" >&2; failed=1; }
  if [ -e "$keychain" ]; then
    security delete-keychain "$keychain" || { echo "package.sh: could not delete $keychain" >&2; failed=1; }
  fi
  rm -rf "$work" || { echo "package.sh: could not remove $work" >&2; failed=1; }
  if [ "$rc" -eq 0 ] && [ "$failed" -ne 0 ]; then rc=1; fi
  exit "$rc"
}
trap cleanup EXIT
security create-keychain -p "$password" "$keychain"
security set-keychain-settings "$keychain"
security unlock-keychain -p "$password" "$keychain"
security import "$signing/dist.key" -k "$keychain" -T /usr/bin/codesign >/dev/null
security import "$signing/dist.cer" -k "$keychain" -T /usr/bin/codesign >/dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" "${old_keychains[@]}"
identity="$(security find-identity -v -p codesigning "$keychain" | sed -n 's/.*"\(Apple Distribution: [^"]*\)".*/\1/p' | head -n 1)"
[ -n "$identity" ] || { echo "package.sh: no Apple Distribution identity in $signing" >&2; exit 1; }

echo "Packaging Ely.ipa with nsh ($identity)..."
(
  cd "$root/app"
  nsh package --target ios --app-version "$version" --build "$build" --sign "$identity" --profile "$signing/ely-appstore.mobileprovision" -o "$work/out" .
)
ipa="$dist/Ely-$version-ios.ipa"
cp "$work/out/Ely.ipa" "$ipa"
echo "Built $ipa"

if [ "$upload" = "0" ]; then
  echo "ELY_IOS_UPLOAD=0: not uploading"
  exit 0
fi
echo "Uploading to TestFlight..."
asc builds upload --app "$app_id" --ipa "$ipa" --wait --output json
asc builds info --app "$app_id" --build-number "$build" --version "$version" --platform IOS --output json \
  | python3 -c 'import json,sys; a=json.load(sys.stdin)["data"]["attributes"]; print("TestFlight build", a["version"], a["processingState"]); sys.exit(a["processingState"] != "VALID")'
