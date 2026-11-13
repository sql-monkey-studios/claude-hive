#!/bin/bash
# Private account-to-account doorbell over an ntfy topic. The channel only nudges; verify everything on GitHub.
#   hive-msg.sh init                  create $HIVE_STATE/msg.conf with a random secret topic (never commit it)
#   hive-msg.sh send <TYPE> <text>    TYPE: CLAIM RELEASE USAGE ASK ANSWER INFO FIRE HELLO TM
#                                   USAGE is the only usage beacon (hive-beacon.sh); TM "<handle> until <reset ISO>" (hive-succession.sh --post)
#   hive-msg.sh claim|release <n>     send CLAIM / RELEASE <n>
#   hive-msg.sh listen                long-lived: appends to msg-inbox.log, writes CLAIM/ASK/FIRE lines to msg-wake.txt, and
#                                   an ANSWER to a hive-ask.sh question that timed out (its [q<id>] in ask-open.txt) too
#   hive-msg.sh backfill              one pass: append the channel's cached last 12h (ntfy poll) to msg-inbox.log, skipping
#                                   lines already there; hive_usage_backfill runs it when the inbox is missing or 6h+ stale
#   hive-msg.sh claimed <n>           exit 0 when another account CLAIMed <n> in the last 24h and has not RELEASEd it
#   hive-msg.sh heartbeat             one pass: send HELLO when nothing of ours went out in 30 min; wake (MSG FIRE peer-silent) when a peer is silent 1h+;
#                                   ASK a peer whose USAGE has no real numbers to fix its status line (every 6h at most)
#   hive-msg.sh run                   supervisor: keeps `listen` alive and runs `heartbeat` every 60 s (screen/launchd/systemd;
#                                   windows/hive-supervise.sh msg on Windows). hive-join.sh restarts it when it is down.
# Conf $HIVE_STATE/msg.conf: HIVE_MSG_TOPIC=..., optional HIVE_MSG_SERVER (default https://ntfy.sh). Off in SINGLE_ACCOUNT
# (and so PRIVATE) mode: nothing is sent or read.
# Env: HIVE_NOW (epoch override for tests), HIVE_MSG_NOSEND=1 (heartbeat sends nothing).
. "$(dirname "$0")/hive-env.sh" || exit 1
CONF=$HIVE_STATE/msg.conf
INBOX=$HIVE_STATE/msg-inbox.log
WAKE=$HIVE_STATE/msg-wake.txt
ASK_OPEN=$HIVE_STATE/ask-open.txt
# 0 when <answer text> starts with the [q<id>] of a hive-ask.sh question from <account> that timed out: the
# question is closed so it wakes once. Open questions older than 24h are dropped.
late_answer() {  # late_answer <account> <answer text>
  local id hit t; t=$(date -u +%s)
  case $2 in "[q"*"]"*) id=${2#[}; id=${id%%]*};; *) return 1;; esac
  [ -f "$ASK_OPEN" ] || return 1
  hit=$(awk -F'|' -v id="$id" -v a="$1" -v t="$t" '$1 == id && $2 == a && $3 + 86400 >= t' "$ASK_OPEN")
  awk -F'|' -v id="$id" -v a="$1" -v t="$t" '!($1 == id && $2 == a) && $3 + 86400 >= t' "$ASK_OPEN" > "$ASK_OPEN.tmp"     && mv "$ASK_OPEN.tmp" "$ASK_OPEN"
  [ -n "$hit" ]
}
now() { echo "${HIVE_NOW:-$(date -u +%s)}"; }
load_conf() {
  HIVE_MSG_TOPIC=""; HIVE_MSG_SERVER=""
  # read the conf without sourcing it, tolerating CRLF (Windows editors) and quotes
  [ -f "$CONF" ] && { HIVE_MSG_TOPIC=$(sed -n 's/^HIVE_MSG_TOPIC=//p' "$CONF" | tr -d '\r"'"'"' ' | head -n 1)
    HIVE_MSG_SERVER=$(sed -n 's/^HIVE_MSG_SERVER=//p' "$CONF" | tr -d '\r"'"'"' ' | head -n 1); }
  HIVE_MSG_SERVER=${HIVE_MSG_SERVER:-https://ntfy.sh}
  [ -n "$HIVE_MSG_TOPIC" ]
}
# The topic URL as a curl config line, fed on stdin (`curl -K -`): in argv the secret topic shows in `ps`.
# Optional $1 is appended to the URL (a path and query). load_conf has stripped quotes and spaces from both parts.
topic_url_conf() { printf 'url = "%s/%s%s"\n' "$HIVE_MSG_SERVER" "$HIVE_MSG_TOPIC" "${1:-}"; }
send() {  # send <TYPE> <text...>
  local type=$1; shift
  case $type in CLAIM|RELEASE|USAGE|ASK|ANSWER|INFO|FIRE|HELLO|TM) ;; *) echo "hive-msg: bad type '$type'" >&2; return 2;; esac
  load_conf || { echo "hive-msg: no topic configured (run hive-msg.sh init); not sent" >&2; return 0; }
  case "$*" in *"$HIVE_MSG_TOPIC"*) echo "hive-msg: refusing to send text containing the topic" >&2; return 1;; esac
  topic_url_conf | curl -sf -m 5 -K - -d "$HIVE_ACCOUNT $type $*" >/dev/null 2>&1 || return 1
  touch "$HIVE_STATE/.msg-sent-ok"
}
cmd=${1:-}; [ $# -gt 0 ] && shift
if [ "$SINGLE_ACCOUNT" = 1 ]; then case $cmd in claimed) exit 1;; listen|run|backfill) echo "hive-msg: single-account mode, no channel" >&2; exit 3;; *) exit 0;; esac; fi
case $cmd in
  init)
    if [ ! -f "$CONF" ]; then
      (umask 077; echo "HIVE_MSG_TOPIC=hive-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')" > "$CONF")
    fi
    load_conf
    echo "topic: $HIVE_MSG_TOPIC"
    echo "Share it out of band; never commit it. The other machine puts HIVE_MSG_TOPIC=<topic> in its $CONF.";;
  send)
    [ $# -ge 2 ] || { echo "usage: hive-msg.sh send <TYPE> <text...>" >&2; exit 2; }
    send "$@"; exit $?;;
  claim|release)   # issue number only: "#793" -> 793
    n=${1#\#}; case $n in ''|*[!0-9]*) echo "usage: hive-msg.sh $cmd <issue number>" >&2; exit 2;; esac
    if [ "$cmd" = claim ]; then send CLAIM "$n"; else send RELEASE "$n"; fi; exit $?;;
  listen)
    load_conf || { echo "hive-msg: no topic configured; run: bash $HIVE_DIR/hive-msg.sh init" >&2; exit 3; }
    delay=5
    while true; do
      since=$(cat "$HIVE_STATE/.msg-last-id" 2>/dev/null); since=${since:-24h}
      began=$(date -u +%s)
      topic_url_conf "/json?since=$since" | curl -sN -m 0 -K - 2>/dev/null | {
        n=0
        while IFS= read -r line; do
          rec=$(printf '%s' "$line" | jq -r 'select(.event=="message") | "\(.id)\t\(.time)\t\(.message|gsub("[[:cntrl:]]";" ")|.[0:300])"' 2>/dev/null) || continue
          [ -n "$rec" ] || continue
          IFS=$'\t' read -r id t msg <<EOT
$rec
EOT
          echo "$id" > "$HIVE_STATE/.msg-last-id"
          from=${msg%% *}; rest=${msg#* }; type=${rest%% *}; rest=${rest#"$type"}; rest=${rest# }
          [ "$from" = "$HIVE_ACCOUNT" ] && continue
          echo "$t|$from|$type|$rest" >> "$INBOX"
          # wake only for fresh events: a reconnect replaying older history must not re-wake the triage watcher
          case $type in CLAIM|ASK|FIRE) [ $(( $(date -u +%s) - ${t%.*} )) -le 600 ] && echo "MSG $type $from $rest" > "$WAKE";;
            ANSWER) [ $(( $(date -u +%s) - ${t%.*} )) -le 600 ] && late_answer "$from" "$rest" && echo "MSG $type $from $rest" > "$WAKE";; esac
          n=$((n+1))
          if [ $((n % 100)) -eq 0 ] && [ "$(wc -l < "$INBOX")" -gt 2000 ]; then
            tail -n 2000 "$INBOX" > "$INBOX.tmp" && mv "$INBOX.tmp" "$INBOX"
          fi
        done
      }
      [ $(( $(date -u +%s) - began )) -gt 60 ] && delay=5
      sleep "$delay"; delay=$((delay*2)); [ "$delay" -gt 60 ] && delay=60
    done;;
  backfill)
    load_conf || { echo "hive-msg: no topic configured; nothing to backfill" >&2; exit 3; }
    got=$(topic_url_conf "/json?poll=1&since=12h" | curl -sf -m 15 -K - 2>/dev/null) || { echo "hive-msg: backfill poll failed" >&2; exit 1; }
    touch "$INBOX"; : > "$INBOX.new"
    printf '%s\n' "$got" | jq -r --arg me "$HIVE_ACCOUNT" 'select(.event=="message") | (.message|gsub("[[:cntrl:]]";" ")|.[0:300]) as $m
      | ($m|split(" ")) as $w | select($w[0] != $me and ($w|length) >= 2)
      | "\(.time)|\($w[0])|\($w[1])|\($w[2:]|join(" "))"' 2>/dev/null |
      while IFS= read -r l; do grep -qxF -- "$l" "$INBOX" || echo "$l" >> "$INBOX.new"; done
    # merge keeping the inbox time-ordered (claimed/heartbeat read it in file order); stable, so ties keep their order
    if [ -s "$INBOX.new" ]; then
      cat "$INBOX" "$INBOX.new" | sort -s -t'|' -k1,1n > "$INBOX.tmp" && mv "$INBOX.tmp" "$INBOX"
    fi
    rm -f "$INBOX.new"
    exit 0;;
  claimed)
    n=${1:?usage: hive-msg.sh claimed <n>}; n=${n#\#}
    [ -f "$INBOX" ] || exit 1
    awk -F'|' -v now="$(now)" -v n="$n" -v me="$HIVE_ACCOUNT" '
      { split($4, w, " "); if (w[1] != n || $2 == me) next
        if ($3 == "CLAIM") c[$2] = $1
        else if ($3 == "RELEASE") delete c[$2] }
      END { for (a in c) if (now - c[a] <= 86400) exit 0; exit 1 }' "$INBOX"
    exit $?;;
  heartbeat)
    t=$(now)
    # HELLO is only a liveness ping: skip it while any message of ours (a USAGE beacon, usually) went out in the last
    # 30 min. Peers count any message as alive, so a beaconing account sends no HELLOs at all (ntfy daily quota).
    hl=$(hive_mtime "$HIVE_STATE/.msg-sent-ok" || true); hl=${hl:-0}
    if [ -z "${HIVE_MSG_NOSEND:-}" ] && [ $(( $(date -u +%s) - hl )) -gt 1800 ]; then
      send HELLO "$HIVE_ACCOUNT" && touch "$HIVE_STATE/.msg-hello-last"
    fi
    ok=$(hive_mtime "$HIVE_STATE/.msg-sent-ok" || true); ok=${ok:-0}
    for peer in $(hive_peers); do
      [ -f "$INBOX" ] || break
      # A peer whose USAGE carries no real numbers (reset 1970 or ?%) has a broken status line: ask it to fix, every 6h at most.
      u=$(awk -F'|' -v p="$peer" '$2==p && $3=="USAGE" {l=$4} END {print l}' "$INBOX")
      nl=$(hive_mtime "$HIVE_STATE/.msg-usage-nudge-$peer" || true); nl=${nl:-0}
      if [ -z "${HIVE_MSG_NOSEND:-}" ] && { [[ "$u" == *1970-01-01* ]] || [[ "$u" == *"?%"* ]]; } && [ $(( $(date -u +%s) - nl )) -gt 21600 ]; then
        send ASK "$peer: your USAGE reports no real numbers ($u). Point your Claude statusLine at tools/agents/statusline.sh with HIVE_ACCOUNT=$peer (Windows: the Git Bash command in tools/agents/windows/README.md), restart Claude, then reply ANSWER." \
          && touch "$HIVE_STATE/.msg-usage-nudge-$peer"
      fi
      last=$(awk -F'|' -v p="$peer" '$2==p && $1>m {m=$1} END {print m+0}' "$INBOX")   # any message proves it alive
      [ "$last" -gt 0 ] || continue
      [ $(( t - last )) -gt 3600 ] || continue
      [ $(( $(date -u +%s) - ok )) -lt 1200 ] || continue   # our own sends work, so the network is up
      [ "$(cat "$HIVE_STATE/.msg-silent-$peer" 2>/dev/null)" != "$last" ] || continue
      line="MSG FIRE peer-silent $peer (last message $(TZ=UTC hive_fmt "$last" +%Y-%m-%dT%H:%M:%SZ))"
      echo "$line" > "$WAKE"; echo "$last" > "$HIVE_STATE/.msg-silent-$peer"; echo "$line"
    done
    exit 0;;
  run)
    load_conf || { echo "hive-msg: no topic configured; run: bash $HIVE_DIR/hive-msg.sh init" >&2; exit 3; }
    lp=""
    # the listener runs in its own process group (set -m) so stopping it also stops its curl | reader pipeline
    stop_listener() { [ -n "$lp" ] && kill -- -"$lp" 2>/dev/null; kill "$lp" 2>/dev/null; }
    trap 'stop_listener; exit 0' INT TERM
    trap stop_listener EXIT
    while true; do
      if [ -z "$lp" ] || ! kill -0 "$lp" 2>/dev/null; then
        [ -n "$lp" ] && kill -- -"$lp" 2>/dev/null
        set -m; bash "$HIVE_DIR/hive-msg.sh" listen >> "$HIVE_STATE/msg-listen.log" 2>&1 & lp=$!; set +m
      fi
      bash "$HIVE_DIR/hive-msg.sh" heartbeat >> "$HIVE_STATE/msg-heartbeat.log" 2>&1 || true
      # the liveness signal hive-join.sh and hive-tm-check.sh read (windows/hive-supervise.sh msg writes the same file)
      jq -n --arg a "$HIVE_ACCOUNT" --arg l "listener pid $lp" --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{account:$a,state:"running",line:$l,at:$t}' > "$HIVE_STATE/msg-status.json"
      sleep 60 & wait $!
    done;;
  *) echo "usage: hive-msg.sh init|send <TYPE> <text>|claim <n>|release <n>|listen|backfill|claimed <n>|heartbeat|run" >&2; exit 2;;
esac
