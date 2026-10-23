#!/bin/bash
# Private account-to-account doorbell over an ntfy topic. The channel only nudges; verify everything on GitHub.
#   at-msg.sh init                  create $AT_STATE/msg.conf with a random secret topic (never commit it)
#   at-msg.sh send <TYPE> <text>    TYPE: CLAIM RELEASE USAGE ASK ANSWER INFO FIRE HELLO
#   at-msg.sh claim|release <n>     send CLAIM / RELEASE <n>
#   at-msg.sh listen                long-lived: appends to msg-inbox.log, writes fresh CLAIM/ASK/FIRE lines to msg-wake.txt
#   at-msg.sh claimed <n>           exit 0 when another account CLAIMed <n> in the last 24h and has not RELEASEd it
#   at-msg.sh heartbeat             one pass: send HELLO every 15 min; wake (MSG FIRE peer-silent) when a peer is silent 1h+
#   at-msg.sh run                   supervisor: keeps `listen` alive and runs `heartbeat` every 60 s (screen/launchd/systemd)
# Conf $AT_STATE/msg.conf: AT_MSG_TOPIC=..., optional AT_MSG_SERVER (default https://ntfy.sh). Off in SINGLE_ACCOUNT mode.
# Env: AT_NOW (epoch override for tests), AT_MSG_NOSEND=1 (heartbeat sends nothing).
. "$(dirname "$0")/at-env.sh" || exit 1
CONF=$AT_STATE/msg.conf
INBOX=$AT_STATE/msg-inbox.log
WAKE=$AT_STATE/msg-wake.txt
now() { echo "${AT_NOW:-$(date -u +%s)}"; }
load_conf() {  # reads the conf without sourcing it, tolerating CRLF and quotes
  AT_MSG_TOPIC=""; AT_MSG_SERVER=""
  [ -f "$CONF" ] && { AT_MSG_TOPIC=$(sed -n 's/^AT_MSG_TOPIC=//p' "$CONF" | tr -d '\r"'"'"' ' | head -n 1)
    AT_MSG_SERVER=$(sed -n 's/^AT_MSG_SERVER=//p' "$CONF" | tr -d '\r"'"'"' ' | head -n 1); }
  AT_MSG_SERVER=${AT_MSG_SERVER:-https://ntfy.sh}
  [ -n "$AT_MSG_TOPIC" ]
}
send() {  # send <TYPE> <text...>
  local type=$1; shift
  case $type in CLAIM|RELEASE|USAGE|ASK|ANSWER|INFO|FIRE|HELLO) ;; *) echo "at-msg: bad type '$type'" >&2; return 2;; esac
  load_conf || { echo "at-msg: no topic configured (run at-msg.sh init); not sent" >&2; return 0; }
  case "$*" in *"$AT_MSG_TOPIC"*) echo "at-msg: refusing to send text containing the topic" >&2; return 1;; esac
  curl -sf -m 5 -d "$AT_ACCOUNT $type $*" "$AT_MSG_SERVER/$AT_MSG_TOPIC" >/dev/null 2>&1 || return 1
  touch "$AT_STATE/.msg-sent-ok"
}
cmd=${1:-}; [ $# -gt 0 ] && shift
if [ "$SINGLE_ACCOUNT" = 1 ]; then case $cmd in claimed) exit 1;; listen|run) echo "at-msg: single-account mode, no channel" >&2; exit 3;; *) exit 0;; esac; fi
case $cmd in
  init)
    [ -f "$CONF" ] || (umask 077; echo "AT_MSG_TOPIC=at-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')" > "$CONF")
    load_conf
    echo "topic: $AT_MSG_TOPIC"
    echo "Share it out of band; never commit it. Each other account puts AT_MSG_TOPIC=<topic> in its own $CONF.";;
  send)
    [ $# -ge 2 ] || { echo "usage: at-msg.sh send <TYPE> <text...>" >&2; exit 2; }
    send "$@"; exit $?;;
  claim|release)   # issue number only: "#793" -> 793
    n=${1#\#}; case $n in ''|*[!0-9]*) echo "usage: at-msg.sh $cmd <issue number>" >&2; exit 2;; esac
    if [ "$cmd" = claim ]; then send CLAIM "$n"; else send RELEASE "$n"; fi; exit $?;;
  listen)
    load_conf || { echo "at-msg: no topic configured; run: bash $AT_DIR/at-msg.sh init" >&2; exit 3; }
    delay=5
    while true; do
      since=$(cat "$AT_STATE/.msg-last-id" 2>/dev/null); since=${since:-24h}
      began=$(date -u +%s)
      curl -sN -m 0 "$AT_MSG_SERVER/$AT_MSG_TOPIC/json?since=$since" 2>/dev/null | {
        n=0
        while IFS= read -r line; do
          rec=$(printf '%s' "$line" | jq -r 'select(.event=="message") | "\(.id)\t\(.time)\t\(.message|gsub("[[:cntrl:]]";" ")|.[0:300])"' 2>/dev/null) || continue
          [ -n "$rec" ] || continue
          IFS=$'\t' read -r id t msg <<EOT
$rec
EOT
          echo "$id" > "$AT_STATE/.msg-last-id"
          from=${msg%% *}; rest=${msg#* }; type=${rest%% *}; rest=${rest#"$type"}; rest=${rest# }
          [ "$from" = "$AT_ACCOUNT" ] && continue
          echo "$t|$from|$type|$rest" >> "$INBOX"
          # wake only for fresh events: a reconnect replaying older history must not re-wake the triage watcher
          case $type in CLAIM|ASK|FIRE) [ $(( $(date -u +%s) - ${t%.*} )) -le 600 ] && echo "MSG $type $from $rest" > "$WAKE";; esac
          n=$((n+1))
          if [ $((n % 100)) -eq 0 ] && [ "$(wc -l < "$INBOX")" -gt 2000 ]; then
            tail -n 2000 "$INBOX" > "$INBOX.tmp" && mv "$INBOX.tmp" "$INBOX"
          fi
        done
      }
      [ $(( $(date -u +%s) - began )) -gt 60 ] && delay=5
      sleep "$delay"; delay=$((delay*2)); [ "$delay" -gt 60 ] && delay=60
    done;;
  claimed)
    n=${1:?usage: at-msg.sh claimed <n>}; n=${n#\#}
    [ -f "$INBOX" ] || exit 1
    awk -F'|' -v now="$(now)" -v n="$n" -v me="$AT_ACCOUNT" '
      { split($4, w, " "); if (w[1] != n || $2 == me) next
        if ($3 == "CLAIM") c[$2] = $1
        else if ($3 == "RELEASE") delete c[$2] }
      END { for (a in c) if (now - c[a] <= 86400) exit 0; exit 1 }' "$INBOX"
    exit $?;;
  heartbeat)
    t=$(now)
    hl=$(at_mtime "$AT_STATE/.msg-hello-last"); hl=${hl:-0}
    if [ -z "${AT_MSG_NOSEND:-}" ] && [ $(( $(date -u +%s) - hl )) -gt 900 ]; then
      send HELLO "$AT_ACCOUNT" && touch "$AT_STATE/.msg-hello-last"
    fi
    ok=$(at_mtime "$AT_STATE/.msg-sent-ok"); ok=${ok:-0}
    for peer in $(at_peers); do
      [ -f "$INBOX" ] || break
      last=$(awk -F'|' -v p="$peer" '$2==p && $3=="HELLO" && $1>m {m=$1} END {print m+0}' "$INBOX")
      [ "$last" -gt 0 ] || continue
      [ $(( t - last )) -gt 3600 ] || continue
      [ $(( $(date -u +%s) - ok )) -lt 1200 ] || continue   # our own sends work, so the network is up
      [ "$(cat "$AT_STATE/.msg-silent-$peer" 2>/dev/null)" != "$last" ] || continue
      line="MSG FIRE peer-silent $peer (last HELLO $(TZ=UTC at_fmt "$last" +%Y-%m-%dT%H:%M:%SZ))"
      echo "$line" > "$WAKE"; echo "$last" > "$AT_STATE/.msg-silent-$peer"; echo "$line"
    done
    exit 0;;
  run)
    load_conf || { echo "at-msg: no topic configured; run: bash $AT_DIR/at-msg.sh init" >&2; exit 3; }
    lp=""
    # the listener runs in its own process group (set -m) so stopping it also stops its curl | reader pipeline
    stop_listener() { [ -n "$lp" ] && kill -- -"$lp" 2>/dev/null; kill "$lp" 2>/dev/null; }
    trap 'stop_listener; exit 0' INT TERM
    trap stop_listener EXIT
    while true; do
      if [ -z "$lp" ] || ! kill -0 "$lp" 2>/dev/null; then
        [ -n "$lp" ] && kill -- -"$lp" 2>/dev/null
        set -m; bash "$AT_DIR/at-msg.sh" listen >> "$AT_STATE/msg-listen.log" 2>&1 & lp=$!; set +m
      fi
      bash "$AT_DIR/at-msg.sh" heartbeat >> "$AT_STATE/msg-heartbeat.log" 2>&1 || true
      sleep 60 & wait $!
    done;;
  *) echo "usage: at-msg.sh init|send <TYPE> <text>|claim <n>|release <n>|listen|claimed <n>|heartbeat|run" >&2; exit 2;;
esac
