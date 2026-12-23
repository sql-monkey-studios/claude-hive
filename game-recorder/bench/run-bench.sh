#!/usr/bin/env bash
# macOS: runs every bench mode on both graphics drivers (about 9 minutes) and leaves results.txt and the videos in this folder.
# Leave the window in front. In Terminal: bash run-bench.sh
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
app="$here/call-recorder-bench.app"
xattr -dr com.apple.quarantine "$app" 2>/dev/null
rm -f "$here/results.txt"
rc=0
for driver in opengl3 opengl3_angle; do
  "$app/Contents/MacOS/call-recorder-bench" --rendering-driver "$driver" -- "out=$here" append=1 "$@" || rc=1
done
echo "Done. Send results.txt from $here"
exit $rc
