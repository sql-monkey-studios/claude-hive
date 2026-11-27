#!/bin/bash
# The triagemaster's state record and the hub chat's orders (issue #149, "Hub chat is the TM"). Zero tokens, triagemaster only.
#   hive-tm-state.sh tick                 one pass (hive-beacon.sh runs it every tick): assigns ready tickets nobody took after the
#                                         nudge window to the account with headroom, then writes $HIVE_STATE/tm-state.json
#   hive-tm-state.sh note <action> [activity]   the session records what it just did (and, optionally, what it is doing now)
#   hive-tm-state.sh offer <n> <handle> [reason] the session records that it offered ready ticket #n to <handle> (restarts the nudge window)
#   hive-tm-state.sh order assign <n> <handle>   a studio member's order from the hub chat: assign #n to <handle>
#   hive-tm-state.sh order release <n>           ... unassign #n and post RELEASE
#   hive-tm-state.sh order merge <pr>            ... merge PR #pr, ONLY when it passed the review gate (rule 12): never one that did not
#   hive-tm-state.sh show                 print tm-state.json
# Every order prints one result line starting OK or REFUSED; the session answers the order's ASK with it (ANSWER [q<id>] <line>).
# The voice runner (hive-voice.mjs) sends tm-state.json to the hub over its authenticated socket whenever it changes; the hub
# shows it to the chat as context.tm. Nothing here is a setting: the file is a report of what the TM did and why.
# Env knobs: TM_NUDGE_MINUTES (30: a ready ticket nobody took for this long, since first seen or last offered, is assigned),
# HIVE_TM_AUTOASSIGN=0 (never assign on its own), HIVE_TM_MAX_UNASSIGNED (20 rows in the record).
. "$(dirname "$0")/hive-env.sh" || exit 0
: "${TM_NUDGE_MINUTES:=30}" "${HIVE_TM_MAX_UNASSIGNED:=20}"
NOTE=$HIVE_STATE/tm-note.json
OFFERS=$HIVE_STATE/tm-offers.log        # epoch|ticket|handle|reason
SEEN=$HIVE_STATE/tm-seen.txt            # ticket|epoch first seen ready and unassigned
DECISIONS=$HIVE_STATE/tm-decisions.log  # epoch|ticket|handle|reason
OUT=$HIVE_STATE/tm-state.json
now() { echo "${HIVE_NOW:-$(date -u +%s)}"; }
clip() { printf '%s' "$1" | tr '\n\r' '  ' | cut -c1-"${2:-200}"; }
mkdir -p "$HIVE_STATE" 2>/dev/null

cmd=${1:-}; [ $# -gt 0 ] && shift
case $cmd in
  note)
    [ -n "${1:-}" ] || { echo "usage: hive-tm-state.sh note <action> [activity]"; exit 2; }
    t=$(now); old=$(cat "$NOTE" 2>/dev/null); [ -n "$old" ] || old='{}'
    printf '%s' "$old" | jq --arg a "$(clip "$1")" --arg act "$(clip "${2:-}")" --argjson t "$t" \
      '. + {action: $a, actionAt: $t} + (if $act != "" then {activity: $act, activityAt: $t} else {} end)' > "$NOTE.tmp" && mv "$NOTE.tmp" "$NOTE"
    exit 0;;
  offer)
    case ${1:-} in ''|*[!0-9]*) echo "usage: hive-tm-state.sh offer <n> <handle> [reason]"; exit 2;; esac
    [ -n "${2:-}" ] || { echo "usage: hive-tm-state.sh offer <n> <handle> [reason]"; exit 2; }
    printf '%s|%s|%s|%s\n' "$(now)" "$1" "$2" "$(clip "${3:-offered}" 120 | tr '|' '/')" >> "$OFFERS"
    exit 0;;
  show) cat "$OUT" 2>/dev/null || echo '{}'; exit 0;;
  tick|order) ;;
  *) echo "usage: hive-tm-state.sh tick|note|offer|order|show"; exit 2;;
esac

# ---- orders (from a studio member, via the hub chat and its relay ASK) ----------------------------------------------------
if [ "$cmd" = order ]; then
  verb=${1:-}; [ $# -gt 0 ] && shift
  hive_is_triagemaster || { echo "REFUSED: $HIVE_ACCOUNT is not the triagemaster"; exit 1; }
  [ "$TRACKER" = github ] && [ "$PRIVATE" != 1 ] || { echo "REFUSED: orders need the GitHub tracker"; exit 1; }
  case ${1:-} in ''|*[!0-9]*) echo "REFUSED: no ticket or PR number"; exit 1;; esac
  n=$1
  case $verb in
    assign)
      h=${2:-}; known=""; for x in $(hive_handles); do [ "$(printf %s "$x" | tr A-Z a-z)" = "$(printf %s "${h#@}" | tr A-Z a-z)" ] && known=$x; done
      [ -n "$known" ] || { echo "REFUSED: $h is not an account in this hive"; exit 1; }
      hive_is_out "$known" && { echo "REFUSED: $known is switched out in the hub and takes no tickets"; exit 1; }
      gh issue edit "$n" --repo "$REPO" --add-assignee "$known" >/dev/null 2>&1 || { echo "REFUSED: could not assign #$n to $known (GitHub said no)"; exit 1; }
      printf '%s|%s|%s|%s\n' "$(now)" "$n" "$known" "ordered from the hub chat" >> "$DECISIONS"
      printf '%s|%s|%s|%s\n' "$(now)" "$n" "$known" "ordered" >> "$OFFERS"
      bash "$HIVE_DIR/hive-tm-state.sh" note "assigned #$n to $known (ordered in the hub chat)" >/dev/null 2>&1
      echo "OK: assigned #$n to $known"; exit 0;;
    release)
      cur=$(gh issue view "$n" --repo "$REPO" --json assignees -q '[.assignees[].login] | join(" ")' 2>/dev/null)
      for a in $cur; do gh issue edit "$n" --repo "$REPO" --remove-assignee "$a" >/dev/null 2>&1; done
      bash "$HIVE_DIR/hive-msg.sh" send RELEASE "$n" >/dev/null 2>&1 || true
      bash "$HIVE_DIR/hive-tm-state.sh" note "released #$n (ordered in the hub chat)" >/dev/null 2>&1
      echo "OK: released #$n${cur:+ (was $cur)}"; exit 0;;
    merge)
      # rule 12: a PR is merged only with review-passed, never while review-blocked, and a conflict-risk PR's pass must not be its author's own
      hive_review_blocked "$REPO" "$n" && { echo "REFUSED: PR #$n is review-blocked; it failed the review gate and is not merged"; exit 1; }
      hive_review_passed "$REPO" "$n" || { echo "REFUSED: PR #$n has not passed the review gate (no review-passed label); it is not merged"; exit 1; }
      hive_review_pass_ok "$REPO" "$n" || { echo "REFUSED: PR #$n's review pass does not count (rule 12 provenance); it is not merged"; exit 1; }
      gh pr merge "$n" --repo "$REPO" "$(hive_merge_flag)" >/dev/null 2>&1 || { echo "REFUSED: GitHub would not merge PR #$n (conflicts or failing checks)"; exit 1; }
      bash "$HIVE_DIR/hive-tm-state.sh" note "merged PR #$n (ordered in the hub chat)" >/dev/null 2>&1
      echo "OK: merged PR #$n"; exit 0;;
    *) echo "REFUSED: unknown order '$verb' (assign, release, merge)"; exit 1;;
  esac
fi

# ---- tick ---------------------------------------------------------------------------------------------------------------
hive_is_triagemaster || exit 0
[ "$SINGLE_ACCOUNT" = 1 ] && exit 0
t=$(now)
issues='[]'; prs='[]'
if [ "$TRACKER" = github ] && [ "$PRIVATE" != 1 ]; then
  i=$(gh issue list --repo "$REPO" --state open -L 200 --json number,title,labels,assignees,createdAt 2>/dev/null) && printf '%s' "$i" | jq -e 'type == "array"' >/dev/null 2>&1 && issues=$i
  p=$(gh pr list --repo "$REPO" --state open -L 100 --json number,title,author,createdAt,isDraft,labels,headRefName,body 2>/dev/null) && printf '%s' "$p" | jq -e 'type == "array"' >/dev/null 2>&1 && prs=$p
fi
# tickets an open PR already works on are not waiting for anyone
ptk=""
. "$HIVE_DIR/hive-triage-watch.sh" --functions 2>/dev/null && ptk=$(hive_pr_tickets "$prs")
# ready tickets nobody took, in issue order (meta tickets and tickets with a PR are not offered)
ready=$(printf '%s' "$issues" | jq -r --arg skip " ${META_TICKETS:-} $ptk " '[.[] | select(any(.labels[]; .name == "ready-for-agent")) | select((.assignees | length) == 0)
  | select(. as $i | ($skip | contains(" \($i.number) ")) | not)] | sort_by(.number) | .[] | "\(.number)|\(any(.labels[]; .name == "conflict-risk"))|\(.title | gsub("[|\n\r]"; " ") | .[0:80])"')
# per-account worker state: beacon age and the reason an idle one idles, assigned open tickets
workers='[]'; cand=""
for h in $(hive_handles); do
  hive_beacon "$h"; out=0; hive_is_out "$h" && out=1
  res=0; hive_is_reserve "$h" && res=1
  pa=$b_age; [ "$pa" -ge 999999 ] && pa=-1
  stale=false; [ "$b_age" -ge "$BEACON_STALE_SECS" ] && stale=true
  thr=false; hive_dev_throttled "$h" && thr=true   # at its own 5h or weekly stop (returns 0 when throttled)
  ag=$(hive_peer_agents "$h"); [ "$h" = "$HIVE_ACCOUNT" ] && ag=$(hive_live_agents | grep -c .)
  as=$(printf '%s' "$issues" | jq --arg h "$h" '[.[] | select(any(.assignees[]; .login == $h))] | length')
  ra=$(printf '%s' "$issues" | jq --arg h "$h" '[.[] | select(any(.assignees[]; .login == $h)) | select(any(.labels[]; .name == "ready-for-agent"))] | length')
  reason=""; [ "$h" != "$HIVE_ACCOUNT" ] && reason=$(hive_idle_reason "$h" "$ag" "$ra" 2>/dev/null | head -n 1)
  [ "$h" != "$HIVE_ACCOUNT" ] && hive_beacon "$h"
  role=dev; [ "$h" = "$HIVE_ACCOUNT" ] && role=triagemaster; [ "$res" = 1 ] && role=reserve
  workers=$(printf '%s' "$workers" | jq --arg h "$h" --arg role "$role" --argjson out "$out" --argjson pa "$pa" --argjson stale "$stale" --argjson thr "$thr" \
    --arg wu "${b_used:-}" --arg fu "${b_p5:-}" --arg ag "$ag" --argjson as "$as" --argjson ra "$ra" --arg reason "$(clip "$reason" 120)" \
    '. + [{handle: $h, role: $role, out: ($out == 1), weeklyUsed: ($wu | tonumber? // null), fiveHourUsed: ($fu | tonumber? // null), agents: ($ag | tonumber? // null),
       beaconAgeSec: (if $pa < 0 then null else $pa end), beaconStale: ($stale or $pa < 0), atStop: $thr, assigned: $as, ready: $ra, reason: (if $reason == "" then null else $reason end)}]')
  # headroom: in, not reserve, a fresh beacon, not at a 5h or weekly stop, fewer ready tickets than PEER_QUEUE_MIN
  if [ "$out" = 0 ] && [ "$res" = 0 ] && [ "$stale" = false ] && [ "$pa" -ge 0 ] && [ "$thr" = false ] && [ "$ra" -lt "$PEER_QUEUE_MIN" ]; then
    cand="$cand$ra|${b_used:-0}|$h
"
  fi
done
cand=$(printf '%s' "$cand" | grep . | sort -t'|' -k1,1n -k2,2n)   # fewest ready tickets, then least weekly used

# first-seen bookkeeping: forget tickets no longer waiting
touch "$SEEN" "$OFFERS" "$DECISIONS" 2>/dev/null
waiting=" $(printf '%s\n' "$ready" | cut -d'|' -f1 | tr '\n' ' ')"
: > "$SEEN.new"
while IFS='|' read -r n fs; do [ -n "$n" ] && case $waiting in *" $n "*) echo "$n|$fs" >> "$SEEN.new";; esac; done < "$SEEN"
rows='[]'; nrows=0
while IFS='|' read -r n cr title; do
  [ -n "$n" ] || continue
  fs=$(awk -F'|' -v n="$n" '$1 == n { print $2; exit }' "$SEEN.new"); [ -n "$fs" ] || { fs=$t; echo "$n|$t" >> "$SEEN.new"; }
  lo=$(awk -F'|' -v n="$n" '$2 == n { l = $0 } END { print l }' "$OFFERS")   # newest offer of this ticket
  oat=""; oto=""; [ -n "$lo" ] && { oat=${lo%%|*}; oto=$(printf '%s' "$lo" | cut -d'|' -f3); }
  base=$fs; [ -n "$oat" ] && [ "$oat" -gt "$base" ] && base=$oat
  waited=$(( t - base )); reason=""
  if [ "${HIVE_TM_AUTOASSIGN:-1}" = 1 ] && [ $waited -ge $(( TM_NUDGE_MINUTES * 60 )) ]; then
    pick=$(printf '%s\n' "$cand" | head -n 1 | cut -d'|' -f3)
    if [ -n "$pick" ] && gh issue edit "$n" --repo "$REPO" --add-assignee "$pick" >/dev/null 2>&1; then
      why="no taker for $(( waited / 60 ))m after the nudge window; $pick has headroom"
      printf '%s|%s|%s|%s\n' "$t" "$n" "$pick" "$why" >> "$DECISIONS"; printf '%s|%s|%s|%s\n' "$t" "$n" "$pick" "auto-assigned" >> "$OFFERS"
      bash "$HIVE_DIR/hive-tm-state.sh" note "assigned #$n to $pick: $why" >/dev/null 2>&1
      # the pick now holds one more ready ticket: re-rank for the next one
      cand=$(printf '%s\n' "$cand" | awk -F'|' -v p="$pick" 'BEGIN{OFS="|"} $3 == p { $1 = $1 + 1 } { print }' | sort -t'|' -k1,1n -k2,2n)
      continue   # assigned: no longer waiting
    fi
    [ -z "$pick" ] && reason="no taker for $(( waited / 60 ))m and no account has headroom (all out, reserve, at a stop, stale or full)" || reason="assigning to $pick failed; will retry"
  else
    reason="waiting for a taker: $(( waited / 60 ))m of the ${TM_NUDGE_MINUTES}m nudge window"
    [ "${HIVE_TM_AUTOASSIGN:-1}" = 1 ] || reason="auto-assign is off; waiting for the TM session to offer it"
  fi
  [ "$cr" = true ] && reason="$reason (conflict-risk: the TM orders it)"
  nrows=$((nrows+1)); [ $nrows -gt "$HIVE_TM_MAX_UNASSIGNED" ] && continue
  rows=$(printf '%s' "$rows" | jq --argjson n "$n" --arg title "$title" --arg reason "$reason" --arg oto "$oto" --arg oat "$oat" --argjson fs "$fs" \
    '. + [{number: $n, title: $title, reason: $reason, offeredTo: (if $oto == "" then null else $oto end), offeredAt: ($oat | tonumber? // null), firstSeenAt: $fs}]')
done <<EOT
$ready
EOT
mv "$SEEN.new" "$SEEN"
# the review queue: open non-draft PRs, who must act next, how long they have waited
rq=$(printf '%s' "$prs" | jq --argjson t "$t" --arg me "$HIVE_ACCOUNT" '[.[] | select(.isDraft | not) | (.labels | map(.name)) as $l
  | {pr: .number, title: (.title | .[0:80]), author: (.author.login // null),
     state: (if ($l | index("review-blocked")) then "review blocked" elif ($l | index("review-passed")) then "review passed" else "awaiting review" end),
     holder: (if ($l | index("review-blocked")) then (.author.login // null) else $me end),
     ageSec: ($t - (.createdAt | fromdateiso8601? // $t))}] | sort_by(-.ageSec) | .[0:20]')
# open ASKs to the TM: an ASK (@me, @tm or a broadcast) in the last 24h with a [q<id>] tag and no ANSWER of mine carrying it
asks=$(awk -F'|' -v me="$HIVE_ACCOUNT" -v t="$t" '
  $3 == "ASK" && $1 + 0 >= t - 86400 { txt = $0; sub(/^[^|]*\|[^|]*\|[^|]*\|/, "", txt); if (match(txt, /\[q[0-9a-z]+\]/)) { q = substr(txt, RSTART + 1, RLENGTH - 2); if ($2 != me && (txt ~ ("^@" me "[ :,]") || txt ~ /^@[Tt][Mm][ :,]/ || txt !~ /^@/)) { ask[q] = $1 "|" $2 "|" txt } } }
  $3 == "ANSWER" && $2 == me { txt = $0; sub(/^[^|]*\|[^|]*\|[^|]*\|/, "", txt); if (match(txt, /\[q[0-9a-z]+\]/)) done[substr(txt, RSTART + 1, RLENGTH - 2)] = 1 }
  END { for (q in ask) if (!(q in done)) print ask[q] }' "$HIVE_INBOX" 2>/dev/null | sort -t'|' -k1,1n |
  jq -R -s --argjson t "$t" '[split("\n")[] | select(length > 0) | split("|") | {from: .[1], text: (.[2:] | join("|") | .[0:160]), ageSec: ($t - (.[0] | tonumber))}] | .[0:20]')
[ -n "$asks" ] || asks='[]'
dec=$(tail -n 10 "$DECISIONS" | awk -F'|' 'NF >= 4' | jq -R -s '[split("\n")[] | select(length > 0) | split("|") | {at: (.[0] | tonumber), ticket: (.[1] | tonumber), to: .[2], reason: (.[3:] | join("|"))}]')
[ -n "$dec" ] || dec='[]'
note=$(cat "$NOTE" 2>/dev/null); [ -n "$note" ] || note='{}'
hive_tm_mode
jq -n --arg repo "$REPO" --arg holder "$HIVE_ACCOUNT" --argjson t "$t" --argjson note "$note" --argjson un "$rows" --argjson rq "$rq" --argjson asks "$asks" \
  --argjson workers "$workers" --argjson dec "$dec" --arg tmm "$tm_mode" --argjson nudge "$TM_NUDGE_MINUTES" \
  '{v: 1, repo: $repo, holder: $holder, tickAt: $t, ticketMaker: $tmm, nudgeMinutes: $nudge,
    lastAction: (if $note.action then {text: $note.action, at: $note.actionAt} else null end),
    activity: (if $note.activity then {text: $note.activity, at: $note.activityAt} else null end),
    unassigned: $un, decisions: $dec, reviewQueue: $rq, asks: $asks, workers: $workers}' > "$OUT.tmp" 2>>"$HIVE_STATE/beacon.log" && mv "$OUT.tmp" "$OUT"
exit 0
