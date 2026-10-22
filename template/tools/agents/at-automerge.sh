#!/bin/bash
# Zero-token auto-integrator: merges any open PR that is MERGEABLE with every CI check passed, then runs INSTALL_CMD
# (if set). Conflicting PRs get one comment asking to rebase. Covers every checkout in REPO_PATHS. Leaves alone:
#   - PRs labelled conflict-risk, unless this account is the current triagemaster
#   - review-blocked PRs (the reviewer found a confirmed correctness or spec issue; rule 12)
# PRIVATE=1: only PRs this account opened, never comments (a desktop notice instead), review-blocked is a local marker.
# REQUIRE_CI=0: a PR with no checks counts as green.
. "$(dirname "$0")/at-env.sh" || exit 1
LOCK=$AT_STATE/automerge.lock
if [ -f "$LOCK" ] && kill -0 "$(cat "$LOCK")" 2>/dev/null; then echo "ALREADY RUNNING"; exit 0; fi
echo $$ > "$LOCK"; trap 'rm -f "$LOCK"' EXIT
MF=$(at_merge_flag)
while true; do
  for rp in $REPO_PATHS; do
    slug=$(at_slug_of "$rp"); [ -n "$slug" ] || slug=$REPO; merged=0
    for P in $(gh pr list --repo "$slug" --state open --base "$MAIN_BRANCH" $(at_pr_author_flag) --json number,isDraft --jq '.[]|select(.isDraft|not)|.number' 2>/dev/null); do
      m=$(gh pr view "$P" --repo "$slug" --json mergeable --jq .mergeable 2>/dev/null)
      if [ "$m" = "CONFLICTING" ]; then
        k=${slug//\//__}-$P
        [ -f "$AT_STATE/stuck-$k" ] || { touch "$AT_STATE/stuck-$k"; echo "$(date '+%F %T') STUCK $slug#$P conflicts with $MAIN_BRANCH"; at_desktop_notify "AT mode" "PR $slug#$P conflicts with $MAIN_BRANCH"; }
        if [ "$PRIVATE" != 1 ]; then
          gh pr view "$P" --repo "$slug" --json comments --jq '.comments[].body' | grep -q "\[INTEGRATOR\]" || \
            gh pr comment "$P" --repo "$slug" --body "[INTEGRATOR] Conflicts with $MAIN_BRANCH. Author: please rebase onto origin/$MAIN_BRANCH and push; it merges automatically once CI is green." >/dev/null
        fi
        continue
      fi
      [ "$m" = "MERGEABLE" ] || continue
      at_review_blocked "$slug" "$P" && continue
      if [ "$PRIVATE" != 1 ] && gh pr view "$P" --repo "$slug" --json labels --jq '.labels[].name' | grep -qx conflict-risk && ! at_is_triagemaster; then continue; fi
      states=$(gh pr checks "$P" --repo "$slug" --json state --jq '.[].state' 2>/dev/null)
      if [ -z "$states" ]; then [ "${REQUIRE_CI:-1}" = 0 ] || continue
      else echo "$states" | grep -qv "SUCCESS\|SKIPPED\|NEUTRAL" && continue; fi
      gh pr merge "$P" --repo "$slug" $MF --delete-branch >/dev/null 2>&1 && { echo "$(date '+%F %T') MERGED $slug#$P"; merged=1; }
    done
    if [ $merged -eq 1 ]; then
      ( cd "$rp" && git checkout -q "$MAIN_BRANCH" 2>/dev/null && git pull -q 2>/dev/null )
      ( cd "$rp" && at_run_install )
    fi
  done
  sleep 180
done
