#!/bin/bash
# Zero-token auto-integrator: merges any open PR that is MERGEABLE with every CI check passed, then runs INSTALL_CMD
# (if set). Conflicting PRs get one comment asking to rebase. Leaves alone:
#   - PRs labelled conflict-risk, unless this account is the current triagemaster
#   - PRs labelled review-blocked (the reviewer found a confirmed correctness or spec issue; rule 12)
. "$(dirname "$0")/at-env.sh" || exit 1
LOCK=$AT_STATE/automerge.lock
if [ -f "$LOCK" ] && kill -0 "$(cat "$LOCK")" 2>/dev/null; then echo "ALREADY RUNNING"; exit 0; fi
echo $$ > "$LOCK"; trap 'rm -f "$LOCK"' EXIT
cd "$ROOT" || exit 1
MF=$(at_merge_flag)
while true; do
  merged=0
  for P in $(gh pr list --repo "$REPO" --state open --json number,isDraft --jq '.[]|select(.isDraft|not)|.number' 2>/dev/null); do
    m=$(gh pr view "$P" --repo "$REPO" --json mergeable --jq .mergeable 2>/dev/null)
    if [ "$m" = "CONFLICTING" ]; then
      [ -f "$AT_STATE/stuck-$P" ] || { touch "$AT_STATE/stuck-$P"; echo "$(date '+%F %T') STUCK $P conflicts with $MAIN_BRANCH"; at_desktop_notify "AT mode" "PR #$P conflicts with $MAIN_BRANCH"; }
      gh pr view "$P" --repo "$REPO" --json comments --jq '.comments[].body' | grep -q "\[INTEGRATOR\]" || \
        gh pr comment "$P" --repo "$REPO" --body "[INTEGRATOR] Conflicts with $MAIN_BRANCH. Author: please rebase onto origin/$MAIN_BRANCH and push; it merges automatically once CI is green." >/dev/null
      continue
    fi
    [ "$m" = "MERGEABLE" ] || continue
    labels=$(gh pr view "$P" --repo "$REPO" --json labels --jq '.labels[].name')
    echo "$labels" | grep -qx review-blocked && continue
    if echo "$labels" | grep -qx conflict-risk && ! at_is_triagemaster; then continue; fi
    states=$(gh pr checks "$P" --repo "$REPO" --json state --jq '.[].state' 2>/dev/null)
    [ -n "$states" ] || continue
    echo "$states" | grep -qv "SUCCESS\|SKIPPED\|NEUTRAL" && continue
    gh pr merge "$P" --repo "$REPO" $MF --delete-branch >/dev/null 2>&1 && { echo "$(date '+%F %T') MERGED $P"; merged=1; }
  done
  if [ $merged -eq 1 ]; then
    git checkout -q "$MAIN_BRANCH" 2>/dev/null; git pull -q 2>/dev/null
    at_run_install
  fi
  sleep 180
done
