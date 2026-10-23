#!/bin/bash
# Claude Code statusLine command. Put AT_ACCOUNT=<handle> in the command (see docs/agents/autotriage-debrief.md).
# Line 1: <model> · 5h N% (r <time>) · 7d N% (r <day time>) · AT·day|AT·night|MT
# Lines 2+: cached by at-status-refresh.sh (agents/ready/PRs/last merge/triagemaster, then one line per running agent).
# Also saves the statusline JSON ($AT_STATE/usage-snapshot.json) and keeps this account's usage beacon current
# (a comment on BEACON_ISSUE, at most every 15 minutes).
in=$(cat)
. "$(dirname "$0")/at-env.sh" || exit 1
printf '%s' "$in" > "$AT_STATE/usage-snapshot.json"
fmt() { [ -n "$1" ] && [ "$1" != null ] && at_fmt "$1" "$2" | sed 's/AM$/a/;s/PM$/p/;s/:00\([ap]\)/\1/'; }
r5=$(echo "$in" | jq -r '.rate_limits.five_hour.resets_at // empty'); r7=$(echo "$in" | jq -r '.rate_limits.seven_day.resets_at // empty')
l1=$(echo "$in" | jq -r --arg r5 "$(fmt "$r5" +%-I:%M%p)" --arg r7 "$(fmt "$r7" '+%a %-I:%M%p')" '[.model.display_name, (.rate_limits.five_hour | if . then "5h \(.used_percentage|floor)% (r \($r5))" else empty end), (.rate_limits.seven_day | if . then "7d \(.used_percentage|floor)% (r \($r7))" else empty end)] | join(" · ")' 2>/dev/null)
echo "$l1 · $(bash "$AT_DIR/at-mode.sh")"
cat "$AT_STATE/status-cache.txt" 2>/dev/null
# refresh lines 2+ in the background, at most every 60 s
c=$AT_STATE/status-cache.txt
if [ ! -f "$c" ] || [ $(( $(date +%s) - $(at_mtime "$c" || echo 0) )) -ge 60 ]; then touch "$c"; (bash "$AT_DIR/at-status-refresh.sh" >/dev/null 2>&1 &); fi
# Usage beacon: keep this account's comment current, at most every 15 min, in the background.
[ -n "${BEACON_ISSUE:-}" ] && [ "$SINGLE_ACCOUNT" != 1 ] || exit 0
stamp=$AT_STATE/.beacon-stamp
if [ ! -f "$stamp" ] || [ $(( $(date +%s) - $(at_mtime "$stamp" || echo 0) )) -ge 900 ]; then
  touch "$stamp"
  # running worker agents = this checkout's worktrees on an issue branch
  ag=$(git -C "$ROOT" worktree list --porcelain 2>/dev/null | grep -cE '^branch refs/heads/.*issue-[0-9]+')
  ( body=$(jq -r --arg a "$AT_ACCOUNT" --argjson ag "${ag:-0}" '"\($a) usage @ \(now|todate)\n5h: \(.rate_limits.five_hour.used_percentage // "?")% (resets \(.rate_limits.five_hour.resets_at // 0|todate))\n7d: \(.rate_limits.seven_day.used_percentage // "?")% (resets \(.rate_limits.seven_day.resets_at // 0|todate))\nagents: \($ag)"' "$AT_STATE/usage-snapshot.json")
    id=$(cat "$AT_STATE/.beacon-comment-id" 2>/dev/null)
    if [ -n "$id" ]; then gh api -X PATCH "repos/$REPO/issues/comments/$id" -f body="$body" >/dev/null 2>&1
    else gh api "repos/$REPO/issues/$BEACON_ISSUE/comments" -f body="$body" -q .id > "$AT_STATE/.beacon-comment-id" 2>/dev/null; fi
    # also push it on the private channel (best effort; a no-op without msg.conf). Peers read the newest USAGE
    # message first ("<5h>% <7d>% <7d reset> r5=<5h reset> agents=<n>") and fall back to the beacon comment.
    bash "$AT_DIR/at-msg.sh" send USAGE "$(jq -r --arg ag "${ag:-0}" '"\(.rate_limits.five_hour.used_percentage // 0|floor)% \(.rate_limits.seven_day.used_percentage // 0|floor)% \(.rate_limits.seven_day.resets_at // 0|floor|todate) r5=\(.rate_limits.five_hour.resets_at // 0|floor|todate) agents=\($ag)"' "$AT_STATE/usage-snapshot.json")" ) >/dev/null 2>&1 &
fi
