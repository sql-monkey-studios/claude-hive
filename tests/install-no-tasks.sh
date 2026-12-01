#!/bin/bash
# #262: install.sh must not generate/register the account's watchdog (on Windows: the real scheduled tasks) for a target
# that is a linked git worktree or sits under the temp dir (test fixtures); HIVE_INSTALL_FORCE_WATCHDOG=1 overrides and
# HIVE_INSTALL_NO_WATCHDOG=1 forces a skip. Never touches real tasks: HIVE_WATCHDOG_OS=Linux makes hive-install-watchdog.sh
# write launchers under a scratch HOME instead of calling schtasks, and those files are the evidence it ran.
# Usage: bash tests/install-no-tasks.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-notasks.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home" HIVE_ACCOUNT=zoe HIVE_WATCHDOG_OS=Linux; mkdir -p "$HOME"
unset HIVE_INSTALL_NO_WATCHDOG HIVE_INSTALL_FORCE_WATCHDOG
launchers() { ls "$HOME/.claude/hive/" 2>/dev/null | grep -c '^hive-\(watchdog\|start\)-'; }
mkrepo() { git init -q -b main "$1"; git -C "$1" config user.email t@t; git -C "$1" config user.name t
  git -C "$1" remote add origin https://github.com/acme/game.git; echo x > "$1/f"; git -C "$1" add f; git -C "$1" commit -qm init; }

# (a) a fixture under the temp dir
mkrepo "$X/game"
bash "$HERE/install.sh" "$X/game" > "$X/a.out" 2>&1 || { cat "$X/a.out"; bad "install.sh failed (fixture)"; }
[ "$(launchers)" = 0 ] && grep -q 'skipped the watchdog.*under the temp dir' "$X/a.out" \
  && ok "a fixture under TMPDIR: no watchdog generated, skip note printed" || { bad "fixture was registered"; cat "$X/a.out"; }
grep -q 'hive-install-watchdog.sh' "$X/a.out" && ok "the skip note names the manual command" || bad "no manual command in the note"

# (b) a linked worktree (checked while TMPDIR points elsewhere, so only the worktree rule can be the reason)
mkdir -p "$X/elsewhere"; git -C "$X/game" worktree add -q -b wt "$X/wt"
TMPDIR="$X/elsewhere" TEMP="$X/elsewhere" TMP="$X/elsewhere" bash "$HERE/install.sh" "$X/wt" > "$X/b.out" 2>&1 || { cat "$X/b.out"; bad "install.sh failed (worktree)"; }
[ "$(launchers)" = 0 ] && grep -q 'skipped the watchdog.*linked git worktree' "$X/b.out" \
  && ok "a linked worktree: no watchdog generated, skip note printed" || { bad "worktree was registered"; cat "$X/b.out"; }

# (c) HIVE_INSTALL_NO_WATCHDOG=1 skips; HIVE_INSTALL_FORCE_WATCHDOG=1 runs it for the same fixture
mkrepo "$X/g2"; echo REPO=acme/game > "$X/g2/hive.conf"
HIVE_INSTALL_NO_WATCHDOG=1 bash "$HERE/install.sh" "$X/g2" > "$X/c.out" 2>&1
[ "$(launchers)" = 0 ] && ok "HIVE_INSTALL_NO_WATCHDOG=1 skips" || bad "NO_WATCHDOG ignored"
HIVE_INSTALL_FORCE_WATCHDOG=1 bash "$HERE/install.sh" "$X/g2" > "$X/d.out" 2>&1
[ "$(launchers)" = 2 ] && ok "HIVE_INSTALL_FORCE_WATCHDOG=1 still generates it (the guard is not a no-op)" || { bad "FORCE did not generate"; cat "$X/d.out"; }
echo; [ $fail = 0 ] && echo "install-no-tasks: all passed" || { echo "install-no-tasks: FAILED"; exit 1; }
