#!/usr/bin/env bash
# Offline tests of the call recorder's GDScript in headless Godot: a fake native recorder, a fake transport, and a fake hub on
# 127.0.0.1 for the real uploader. No library is needed: the .gdextension is not copied into the test project.
#   GODOT=<Godot 4.6> bash game-recorder/tests/run.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
godot="${GODOT:-godot}"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/call-recorder-tests.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/project/addons/call_recorder"
cp "$here/project.godot" "$here"/*.gd "$tmp/project/"
cp "$here"/../addon/call_recorder/*.gd "$tmp/project/addons/call_recorder/"

log="$tmp/run.log"
rc=0
# --quit-after is the backstop for a test that never returns (bash 3.2 has no timeout command).
CALL_RECORDER_TEST_DIR="$tmp/work" "$godot" --headless --path "$tmp/project" --quit-after 60000 --script res://run.gd >"$log" 2>&1 || rc=$?
cat "$log"

failed=0
if [ "$rc" -ne 0 ]; then echo "FAIL Godot exited with $rc"; failed=1; fi
if grep -E "SCRIPT ERROR|Parse Error" "$log" >/dev/null; then echo "FAIL a script error was printed"; failed=1; fi
if ! grep -q "^CHECKS PASSED" "$log"; then echo "FAIL the tests did not finish"; failed=1; fi
# The call code and the session ids must never reach the log, whether the addon or Godot wrote the line.
if grep -E "QZX7K9|session=|[0-9a-f]{32}" "$log" >/dev/null; then echo "FAIL the log holds a call code or a session id"; failed=1; fi
exit "$failed"
