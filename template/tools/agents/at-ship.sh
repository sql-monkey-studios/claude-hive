#!/bin/bash
# Usage: at-ship.sh <issue|local-id> "<title>" "<summary body>" [repo-name]
# Merges the main branch into the ticket's worktree branch (WORKTREE_ROOT/<ticket>/<repo-name>, "/" in a local id becomes
# "-"), runs TEST_CMD and the fresh-clone boot check (BOOT_CHECK_CMD) if configured, pushes, opens the PR against
# MAIN_BRANCH, waits for CI, merges (MERGE_METHOD) and runs INSTALL_CMD. repo-name defaults to REPO's name, or the only
# REPO_PATHS entry. Opens but does not merge a conflict-risk PR unless this account is the current triagemaster.
# Optional CONFLICT_RESOLVER_CMD (conf) is run in the worktree on a merge conflict; if unmerged files remain afterwards the
# script stops with exit 2 and a human or agent resolves them. REQUIRE_CI=0: a PR with no checks counts as green.
# PRIVATE=1: the PR body is just the summary (no "Closes #", no Resource Usage), and no labels are read or written.
. "$(dirname "$0")/at-env.sh" || exit 1
. "$(dirname "$0")/at-rate.sh" 2>/dev/null
[ $# -ge 3 ] || { sed -n '2,3p' "$0"; exit 2; }
i=$1; t=$2; b=$3
name=${4:-}; [ -z "$name" ] && { if [ -n "${REPO:-}" ]; then name=${REPO#*/}; else set -- $REPO_PATHS; [ $# -eq 1 ] && name=$(basename "$1"); fi; }
[ -n "$name" ] || { echo "at-ship: several REPO_PATHS; pass the repo name as the 4th argument"; exit 2; }
W=${WORKTREE_ROOT:-$ROOT/.claude/worktrees}/${i//\//-}/$name
cd "$W" || { echo "no worktree at $W"; exit 1; }
slug=$(at_slug_of "$W"); [ -n "$slug" ] || slug=$REPO
checkout=""; for rp in $REPO_PATHS; do [ "$(basename "$rp")" = "$name" ] && checkout=$rp; done; checkout=${checkout:-$ROOT}
git fetch -q
if ! git merge -q "origin/$MAIN_BRANCH" >/dev/null 2>&1; then
  [ -n "${CONFLICT_RESOLVER_CMD:-}" ] && bash -c "$CONFLICT_RESOLVER_CMD" >/dev/null 2>&1
  u=$(git diff --name-only --diff-filter=U)
  if [ -n "$u" ]; then echo "CONFLICT $i: needs a human or agent merge: $(echo $u | tr '\n' ' ')"; exit 2; fi
  git add -A && git commit -qm "merge: $MAIN_BRANCH into $i" || exit 2
fi
if ! at_run_tests; then echo "TESTS FAILED $i (TEST_CMD)"; exit 1; fi
if ! at_fresh_clone_check; then echo "BOOT CHECK FAILED $i (BOOT_CHECK_CMD in a fresh clone)"; exit 1; fi
bash "$AT_DIR/at-msg-leakcheck.sh" "$PWD" || { echo "ABORT: channel topic would be pushed"; exit 1; }
git push -qu origin HEAD 2>&1 | grep -v remote
if [ "$PRIVATE" = 1 ]; then
  body="$b

🤖 Generated with [Claude Code](https://claude.com/claude-code)"
else
  S=$AT_STATE/usage-snapshot.json
  p5=$(jq -r '.rate_limits.five_hour.used_percentage // "?"' "$S" 2>/dev/null); p7=$(jq -r '.rate_limits.seven_day.used_percentage // "?"' "$S" 2>/dev/null)
  r5=$(at_fmt "$(jq -r '.rate_limits.five_hour.resets_at // 0' "$S" 2>/dev/null)" "+%a %b %-d, %-I:%M %p $TZ_LABEL")
  r7=$(at_fmt "$(jq -r '.rate_limits.seven_day.resets_at // 0' "$S" 2>/dev/null)" "+%a %b %-d, %-I:%M %p $TZ_LABEL")
  rate=${AT_RATE:-unknown}; week=${AT_WEEK:-unknown}
  body="Closes #$i.

$b

## Resource Usage
- *5-hour rate:* $rate
- *Weekly projection:* $week
- *5-hour window resets:* $r5 (${p5}% used)
- *Weekly window resets:* $r7 (${p7}% used)

🤖 Generated with [Claude Code](https://claude.com/claude-code)"
fi
pr=$(gh pr create -R "$slug" --base "$MAIN_BRANCH" --title "$t" --body "$body" | tail -1); n=${pr##*/}; echo "PR $pr"
if [ "$PRIVATE" != 1 ] && gh pr view "$n" -R "$slug" --json labels -q '.labels[].name' | grep -qx conflict-risk && ! at_is_triagemaster; then echo "CONFLICT-RISK PR $n opened; only the triagemaster ($(at_triagemaster)) merges it. Not merging."; exit 0; fi
sleep 20; k=0
until s=$(gh pr checks "$n" -R "$slug" 2>&1); ! echo "$s" | grep -qE "pending|no checks"; do
  [ "${REQUIRE_CI:-1}" = 0 ] && echo "$s" | grep -q "no checks" && break
  k=$((k+1)); [ $k -gt 60 ] && { echo "CI TIMEOUT $n (conflict?)"; exit 1; }; sleep 30
done
if echo "$s" | grep -qE "[[:space:]]fail[[:space:]]"; then echo "CI FAILED $n"; echo "$s" | grep -E "[[:space:]]fail[[:space:]]"; exit 1; fi
if at_review_blocked "$slug" "$n"; then echo "REVIEW-BLOCKED $n: a confirmed reviewer finding must be fixed first. Not merging."; exit 1; fi
echo "$s" | grep -v pass
gh pr merge "$n" -R "$slug" "$(at_merge_flag)" --delete-branch 2>&1 | tail -1; st=$(gh pr view "$n" -R "$slug" --json state -q .state); echo "$n $st"; [ "$st" = MERGED ] || { echo "MERGE FAILED $n"; exit 1; }
cd "$checkout" && git pull -q; at_run_install 2>&1 | tail -1; exit 0
