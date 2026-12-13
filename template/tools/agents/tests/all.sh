#!/bin/bash
# Runs every offline test in this folder (no network). Exit 0 only when all pass.   bash tools/agents/tests/all.sh
# Leak check (issue #243): every test runs with TMPDIR set to a per-run dir (hive-allrun.XXXXXX), so every fixture a test makes,
# whatever its name, lives under it. After each test, any process whose command line names THIS run's dir fails the test and is
# killed. Processes of other runs (another worktree's all.sh, a test run by hand) are never touched: their dirs are not ours.
d=$(cd "$(dirname "$0")" && pwd); bad=""
. "$d/lib.sh"
RUN=$(mktemp -d "${TMPDIR:-/tmp}/hive-allrun.XXXXXX") || exit 1
RUN_NAME=${RUN##*/}
trap 'hive_sweep "$RUN_NAME" >/dev/null; rm -rf "$RUN"' EXIT
export TMPDIR=$RUN
# the old hive's kill switch (hive-old-system-off.sh) looks up a claude-hive tag: offline here, a remote that does not exist
export HIVE_OFF_REMOTE=$RUN/no-claude-hive.git
# Home guard (issue #517): no test may create the old system's state folder ~/.claude/hive on the machine running the tests (the
# daemon refuses to run beside it, D01). lib.sh gives every test a scratch HOME; this fails a test that still reaches the real one.
# Only a folder that was absent before the run counts, and it is reported once (the first test to see it).
real_home=${HIVE_REAL_HOME:-${HOME:-}}; had_hive=0; [ -n "$real_home" ] && [ -e "$real_home/.claude/hive" ] && had_hive=1
for t in "$d"/*.sh; do
  case ${t##*/} in all.sh|lib.sh) continue;; esac
  if out=$(bash "$t" 2>&1); then ok=1; else ok=0; fi
  leaked=$(hive_pids_grep F "$RUN_NAME" | tr '\n' ' ')
  if [ -n "${leaked// /}" ]; then
    hive_sweep "$RUN_NAME" >/dev/null
    out="$out
FAIL leaked fixture processes (pids $leaked) outlived ${t##*/}"; ok=0
  fi
  if [ "$had_hive" = 0 ] && [ -n "$real_home" ] && [ -e "$real_home/.claude/hive" ]; then
    had_hive=1
    out="$out
FAIL ${t##*/} created $real_home/.claude/hive (the old system's state folder); a test must keep HOME in its scratch dir (issue #517)"; ok=0
  fi
  if [ "$ok" = 1 ]; then echo "PASS ${t##*/}: $(printf '%s\n' "$out" | tail -n 1)"
  else echo "FAIL ${t##*/}"; printf '%s\n' "$out" | grep -E 'FAIL|failed' | sed 's/^/    /'; bad="$bad ${t##*/}"; fi
done
[ -z "$bad" ] && echo "all tests passed" || { echo "failed:$bad"; exit 1; }
