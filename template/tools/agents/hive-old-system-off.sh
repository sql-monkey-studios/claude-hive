#!/bin/bash
# Kill switch (claude-hive #336, core spec section 11): exits 0 and prints why when this machine's old hive must stop for
# good, 1 otherwise. The old hive is off when:
#   - ~/.claude-hive/old-system-off exists: `hive install` writes it on a machine that moved to the new Claude Hive, so an
#     old script that is still around (a vendored copy, a launchd job nobody removed) never starts again; or
#   - claude-hive has the tag old-system-off: set on cutover day, so a machine nobody re-installs stops too.
# The tag is looked up at most every HIVE_OFF_CHECK_SECS (600). Once seen, the marker above is written, so every later check
# is a file test with no network. Standalone (no hive-env.sh): the watchdogs and session loops on macOS, Linux and Windows
# (Git Bash) all call it. HIVE_OFF_REMOTE replaces the claude-hive URL (tests).
MARK=$HOME/.claude-hive/old-system-off
[ -f "$MARK" ] && { cat "$MARK"; exit 0; }
STAMP=$HOME/.claude/hive/.old-system-off-checked
now=$(date +%s)
last=$(cat "$STAMP" 2>/dev/null)
case $last in ''|*[!0-9]*) last=0;; esac
[ $(( now - last )) -lt "${HIVE_OFF_CHECK_SECS:-600}" ] && exit 1
mkdir -p "${STAMP%/*}" 2>/dev/null && echo "$now" > "$STAMP"
REMOTE=${HIVE_OFF_REMOTE:-https://github.com/tkneeland/claude-hive.git}
# no `timeout` on macOS: git's own low-speed limit ends a stalled lookup instead
if GIT_TERMINAL_PROMPT=0 GIT_HTTP_LOW_SPEED_LIMIT=1000 GIT_HTTP_LOW_SPEED_TIME=20 \
  git ls-remote --tags "$REMOTE" refs/tags/old-system-off 2>/dev/null | grep -q 'refs/tags/old-system-off$'; then
  mkdir -p "${MARK%/*}" && echo "claude-hive has the tag old-system-off (seen $(date '+%F %T %Z'))" > "$MARK"
  cat "$MARK"
  exit 0
fi
exit 1
