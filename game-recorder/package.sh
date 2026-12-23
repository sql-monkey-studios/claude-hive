#!/usr/bin/env bash
# Packs the addon as a game installs it, with its sha256 beside it: the GDScript, the .gdextension, whatever libraries are in
# addon/call_recorder/bin and godot-cpp's licence (run native/fetch-godot-cpp.sh first). The release workflow checks that all
# three libraries are there.
#   bash game-recorder/package.sh <out.zip>
set -euo pipefail
out="${1:?the zip to write}"
here="$(cd "$(dirname "$0")" && pwd)"
case "$out" in /*) ;; *) out="$PWD/$out" ;; esac
tmp="$(mktemp -d "${TMPDIR:-/tmp}/call-recorder-zip.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
addon="$tmp/addons/call_recorder"
mkdir -p "$addon/bin"
cp "$here"/addon/call_recorder/*.gd "$here"/addon/call_recorder/call_recorder.gdextension "$addon/"
cp "$here"/addon/call_recorder/bin/*call_recorder.* "$addon/bin/"
cp "$here/native/.godot-cpp/LICENSE.md" "$addon/LICENSE-godot-cpp.md"
rm -f "$out"
(cd "$tmp" && zip -q -r "$out" addons)
cd "$(dirname "$out")"
name="$(basename "$out")"
if command -v sha256sum >/dev/null 2>&1; then sha256sum "$name" > "$name.sha256"; else shasum -a 256 "$name" > "$name.sha256"; fi
cat "$name.sha256"
