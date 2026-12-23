#!/usr/bin/env bash
# Exports the sample for one system, with that system's library already built into ../addon/call_recorder/bin (web needs none):
#   GODOT=<Godot 4.6 editor> bash export.sh macos|windows|linux|web
# The result is build/<system>/. Any ERROR line fails it.
set -euo pipefail
system="${1:?macos, windows, linux or web}"
cd "$(dirname "$0")"
godot="${GODOT:-godot}"
case "$system" in
  macos) target=call-recorder-sample.app ;;
  windows) target=call-recorder-sample.exe ;;
  linux) target=call-recorder-sample.x86_64 ;;
  web) target=index.html ;;
  *) echo "macos, windows, linux or web" >&2; exit 2 ;;
esac
rm -rf addons "build/$system"
mkdir -p addons "build/$system" .godot
touch build/.gdignore # or an earlier export would be packed into this one
cp -R ../addon/call_recorder addons/
# Godot 4.6 crashes on the first import of a project with an extension it has not listed yet.
echo 'res://addons/call_recorder/call_recorder.gdextension' > .godot/extension_list.cfg
log="build/$system.log"
"$godot" --headless --path . --import 2>&1 | tee "$log"
"$godot" --headless --path . --export-release "$system" "build/$system/$target" 2>&1 | tee -a "$log"
if grep -q "ERROR" "$log"; then echo "the export printed an error" >&2; exit 1; fi
test -e "build/$system/$target"
# The web build has no extension: a list of extensions in its pack would make the game print an error at every start.
if [ "$system" = web ] && grep -a -q 'extension_list\.cfg' build/web/index.pck; then
  echo "the web export still holds the .gdextension" >&2
  exit 1
fi
ls -la "build/$system"
