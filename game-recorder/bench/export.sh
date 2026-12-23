#!/usr/bin/env bash
# Exports the bench for one system, with the library already built into ../addon/call_recorder/bin:
#   GODOT=<Godot 4.6 editor> bash export.sh macos|windows
# The result is build/<system>/, ready to hand to somebody.
set -euo pipefail
system="${1:?macos or windows}"
cd "$(dirname "$0")"
godot="${GODOT:-godot}"
rm -rf addons "build/$system"
mkdir -p addons "build/$system"
touch build/.gdignore # or an earlier export would be packed into this one
cp -R ../addon/call_recorder addons/
case "$system" in
  macos) target=call-recorder-bench.app; run=run-bench.sh ;;
  windows) target=call-recorder-bench.exe; run=run-bench.bat ;;
  *) echo "macos or windows" >&2; exit 2 ;;
esac
# Godot 4.6 crashes on the first import of a project with an extension it has not listed yet.
mkdir -p .godot
echo 'res://addons/call_recorder/call_recorder.gdextension' > .godot/extension_list.cfg
"$godot" --headless --path . --import
log="build/$system.log"
"$godot" --headless --path . --export-release "$system" "build/$system/$target" 2>&1 | tee "$log"
if grep -q "ERROR" "$log"; then echo "the export printed an error" >&2; exit 1; fi
test -e "build/$system/$target"
cp "$run" README.txt "build/$system/"
ls -la "build/$system"
