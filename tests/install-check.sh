#!/bin/bash
# install.sh --check lists the template files a repo lacks, so a hand-ported or partial copy can't silently drop the
# background session (issue #8). Read-only. Usage: bash tests/install-check.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-check.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home" HIVE_INSTALL_NO_WATCHDOG=1; mkdir -p "$HOME"   # never register this machine's real watchdog tasks
I=$HERE/install.sh
G=$X/game; git init -q -b main "$G"; git -C "$G" remote add origin https://github.com/acme/game.git
bash "$I" "$G" > "$X/out" 2>&1 || { cat "$X/out"; bad "install.sh failed"; }

out=$(bash "$I" --check "$G"); rc=$?
[ $rc = 0 ] && ok "a fresh install has nothing missing (exit 0)" || bad "fresh install exit $rc: $out"
echo "$out" | grep -q 'has every claude-hive file' && ok "says so" || bad "no all-present line: $out"

rm -f "$G"/tools/agents/accounts/example-*.conf
bash "$I" --check "$G" >/dev/null; [ $? = 0 ] && ok "accounts/ is the team's, never required" || bad "accounts/ files reported missing"

rm "$G/tools/agents/hive-keepalive.sh" "$G/tools/agents/hive-ask.sh" "$G/docs/agents/hive.md"
out=$(bash "$I" --check "$G"); rc=$?
[ $rc = 1 ] && ok "missing files are exit 1" || bad "missing files exit $rc"
echo "$out" | grep -q '^missing  tools/agents/hive-keepalive.sh .*background session' && ok "flags the missing keepalive as the background session" || bad "keepalive not flagged: $out"
echo "$out" | grep -q 'closing the terminal would stop AT work' && ok "warns that the terminal can't be closed" || bad "no background-session warning: $out"
echo "$out" | grep -qx 'missing  tools/agents/hive-ask.sh' && ok "lists an ordinary missing script, unflagged" || bad "hive-ask.sh not listed plainly: $out"
echo "$out" | grep -qx 'missing  docs/agents/hive.md' && ok "lists a missing hive rule doc" || bad "hive.md not listed: $out"
echo "$out" | grep -q '3 file(s) missing' && ok "counts what is missing" || bad "wrong count: $out"
[ ! -e "$G/tools/agents/hive-keepalive.sh" ] && ok "read-only: nothing restored" || bad "--check wrote files"

rm "$G/tools/agents/hive-at-headless.sh"; echo "keep" > "$G/tools/agents/hive-ask.sh"; mkdir -p "$G/docs/agents"; cp "$HERE/template/docs/agents/hive.md" "$G/docs/agents/"
rm -f "$G/tools/agents/hive-keepalive.sh"; cp "$HERE/template/tools/agents/hive-keepalive.sh" "$G/tools/agents/"
out=$(bash "$I" --check "$G"); rc=$?
[ $rc = 1 ] && echo "$out" | grep -q 'hive-at-headless.sh .*background session' && ok "the headless session counts as the background session" || bad "headless session not flagged: $out"
echo "$out" | grep -q 'hive-ask.sh' && bad "an edited file is drift, not missing" || ok "an edited file is not reported (hive-drift.sh's job)"

E=$X/empty; mkdir -p "$E"
bash "$I" --check "$E" >/dev/null; [ $? = 1 ] && ok "a repo with no hive is exit 1" || bad "empty target exit"
[ ! -e "$E/tools" ] && ok "and nothing is created there" || bad "--check created tools/ in the target"
bash "$I" --check >/dev/null 2>&1; [ $? = 2 ] && ok "no target is exit 2" || bad "usage exit"
bash "$I" --check "$X/nope" >/dev/null 2>&1; [ $? = 2 ] && ok "a missing dir is exit 2" || bad "missing dir exit"
[ $fail = 0 ] && echo "install-check: all passed" || { echo "install-check: FAILED"; exit 1; }
