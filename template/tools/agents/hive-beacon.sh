#!/bin/bash
# Sends this account's usage beacon once, in the foreground: a USAGE message on the private channel (hive-msg.sh), the only
# usage beacon (nothing is posted on GitHub). Built from $HIVE_STATE/usage-snapshot.json (saved by statusline.sh or
# hive-usage.sh). Format: "<5h>% <7d>% <7d reset ISO> r5=<5h reset ISO> agents=<n> at=<snapshot ISO> [claude_at=<ISO>]
# mode=AT|MT tmaker=on|off" (mode from the at-mode file, tmaker from hive-ticketmaker.sh: the hub shows both).
# claude_at = newest Claude transcript write on this account (hive_claude_at), omitted when unknown; the triagemaster wakes
# DEV_IDLE when it is old while work waits.
# Errors go to $HIVE_STATE/beacon.log; exit 1 when nothing was sent. A no-op in SINGLE_ACCOUNT (and PRIVATE) mode.
# Run by statusline.sh every 15 min, hive-usage.sh, and `windows/hive-supervise.sh beacon`, which outlives the status line.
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
m=$(cat "$HIVE_STATE/at-mode" 2>/dev/null | tr -d "\r "); [ "$m" = MT ] || m=AT
msg="$msg mode=$m tmaker=$(bash "$HIVE_DIR/hive-ticketmaker.sh")"
[ -f "$HIVE_STATE/msg.conf" ] || { log "no channel configured (hive-msg.sh init); USAGE not sent"; exit 1; }
bash "$HIVE_DIR/hive-msg.sh" send USAGE "$msg" >/dev/null 2>>"$HIVE_STATE/beacon.log" || { log "USAGE send failed"; exit 1; }
