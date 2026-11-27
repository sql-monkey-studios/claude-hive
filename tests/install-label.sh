#!/bin/bash
# An install PR must carry the hive-install label (claude-hive #136): hive-ship.sh adds it (and creates it) when the branch
# changes tools/agents/MANIFEST, on create and on re-run, and not for an ordinary PR. Usage: bash tests/install-label.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-label.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
mkdir -p "$X/bin"; cat > "$X/bin/gh" <<'GH'
#!/bin/bash
printf '%s\n' "gh $*" >> "$GH_LOG"
case "$1 $2" in
  "api user") echo tester;;
  "pr create") echo "https://github.com/acme/game/pull/7";;
  "pr checks") echo "no checks reported on the 'x' branch";;
  "pr view") case "$*" in *state*) echo MERGED;; *mergeable*) echo MERGEABLE;; esac;;
  "pr list") case "$*" in *--head*) [ -n "${OPEN_PR:-}" ] && echo "$OPEN_PR";; *length*) echo 0;; *) echo 7;; esac;;
esac; exit 0
GH
printf '#!/bin/bash\ncat >/dev/null; exit 0\n' > "$X/bin/curl"; chmod +x "$X/bin/gh" "$X/bin/curl"
export PATH="$X/bin:$PATH" GH_LOG="$X/gh.log" HOME="$X/home" HIVE_ACCOUNT=tester; mkdir -p "$HOME"; : > "$GH_LOG"
G=$X/game; git init -q --bare "$X/game.git"; git init -q -b main "$G"
git -C "$G" config user.email t@t; git -C "$G" config user.name t
git -C "$G" remote add origin "$X/game.git"; echo x > "$G/f"; git -C "$G" add f; git -C "$G" commit -qm init
bash "$HERE/install.sh" "$G" >/dev/null 2>&1 || bad "install.sh"
cp "$G/tools/agents/accounts/example-triagemaster.conf" "$G/tools/agents/accounts/tester.conf"
printf '%s\n' REPO=acme/game MAIN_BRANCH=main REQUIRE_CI=0 REQUIRE_REVIEW_PASS=0 >> "$G/hive.conf"
git -C "$G" add -A; git -C "$G" commit -qm "hive v1"; git -C "$G" push -q origin main
ship() { # <id> <extra MANIFEST edit 0|1>
  git -C "$G" worktree add -q -b "feat/issue-$1-x" "$G/.claude/worktrees/$1/game" main
  ( cd "$G/.claude/worktrees/$1/game" && echo y > "g$1" && { [ "$2" = 1 ] && echo "# v2" >> tools/agents/MANIFEST; true; } \
    && git add -A && git commit -qm c )
  ( cd "$G/.claude/worktrees/$1/game" && bash tools/agents/hive-ship.sh "$1" "T" "S" game >"$X/ship$1.out" 2>&1 )
}
: > "$GH_LOG"; ship 1 1
tr "\n" " " < "$GH_LOG" | grep -q 'gh pr create .*--label hive-install' && ok "install PR is created with --label hive-install" || { bad "no label on create"; cat "$GH_LOG" "$X/ship1.out"; }
grep -q '^gh label create hive-install' "$GH_LOG" && ok "the label is created if missing" || bad "label not created"
: > "$GH_LOG"; ship 2 0
grep -q '^gh pr create' "$GH_LOG" && ! grep -q 'hive-install' "$GH_LOG" && ok "an ordinary PR gets no hive-install label" || bad "ordinary PR labelled"
: > "$GH_LOG"; OPEN_PR=9 ship 3 1
grep -q 'pr edit 9 .*--add-label hive-install' "$GH_LOG" && ok "a re-run adds the label to the open install PR" || { bad "no label on re-run"; cat "$GH_LOG"; }
echo; [ $fail = 0 ] && echo "install-label: all passed" || { echo "install-label: FAILED"; exit 1; }
