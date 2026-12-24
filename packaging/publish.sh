#!/usr/bin/env bash
# Puts files on a GitHub release; apps look for updates on the latest one:
#   publish.sh assets <tag> <file>...     a desktop job's files; a release that already has its manifest keeps the ones it has
#   publish.sh manifest <tag> <file>...   latest.json, its signature and notes; the release is then the latest unless a newer version is
set -euo pipefail

mode="$1" tag="$2"
shift 2

case "$mode" in
  assets)
    # When the list below cannot be read, a new tag keeps an empty release that is not the latest; the job run again fills it.
    gh release view "$tag" >/dev/null 2>&1 || gh release create "$tag" --title "Ely $tag" --generate-notes --latest=false || true
    names="$(gh release view "$tag" --json assets -q '.assets[] | select(.state == "uploaded" and .size > 0) | .name')"
    if grep -qxF latest.json <<<"$names"; then
      echo "::warning::$tag is published with its manifest: its files stay as they are"
      exit 0
    fi
    gh release upload "$tag" "$@" --clobber
    ;;
  manifest)
    latest="$(gh release view --json tagName -q .tagName)"
    newest="$(printf '%s\n' "$latest" "$tag" | sort -V | tail -n 1)"
    gh release upload "$tag" "$@" --clobber
    if [ "$newest" = "$tag" ]; then gh release edit "$tag" --latest; fi
    ;;
  *)
    echo "usage: $0 <assets|manifest> <tag> <file>..." >&2
    exit 2
    ;;
esac
