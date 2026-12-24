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
  "label create") [ -n "${LABEL_FAIL:-}" ] && exit 1;;
  "pr edit") [ -n "${EDIT_FAIL:-}" ] && case "$*" in *label*) exit 1;; esac;;
  "pr create") args=("$@"); o=""; for ((k=0;k<${#args[@]};k++)); do case "${args[$k]}" in --label) o="$o --label ${args[$((k+1))]}";; esac; done; echo "create:$o" >> "$GH_LOG.create"; echo "https://github.com/acme/game/pull/7";;
  "pr checks") echo "no checks reported on the 'x' branch";;
  "pr view") case "$*" in *labels*) echo "${PR_LABELS:-}";; *state*) echo MERGED;; *mergeable*) echo MERGEABLE;; esac;;
  "pr list") case "$*" in *--head*) [ -n "${OPEN_PR:-}" ] && echo "$OPEN_PR";; *length*) echo 0;; *) echo 7;; esac;;
esac; exit 0
GH
printf '#!/bin/bash\ncat >/dev/null; exit 0\n' > "$X/bin/curl"; chmod +x "$X/bin/gh" "$X/bin/curl"
export PATH="$X/bin:$PATH" GH_LOG="$X/gh.log" HOME="$X/home" HIVE_ACCOUNT=tester HIVE_INSTALL_NO_WATCHDOG=1; mkdir -p "$HOME"; : > "$GH_LOG"
G=$X/game; git init -q --bare "$X/game.git"; git init -q -b main "$G"
git -C "$G" config user.email t@t; git -C "$G" config user.name t
git -C "$G" remote add origin "$X/game.git"; echo x > "$G/f"; git -C "$G" add f; git -C "$G" commit -qm init
bash "$HERE/install.sh" "$G" >/dev/null 2>&1 || bad "install.sh"
cp "$G/tools/agents/accounts/example-triagemaster.conf" "$G/tools/agents/accounts/tester.conf"
printf '%s\n' REPO=acme/game MAIN_BRANCH=main REQUIRE_CI=0 REQUIRE_REVIEW_PASS=0 >> "$G/hive.conf"
git -C "$G" add -A; git -C "$G" commit -qm "hive v1"; git -C "$G" push -q origin main
ship() { # <id> <mode: 0 ordinary, 1 install, 2 install + hand-edited hive file, 3 install + drift that only the labeller sees>
  git -C "$G" worktree add -q -b "feat/issue-$1-x" "$G/.claude/worktrees/$1/game" main
  ( cd "$G/.claude/worktrees/$1/game" && echo y > "g$1" && { [ "$2" != 0 ] && echo "# v2" >> tools/agents/MANIFEST; true; } \
    && { [ "$2" = 2 ] && echo "# local hack" >> tools/agents/hive-msg.sh; true; } && git add -A && git commit -qm c )
  if [ "$2" = 3 ]; then # first hive-drift call (ship's own guard) passes, the second (the labeller's) reports a hand edit
    printf '#!/bin/bash\nn=$(cat "%s/n" 2>/dev/null || echo 0); echo $((n+1)) > "%s/n"\n[ "$n" = 0 ] && exit 0\necho "  changed  tools/agents/hive-msg.sh"; exit 1\n' "$X" "$X" > "$G/.claude/worktrees/$1/game/tools/agents/hive-drift.sh"
    rm -f "$X/n"
  fi
  : > "$GH_LOG"; : > "$GH_LOG.create"
  ( cd "$G/.claude/worktrees/$1/game" && bash "$PWD/tools/agents/hive-ship.sh" "$1" "T" "S" game >"$X/ship$1.out" 2>&1 )
}
has() { grep -q -- "$1" "$2"; }
ship 1 1
has '--label hive-install' "$GH_LOG.create" && ok "install PR is created with --label hive-install" || { bad "no label on create"; cat "$GH_LOG.create" "$X/ship1.out"; }
has '^gh label create hive-install' "$GH_LOG" && ok "the label is created if missing" || bad "label not created"
ship 2 0
has 'create:$' "$GH_LOG.create" && ! has 'label create\|add-label\|remove-label' "$GH_LOG" && ok "an ordinary PR is created without --label or any label call" || { bad "ordinary PR labelled"; cat "$GH_LOG.create"; }
LABEL_FAIL=1 ship 3 1
has 'create:$' "$GH_LOG.create" && has 'pr edit 7 .*--add-label hive-install' "$GH_LOG" && has '^PR ' "$X/ship3.out" && has 'WARN 3: could not create' "$X/ship3.out" \
  && ok "label create fails: PR still opens, label added after, WARN" || { bad "label-create failure aborted or skipped"; cat "$X/ship3.out"; }
LABEL_FAIL=1 EDIT_FAIL=1 ship 4 1
has '^PR ' "$X/ship4.out" && has 'WARN 4: could not add' "$X/ship4.out" && ok "label can never be set: PR opens, WARN" || { bad "label failure must only WARN"; cat "$X/ship4.out"; }
ship 5 2
! has 'create:' "$GH_LOG.create" && ! has 'label create\|add-label\|remove-label' "$GH_LOG" && has 'ABORT 5: edits hive files' "$X/ship5.out" \
  && ok "hand-edited hive file: ship refuses before any PR or label" || { bad "hand edit reached a PR"; cat "$X/ship5.out"; }
ship 9 3
has 'create:$' "$GH_LOG.create" && ! has 'label create\|add-label\|remove-label' "$GH_LOG" && has 'WARN 9: .*hand-edited' "$X/ship9.out" && has '^PR ' "$X/ship9.out" \
  && ok "MANIFEST changed but hive files do not match it: PR opens with no label, WARN" || { bad "non-matching install got the label"; cat "$GH_LOG.create" "$GH_LOG" "$X/ship9.out"; }
OPEN_PR=9 ship 6 1
has 'pr edit 9 .*--add-label hive-install' "$GH_LOG" && ok "a re-run adds the label to the open install PR" || { bad "no label on re-run"; cat "$GH_LOG"; }
OPEN_PR=9 PR_LABELS=hive-install ship 7 0
has 'pr edit 9 .*--remove-label hive-install' "$GH_LOG" && ok "a re-run removes the label once it is no longer an install" || { bad "label not removed"; cat "$GH_LOG"; }
OPEN_PR=9 PR_LABELS=bug ship 8 0
! grep '^gh pr edit' "$GH_LOG" | grep -qE -e "add-label|remove-label" && ok "a re-run of an ordinary PR leaves labels alone" || bad "ordinary re-run touched labels"
echo; [ $fail = 0 ] && echo "install-label: all passed" || { echo "install-label: FAILED"; exit 1; }
