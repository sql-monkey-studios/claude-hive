#!/bin/bash
# Zero-token watcher: exits (waking the Claude session that ran it in the background) when a peer needs attention.
# Meant for the triagemaster. Peers = WATCH_PEERS in the account conf (default: every other account conf).
#   PEER ACTIVITY  a peer did anything new in the repo.
#   STALE          a peer has been idle IDLE_HOURS+ while ready-for-agent tickets sit assigned to them: take them over.
#   UNOWNED        a ready-for-agent ticket has no assignee: claim it.
# One watcher per account per machine: a second window exits at once instead of racing.
. "$(dirname "$0")/at-env.sh" || exit 1
LOCK=$AT_STATE/watch-peers.lock
IDLE_HOURS=${IDLE_HOURS:-8}
[ "$SINGLE_ACCOUNT" = 1 ] && { echo "single-account mode: no peers to watch"; exit 0; }
PEERS=$(at_peers)
[ -n "$PEERS" ] || { echo "no peers to watch (add accounts/<handle>.conf files or set WATCH_PEERS)"; exit 0; }
if [ -f "$LOCK" ] && kill -0 "$(cat "$LOCK")" 2>/dev/null; then
  echo "ALREADY WATCHED by pid $(cat "$LOCK") in another window; nothing to do."
  exit 0
fi
echo $$ > "$LOCK"
trap 'rm -f "$LOCK"' EXIT
latest() {  # newest event by any peer
  gh api "repos/$REPO/events?per_page=50" \
    --jq "[.[]|select(.actor.login|IN($(printf '"%s",' $PEERS | sed 's/,$//')))]|sort_by(.created_at)|last|\"\(.id) \(.created_at) \(.type) \(.actor.login) \(.payload.ref // .payload.pull_request.number // .payload.issue.number // \"\")\""
}
ready() {  # open ready-for-agent issues as "number:assignee" (assignee may be empty)
  gh issue list --repo "$REPO" --state open --label ready-for-agent --limit 100 \
    --json number,assignees --jq '.[]|"\(.number):\(.assignees|map(.login)|join(","))"'
}
base=$(latest)
first=1
while true; do
  [ $first -eq 1 ] || sleep 300
  first=0
  now_s=$(date +%s)
  now=$(latest) || continue
  if [ -n "$now" ] && [ "$(echo "$now" | cut -d" " -f2)" \> "$(echo "$base" | cut -d" " -f2)" ]; then
    echo "PEER ACTIVITY: $now"; exit 0
  fi
  list=$(ready) || continue
  unowned=$(echo "$list" | grep -E ':$' | cut -d: -f1 | tr '\n' ' ')
  if [ -n "${unowned// }" ]; then echo "UNOWNED: #${unowned% }"; exit 0; fi
  last=$(echo "$now" | awk '{print $2}')
  last_s=$(at_iso2epoch "$last"); [ "$last_s" = 0 ] && last_s=$now_s
  theirs=$(echo "$list" | grep -E ":($(echo $PEERS | tr ' ' '|'))" | cut -d: -f1 | tr '\n' ' ')
  # Once per idle stretch: a STALE already reported for this last-activity time is not reported again.
  STALE_MARK="$AT_STATE/stale-reported"
  if [ -n "${theirs// }" ] && [ $(( now_s - last_s )) -ge $(( IDLE_HOURS * 3600 )) ] \
     && [ "$(cat "$STALE_MARK" 2>/dev/null)" != "$last" ]; then
    echo "$last" > "$STALE_MARK"
    echo "STALE: peer idle since $last UTC; their tickets: #${theirs% }"; exit 0
  fi
done
