#!/bin/bash
# Usage: at-ship.sh <issue> "<title>" "<summary body>"
# Merges the main branch into the issue's worktree branch (.claude/worktrees/<issue>/<repo-name>), runs TEST_CMD and the
# fresh-clone boot check (BOOT_CHECK_CMD) if configured, pushes, opens the PR with a Resource Usage section, waits for
# CI, merges (MERGE_METHOD) and runs INSTALL_CMD. Opens but does not merge a conflict-risk PR unless this account is the
# current triagemaster. Optional CONFLICT_RESOLVER_CMD (conf) is run in the worktree on a merge conflict; if unmerged
# files remain afterwards the script stops with exit 2 and a human or agent resolves them.
. "$(dirname "$0")/at-env.sh" || exit 1
. "$(dirname "$0")/at-rate.sh" 2>/dev/null
[ $# -ge 3 ] || { sed -n '2,3p' "$0"; exit 2; }
i=$1; t=$2; b=$3; R=$ROOT; W=${WORKTREE_ROOT:-$R/.claude/worktrees}/$i/${REPO#*/}
cd "$W" || { echo "no worktree at $W"; exit 1; }
git fetch -q
if ! git merge -q "origin/$MAIN_BRANCH" >/dev/null 2>&1; then
  [ -n "${CONFLICT_RESOLVER_CMD:-}" ] && bash -c "$CONFLICT_RESOLVER_CMD" >/dev/null 2>&1
  u=$(git diff --name-only --diff-filter=U)
  if [ -n "$u" ]; then echo "CONFLICT $i: needs a human or agent merge: $(echo $u | tr '\n' ' ')"; exit 2; fi
  git add -A && git commit -qm "merge: $MAIN_BRANCH into #$i" || exit 2
fi
if ! at_run_tests; then echo "TESTS FAILED $i (TEST_CMD)"; exit 1; fi
if ! at_fresh_clone_check; then echo "BOOT CHECK FAILED $i (BOOT_CHECK_CMD in a fresh clone)"; exit 1; fi
git push -qu origin HEAD 2>&1 | grep -v remote
S=$AT_STATE/usage-snapshot.json
p5=$(jq -r '.rate_limits.five_hour.used_percentage // "?"' "$S" 2>/dev/null); p7=$(jq -r '.rate_limits.seven_day.used_percentage // "?"' "$S" 2>/dev/null)
r5=$(at_fmt "$(jq -r '.rate_limits.five_hour.resets_at // 0' "$S" 2>/dev/null)" "+%a %b %-d, %-I:%M %p $TZ_LABEL")
r7=$(at_fmt "$(jq -r '.rate_limits.seven_day.resets_at // 0' "$S" 2>/dev/null)" "+%a %b %-d, %-I:%M %p $TZ_LABEL")
rate=${AT_RATE:-unknown}; week=${AT_WEEK:-unknown}
pr=$(gh pr create --title "$t" --body "Closes #$i.

$b

## Resource Usage
- *5-hour rate:* $rate
- *Weekly projection:* $week
- *5-hour window resets:* $r5 (${p5}% used)
- *Weekly window resets:* $r7 (${p7}% used)

🤖 Generated with [Claude Code](https://claude.com/claude-code)" | tail -1); n=${pr##*/}; echo "PR $pr"
if gh pr view "$n" --json labels -q '.labels[].name' | grep -qx conflict-risk && ! at_is_triagemaster; then echo "CONFLICT-RISK PR $n opened; only the triagemaster ($(at_triagemaster)) merges it. Not merging."; exit 0; fi
sleep 20; k=0; until s=$(gh pr checks "$n" 2>&1); ! echo "$s" | grep -qE "pending|no checks"; do k=$((k+1)); [ $k -gt 60 ] && { echo "CI TIMEOUT $n (conflict?)"; exit 1; }; sleep 30; done
if gh pr checks "$n" 2>&1 | grep -qE "[[:space:]]fail[[:space:]]"; then echo "CI FAILED $n"; gh pr checks "$n" | grep -E "[[:space:]]fail[[:space:]]"; exit 1; fi
if gh pr view "$n" --json labels -q '.labels[].name' | grep -qx review-blocked; then echo "REVIEW-BLOCKED $n: a confirmed reviewer finding must be fixed first. Not merging."; exit 1; fi
echo "$s" | grep -v pass
gh pr merge "$n" "$(at_merge_flag)" --delete-branch 2>&1 | tail -1; st=$(gh pr view "$n" --json state -q .state); echo "$n $st"; [ "$st" = MERGED ] || { echo "MERGE FAILED $n"; exit 1; }
cd "$R" && git pull -q; at_run_install 2>&1 | tail -1; exit 0
