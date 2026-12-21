#!/usr/bin/env bash
# Installs the NSH release app/nsh.json requires into .tmp/nsh and prints its bin directory.
set -euo pipefail

version="v0.10.1"
root="$(cd "$(dirname "$0")/.." && pwd)"
dir="$root/.tmp/nsh"
case "$(uname -s)/$(uname -m)" in
  Darwin/arm64) asset="nsh-macos-arm64.tar.gz" ;;
  Darwin/x86_64) asset="nsh-macos-x86_64.tar.gz" ;;
  Linux/x86_64) asset="nsh-linux-x86_64.tar.gz" ;;
  MINGW*/x86_64 | MSYS*/x86_64) asset="nsh-windows-x86_64.zip" ;;
  *) echo "nsh.sh: no NSH $version build for $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac
url="https://github.com/longbridge/nsh/releases/download/$version/$asset"

rm -rf "$dir"
mkdir -p "$dir"
echo "Downloading $url" >&2
curl -fsSL "$url" -o "$dir/$asset"
curl -fsSL "$url.sha256" -o "$dir/$asset.sha256"
if command -v sha256sum > /dev/null 2>&1; then
  (cd "$dir" && sha256sum -c "$asset.sha256" >&2)
else
  (cd "$dir" && shasum -a 256 -c "$asset.sha256" >&2)
fi
case "$asset" in
  *.zip) unzip -q "$dir/$asset" -d "$dir" ;;
  *) tar -xzf "$dir/$asset" -C "$dir" ;;
esac
"$dir/nsh/bin/nsh" --version >&2
echo "$dir/nsh/bin"
