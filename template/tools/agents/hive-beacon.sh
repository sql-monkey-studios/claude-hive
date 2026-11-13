#!/bin/bash
# Sends this account's usage beacon once, in the foreground: a USAGE message on the private channel (hive-msg.sh), the only
# usage beacon (nothing is posted on GitHub). Built from $HIVE_STATE/usage-snapshot.json (saved by statusline.sh or
# hive-usage.sh). Format: "<5h>% <7d>% <7d reset ISO> r5=<5h reset ISO> agents=<n> at=<snapshot ISO> [claude_at=<ISO>]".
# claude_at = newest Claude transcript write on this account (hive_claude_at), omitted when unknown; the triagemaster wakes
# DEV_IDLE when it is old while work waits.
# Sends only on a real change (ntfy.sh's free tier allows 250 messages a day per public IP, shared by every machine and
# project behind it): when the 5h or 7d % moved 5+ points since the last SENT beacon, the agents count or the 5h reset
# changed, or HIVE_BEACON_MAX_SECS (3600) passed since the last successful send. Otherwise it exits 0 sending nothing.
# The last sent beacon is kept in $HIVE_STATE/.beacon-last ("<epoch sent> <5h> <7d> <r5> <agents>").
# Errors go to $HIVE_STATE/beacon.log; exit 1 when a due beacon was not sent. A no-op in SINGLE_ACCOUNT (and PRIVATE) mode.
# Run by statusline.sh every 15 min, hive-usage.sh, and `windows/hive-supervise.sh beacon` (every 5 min), which outlives
# the status line: callers may run it as often as they like, this script decides whether anything goes out.
# Env (tests): HIVE_NOW epoch override.
. "$(dirname "$0")/hive-env.sh" || exit 1
[ "$SINGLE_ACCOUNT" = 1 ] && exit 0
log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >> "$HIVE_STATE/beacon.log"; }
snap=$HIVE_STATE/usage-snapshot.json
[ -s "$snap" ] || { log "no usage snapshot yet (status line not run?)"; exit 1; }
# Stamp the beacon with when the snapshot was taken, not now: if the status line stops running, the
# beacon must look stale instead of republishing old numbers as fresh.
sat=$(hive_mtime "$snap")
# running worker agents = live worktrees on an issue branch (hive_live_agents; the status line counts them the same way)
agents=$(hive_live_agents | wc -l | tr -d " ")
msg=$(jq -r --arg ag "${agents:-0}" --argjson sat "${sat:-0}" '"\(.rate_limits.five_hour.used_percentage // 0|floor)% \(.rate_limits.seven_day.used_percentage // 0|floor)% \(.rate_limits.seven_day.resets_at // 0|floor|todate) r5=\(.rate_limits.five_hour.resets_at // 0|floor|todate) agents=\($ag) at=\($sat|todate)"' "$snap") \
  || { log "bad snapshot"; exit 1; }
ca=$(hive_claude_at)
[ -n "$ca" ] && msg="$msg claude_at=$(TZ=UTC hive_fmt "$ca" +%Y-%m-%dT%H:%M:%SZ)"
[ -f "$HIVE_STATE/msg.conf" ] || { log "no channel configured (hive-msg.sh init); USAGE not sent"; exit 1; }
now=${HIVE_NOW:-$(date +%s)}; last=$HIVE_STATE/.beacon-last
# this beacon's fields: "<5h> <7d> <r5> <agents>"
cur=$(printf '%s\n' "$msg" | awk '{p5=$1; p7=$2; sub("%","",p5); sub("%","",p7); r5=""; ag=""
  for (i=3; i<=NF; i++) { if ($i ~ /^r5=/) r5=substr($i,4); if ($i ~ /^agents=/) ag=substr($i,8) } print p5, p7, r5, ag }')
if [ -f "$last" ]; then
  read -r l_at l_p5 l_p7 l_r5 l_ag < "$last"
  read -r c_p5 c_p7 c_r5 c_ag <<EOT
$cur
EOT
  d5=$(( c_p5 - ${l_p5:-0} )); d7=$(( c_p7 - ${l_p7:-0} ))
  [ $(( now - ${l_at:-0} )) -lt "${HIVE_BEACON_MAX_SECS:-3600}" ] && [ "${d5#-}" -lt 5 ] && [ "${d7#-}" -lt 5 ] \
    && [ "$c_r5" = "$l_r5" ] && [ "$c_ag" = "$l_ag" ] && exit 0
fi
bash "$HIVE_DIR/hive-msg.sh" send USAGE "$msg" >/dev/null 2>>"$HIVE_STATE/beacon.log"; rc=$?
# 4 = dropped during an ntfy quota backoff (hive-msg.sh logged it once); retried on the next call
[ "$rc" = 4 ] && exit 1
[ "$rc" = 0 ] || { log "USAGE send failed"; exit 1; }
echo "$now $cur" > "$last"
