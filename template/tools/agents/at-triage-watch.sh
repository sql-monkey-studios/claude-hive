#!/bin/bash
# Zero-token triage watcher. Polls GitHub every 10 min and exits with one line only when something needs
# Claude's judgement; Claude acts, then restarts it. Merging green PRs is at-automerge.sh.
#   UNTRIAGED <n...>   (triagemaster only) open issue missing a p1/p2/p3 label or an assignee
#   MYTICKET <n>       ready-for-agent ticket assigned to this account and no worktree in progress
#   FEATURES? PR <n>   (triagemaster only, needs FEATURE_DOC + FEATURE_PATHS) PR touches those paths without FEATURE_DOC (once per PR)
#   PEER_BEACON <h>    a peer account's usage beacon became fresh (once)
#   IDLE_SLOTS <n>/<min>  hourly: fewer active work packages than the mode's minimum (day DAY_MIN_AGENTS,
#                      night the low end of NIGHT_PREFERRED_AGENTS); skipped when the weekly budget says stop
#   PEER_QUEUE_LOW <n> <peer>  (triagemaster only) hourly: a peer has fewer than PEER_QUEUE_MIN ready dev tickets; Claude files and assigns more
. "$(dirname "$0")/at-env.sh" || exit 1
SEEN=$AT_STATE/.triage-seen; touch "$SEEN"
SKIP_NUMS="$BEACON_ISSUE $DECISIONS_ISSUE $META_TICKETS"   # never untriaged work, never a dev queue
while true; do
  issues=$(gh api "repos/$REPO/issues?state=open&per_page=100" 2>/dev/null)
  if [ -n "$issues" ]; then
    if at_is_triagemaster; then
      u=$(echo "$issues" | jq -r --arg skip "$SKIP_NUMS" '($skip|split(" ")|map(select(length>0)|tonumber)) as $s | .[] | select(.pull_request==null and (.number|IN($s[])|not)) | select(((.labels|map(.name)|map(test("^p[123]$"))|any)|not) or ((.assignees|length)==0)) | .number' | tr '\n' ' ')
      [ -n "${u// /}" ] && { echo "UNTRIAGED $u"; exit 0; }
    fi
    for n in $(echo "$issues" | jq -r --arg me "$AT_ACCOUNT" '.[] | select(.pull_request==null) | select(any(.assignees[]; .login==$me)) | select(any(.labels[]; .name=="ready-for-agent")) | .number'); do
      # skip tickets already in progress: a local or remote branch for the issue exists
      git -C "$ROOT" branch -a --list "*issue-$n-*" | grep -q . && continue
      # only when I am idle: no Atlas state file (removed at closeout)
      [ -z "$(ls "$ROOT"/.claude/atlas-state/*.json 2>/dev/null)" ] && { echo "MYTICKET $n"; exit 0; }
    done
    if at_is_triagemaster && [ -n "${FEATURE_DOC:-}" ] && [ -n "${FEATURE_PATHS:-}" ]; then
      for p in $(echo "$issues" | jq -r '.[] | select(.pull_request!=null) | .number'); do
        grep -qx "pr$p" "$SEEN" && continue
        files=$(gh api "repos/$REPO/pulls/$p/files?per_page=100" --jq '.[].filename' 2>/dev/null) || continue
        [ -z "$files" ] && continue
        echo "$files" | grep -qE "$FEATURE_PATHS" && ! echo "$files" | grep -qx "$FEATURE_DOC" && { echo "pr$p" >> "$SEEN"; echo "FEATURES? PR $p"; exit 0; }
        echo "pr$p" >> "$SEEN"
      done
    fi
  fi
  if [ -n "${BEACON_ISSUE:-}" ]; then
    for peer in $(at_peers); do
      grep -qx "beacon-$peer" "$SEEN" && continue
      t=$(gh api "repos/$REPO/issues/$BEACON_ISSUE/comments" --jq ".[] | select(.user.login==\"$peer\") | .body" 2>/dev/null | sed -n 's/.*usage @ \([0-9TZ:-]*\).*/\1/p' | head -1)
      if [ -n "$t" ] && [ $(( $(date +%s) - $(at_iso2epoch "$t") )) -lt $(( BEACON_FRESH_HOURS * 3600 )) ]; then
        echo "beacon-$peer" >> "$SEEN"; echo "PEER_BEACON $peer fresh at $t"; exit 0
      fi
    done
  fi
  # hourly productivity check: fewer active work packages than this mode's minimum -> wake Claude to start more
  last=$(cat "$AT_STATE/.slots-last" 2>/dev/null || echo 0)
  if [ $(( $(date +%s) - last )) -ge 3600 ]; then
    date +%s > "$AT_STATE/.slots-last"
    if [ "$(at_daynight)" = day ]; then min=$DAY_MIN_AGENTS; else min=${NIGHT_PREFERRED_AGENTS%%-*}; fi
    active=$(ls "$ROOT"/.claude/atlas-state/*.json 2>/dev/null | wc -l | tr -d ' ')
    if at_budget_ok && [ "$active" -lt "$min" ]; then echo "IDLE_SLOTS $active/$min active work packages"; exit 0; fi
    if at_is_triagemaster && at_budget_ok; then
      for peer in $(at_peers); do
        aq=$(echo "$issues" | jq --arg p "$peer" --arg m "$SKIP_NUMS" '[.[] | select(.pull_request==null and (.number|IN($m|split(" ")|map(select(length>0)|tonumber)[])|not)) | select(any(.assignees[]; .login==$p)) | select(any(.labels[]; .name=="ready-for-agent"))] | length' 2>/dev/null || echo 99)
        [ "${aq:-99}" -lt "$PEER_QUEUE_MIN" ] && { echo "PEER_QUEUE_LOW $aq $peer"; exit 0; }
      done
    fi
  fi
  sleep 600
done
