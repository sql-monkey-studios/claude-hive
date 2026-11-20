#!/bin/bash
# Shared fixture for the offline tests in this folder. Source it, then call hive_fixture <scratch dir>: it copies
# tools/agents (scripts, windows/) into <scratch>/repo/tools/agents with four fixture accounts and a hive.conf, exports
# HIVE_CONF, and sets AG to the copied tools/agents. The real accounts/ and hive.conf of the project are never read.
#   alice  rank 1, the triagemaster, DISPLAY_NAME Alice
#   bob    rank 2, DISPLAY_NAME Bob
#   carol  rank 3, DISPLAY_NAME Carol
#   dave   rank 4, RESERVE=1, DISPLAY_NAME Dave
# hive.conf: REPO=example/project, DECISIONS_ISSUE=500, DISCORD=1 with fake ids (guild 3000000000000000000, bugs channel
# 3000000000000000001, dev channel 3000000000000000002), HIVE_TZ America/New_York labelled ET. Override any key with a
# second argument of KEY=value lines (appended).
HIVE_TEST_SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
HIVE_FIX_GUILD=3000000000000000000; HIVE_FIX_BUGS=3000000000000000001; HIVE_FIX_DEV=3000000000000000002
hive_fixture() {
  local d=$1/repo extra=${2:-} h r n res
  mkdir -p "$d/tools/agents/accounts" || return 1
  cp "$HIVE_TEST_SRC"/*.sh "$HIVE_TEST_SRC"/*.md "$d/tools/agents/" 2>/dev/null
  [ -d "$HIVE_TEST_SRC/windows" ] && cp -R "$HIVE_TEST_SRC/windows" "$d/tools/agents/"
  cat > "$d/tools/agents/accounts/_shared.conf" <<'EOF'
HANDOFF_WEEKLY_USED=85
HANDOFF_HARD_WEEKLY_USED=95
RESET_GRACE_HOURS=24
WORKER_TARGET=3
PACE_SLACK=10
FIVE_H_SLOW_USED=70
FIVE_H_STOP_USED=90
PEER_QUEUE_MIN=5
BEACON_FRESH_HOURS=6
DIGEST_HOUR=9
EOF
  while read -r h r n res; do
    printf 'ROLE=%s\nTZ=America/New_York\nQUIET_START=20\nQUIET_END=9\nSUCCESSION_RANK=%s\nDISPLAY_NAME="%s"\nRESERVE=%s\n' \
      "$([ "$r" = 1 ] && echo triagemaster || echo dev)" "$r" "$n" "$res" > "$d/tools/agents/accounts/$h.conf"
  done <<EOF
alice 1 Alice 0
bob 2 Bob 0
carol 3 Carol 0
dave 4 Dave 1
EOF
  cat > "$d/hive.conf" <<EOF
REPO=example/project
DECISIONS_ISSUE=500
PROJECT_NAME=Project
OWNER=alice
HIVE_TZ=America/New_York
HIVE_TZ_LABEL=ET
TZ_LABEL=ET
DISCORD=1
DISCORD_GUILD=$HIVE_FIX_GUILD
DISCORD_BUGS_CHANNEL=$HIVE_FIX_BUGS
DISCORD_DEV_CHANNEL=$HIVE_FIX_DEV
EOF
  [ -n "$extra" ] && printf "%s\n" "$extra" >> "$d/hive.conf"
  export HIVE_CONF=$d/hive.conf
  AG=$d/tools/agents
}
