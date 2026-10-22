#!/bin/bash
# Works out who holds the triagemaster role and writes it to $AT_STATE/triagemaster. Prints the holder.
# The rank-1 holder keeps the role until its weekly used >= HANDOFF_WEEKLY_USED with more than RESET_GRACE_HOURS until
# its reset; then the next SUCCESSION_RANK with a beacon under BEACON_FRESH_HOURS old and under HANDOFF_WEEKLY_USED holds it.
# The role returns on its own once the original holder's weekly resets. Beacons are comments on BEACON_ISSUE.
# With --post, the stand-in itself posts "[TRIAGEMASTER] <handle> until <reset ISO>" on BEACON_ISSUE when it takes over.
. "$(dirname "$0")/at-env.sh" || exit 1
{ [ -n "${BEACON_ISSUE:-}" ] && [ "$SINGLE_ACCOUNT" != 1 ]; } || { at_triagemaster; exit 0; }
now=$(date +%s); fresh=$(( BEACON_FRESH_HOURS * 3600 ))
comments=$(gh api "repos/$REPO/issues/$BEACON_ISSUE/comments?per_page=100" 2>/dev/null) || { at_triagemaster; exit 0; }
beacon() {  # sets b_age b_used b_reset for handle $1
  local body; body=$(echo "$comments" | jq -r --arg h "$1" '[.[]|select(.user.login==$h and (.body|test("usage @")))]|last|.body // empty')
  local ts; ts=$(echo "$body" | sed -n 's/.*usage @ \([0-9TZ:-]*\).*/\1/p' | head -1)
  b_age=999999; [ -n "$ts" ] && b_age=$(( now - $(at_iso2epoch "$ts") ))
  b_used=$(echo "$body" | sed -n 's/^7d: \([0-9.]*\)%.*/\1/p' | head -1); b_used=${b_used%.*}
  b_reset=$(echo "$body" | sed -n 's/^7d:.*resets \([0-9TZ:-]*\)).*/\1/p' | head -1)
}
order=$(for h in $(at_handles); do r=$(at_rank_of "$h"); echo "${r:-9} $h"; done | sort -n | awk '{print $2}')
first=$(echo "$order" | head -1)
beacon "$first"; holder=$first; reset0=$b_reset
if [ "$b_age" -lt "$fresh" ] && [ -n "$b_used" ] && [ "$b_used" -ge "$HANDOFF_WEEKLY_USED" ] && [ $(( $(at_iso2epoch "$b_reset") - now )) -gt $(( RESET_GRACE_HOURS * 3600 )) ]; then
  for h in $(echo "$order" | tail -n +2); do
    beacon "$h"
    if [ "$b_age" -lt "$fresh" ] && [ -n "$b_used" ] && [ "$b_used" -lt "$HANDOFF_WEEKLY_USED" ]; then holder=$h; break; fi
  done
fi
prev=$(cat "$AT_STATE/triagemaster" 2>/dev/null)
echo "$holder" > "$AT_STATE/triagemaster"
if [ "$holder" != "$prev" ] && [ "$holder" != "$first" ] && [ "$holder" = "$AT_ACCOUNT" ] && [ "${1:-}" = "--post" ]; then
  gh issue comment "$BEACON_ISSUE" -R "$REPO" --body "[TRIAGEMASTER] $holder until $reset0" >/dev/null 2>&1
fi
echo "$holder"
