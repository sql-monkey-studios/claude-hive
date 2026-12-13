#!/bin/bash
# Regression test for issue #517: screen-stop.sh and orphans-stop.sh sourced hive-env.sh without setting HOME, so it fell back to
# $HOME/.claude/hive and left the old system's state folder on a real machine, which stopped the daemon (D01). Now (1) lib.sh
# gives every test an empty scratch HOME, and (2) all.sh fails a test that still creates ~/.claude/hive.
#   bash tools/agents/tests/home-sandbox.sh
. "$(dirname "$0")/lib.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/hive-homesbx-test.XXXXXX") || exit 1
hive_test_guard
fails=0
ok() { if [ "$2" = 0 ]; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
REAL=$HOME   # hive_test_guard already moved HOME into $T: compare against that

# 1 hive_test_guard and hive_fixture keep HOME inside the scratch dir, empty
case $HOME in "$T"/*) ok "hive_test_guard puts HOME in the scratch dir" 0;; *) ok "hive_test_guard puts HOME in the scratch dir" 1;; esac
( HOME=/real/home; hive_fixture "$T/fx" && case $HOME in "$T"/*) exit 0;; *) exit 1;; esac ); ok "hive_fixture sandboxes a real HOME" $?
( HOME=/real/home; hive_fixture "$T/fx2" && [ -d "$HOME" ] && [ -z "$(ls -A "$HOME")" ] ); ok "...to an existing, empty dir" $?
# a test that already sets its own HOME inside its scratch dir keeps it
( HOME=$T/mine; mkdir -p "$HOME"; hive_fixture "$T/fx3" && [ "$HOME" = "$T/mine" ] ); ok "a HOME the test set itself is kept" $?

# 2 the scripts the incident hit write under the scratch HOME, not the real one
( unset HIVE_STATE_DIR HIVE_STATE_ROOT HIVE_STUDIO_CACHE; HOME=/nonexistent-real-home-517; hive_fixture "$T/fx4" \
    && export HIVE_ACCOUNT=bob && . "$AG/hive-env.sh" >/dev/null 2>&1; [ ! -e /nonexistent-real-home-517 ] ); ok "hive-env.sh never touches the real HOME" $?

# 3 the runner: a test that creates $HOME/.claude/hive fails, the first one only, and a clean test passes
R=$T/runner; mkdir -p "$R" "$T/realhome"; cp "$(dirname "$0")/all.sh" "$(dirname "$0")/lib.sh" "$R/"
printf '#!/bin/bash\nmkdir -p "$HOME/.claude/hive/_account/bob"\necho "all passed"\n' > "$R/aleak.sh"
printf '#!/bin/bash\necho "all passed"\n' > "$R/zclean.sh"
out=$(HOME=$T/realhome bash "$R/all.sh" 2>&1); rc=$?
[ "$rc" != 0 ]; ok "runner exits non-zero when a test creates ~/.claude/hive" $?
case $out in *"FAIL aleak.sh"*) ok "runner names the offending test" 0;; *) ok "runner names the offending test" 1;; esac
case $out in *"PASS zclean.sh"*) ok "runner does not blame the next test" 0;; *) ok "runner does not blame the next test" 1;; esac
rm -rf "$T/realhome/.claude/hive"
rm "$R/aleak.sh"
out=$(HOME=$T/realhome bash "$R/all.sh" 2>&1); rc=$?
[ "$rc" = 0 ]; ok "runner passes when no test creates it" $?
# a folder that was already there before the run is not blamed
mkdir -p "$T/realhome/.claude/hive"
out=$(HOME=$T/realhome bash "$R/all.sh" 2>&1); rc=$?
[ "$rc" = 0 ]; ok "runner ignores a ~/.claude/hive that existed before the run" $?
[ "$fails" = 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
