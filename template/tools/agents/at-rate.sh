# Source me (bash): sets AT_RATE / AT_WEEK for PR bodies, from the 5h window's % used and elapsed time in that window.
. "$(dirname "${BASH_SOURCE[0]:-$0}")/at-env.sh" || return 1
S=$AT_STATE/usage-snapshot.json
p=$(jq -r '.rate_limits.five_hour.used_percentage // empty' "$S" 2>/dev/null); r=$(jq -r '.rate_limits.five_hour.resets_at // empty' "$S" 2>/dev/null)
if [ -n "$p" ] && [ -n "$r" ]; then
  el=$(echo "scale=2;5-($r-$(date +%s))/3600" | bc); pr=$(echo "scale=0;$p*5/$el" | bc 2>/dev/null)
  export AT_RATE="${p}% of the 5-hour window used in ${el} h, so a pace of ~${pr}% per 5 h (this covers all agents; exact token counts aren't exposed)"
  export AT_WEEK="~$(echo "scale=0;$pr*168/500" | bc) full 5-hour windows/week at this pace (weekly window $(jq -r .rate_limits.seven_day.used_percentage "$S")% used)"
fi
