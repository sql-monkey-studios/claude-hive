#!/bin/bash
# Daily end-to-end self-test of the hive (issue #134). Zero tokens, pure shell; builds on hive-tm-check.sh's helpers (age,
# hive_iso_to_epoch, hive-stack.sh list) rather than repeating its duty checks. Six checks, one PASS / FAIL line each:
#   automergers  every stacked repo has an automerger screen on this (the triagemaster's) machine
#   tm-pass      the headless TM pass started under PASS_MAX_SECONDS (+ grace) ago ($HIVE_STATE/.tm-pass-start, #124)
#   reviews      no open non-draft PR in any stacked repo is 2h+ old without a review-passed / review-blocked label
#   channel      the hive channel answers a ping (hive-msg.sh ping: the topic returns messages from the last 2h, #126)
#   hub          HUB_URL/healthz returns HTTP 200
#   beacons      every account's USAGE beacon (this one from its snapshot) is under BEACON_STALE_SECS old
#   hive-selftest.sh            run the checks, print the lines and a summary, exit 1 on any FAIL
#   hive-selftest.sh --daily    the beacon tick's entry: on the triagemaster only, once per America/New_York day, at or after
#                               09:00 ET: run the checks, raise a FIRE (hive-msg.sh send FIRE + outbox FIRE, rule 9) on any FAIL,
#                               post the one-line digest to hub chat (hive-msg.sh send INFO + outbox DIGEST). The day is
#                               stamped in $HIVE_STATE/.selftest-day once posted (a failed FIRE send retries next tick). Exit 0.
# Injectable (tests): HIVE_NOW (epoch), HIVE_SELFTEST_SCREEN_CMD (default "screen -ls"), HIVE_SELFTEST_GH (default gh),
# HIVE_SELFTEST_CURL (default curl), HIVE_SELFTEST_PING_CMD (default "bash hive-msg.sh ping"), HIVE_SELFTEST_PASS_FILE,
# HIVE_SELFTEST_PASS_MAX (s), HIVE_SELFTEST_HOUR (default 9), HUB_URL.
. "$(dirname "$0")/hive-env.sh" || exit 1
NOW=${HIVE_NOW:-$(date +%s)}
SCREEN_CMD=${HIVE_SELFTEST_SCREEN_CMD:-screen -ls}; GH=${HIVE_SELFTEST_GH:-gh}; CURL=${HIVE_SELFTEST_CURL:-curl}
PING_CMD=${HIVE_SELFTEST_PING_CMD:-bash "$HIVE_DIR/hive-msg.sh" ping}
PASS_FILE=${HIVE_SELFTEST_PASS_FILE:-$HIVE_STATE/.tm-pass-start}
PASS_MAX=${HIVE_SELFTEST_PASS_MAX:-$(( ${PASS_MAX_SECONDS:-7200} + 300 ))}
fails=0; total=0; lines=""
res() { local lvl=$1 name=$2; shift 2; total=$((total+1)); [ "$lvl" = FAIL ] && fails=$((fails+1))
  lines="$lines$lvl $name: $*"$'\n'; }
stack_repos() { bash "$HIVE_DIR/hive-stack.sh" list 2>/dev/null | tr -d '\r'; }

check_automergers() {
  local repos r n scr missing="" cnt=0
  repos=$(stack_repos); scr=$($SCREEN_CMD 2>/dev/null </dev/null | tr -d '\r')
  while read -r r; do
    [ -n "$r" ] || continue; cnt=$((cnt+1)); n=hive-automerge-${r#*/}-$HIVE_ACCOUNT
    local l ok=0
    while IFS= read -r l; do case $l in *".$n"[[:space:]]*|*".$n") ok=1; break;; esac; done <<EOT
$scr
EOT
    [ $ok = 1 ] || missing="$missing $r"
  done <<EOT
$repos
EOT
  if [ $cnt = 0 ]; then res FAIL automergers "no stacked repo listed (hive-stack.sh list is empty)"
  elif [ -n "$missing" ]; then res FAIL automergers "no automerger screen for:$missing (hive-watchdog.sh starts it)"
  else res PASS automergers "$cnt repo(s) each have an automerger"; fi
}

check_tm_pass() {
  local s a
  s=$(tr -d '\r \n' < "$PASS_FILE" 2>/dev/null)
  case $s in ''|*[!0-9]*) res FAIL tm-pass "no TM pass start recorded in $PASS_FILE (headless TM session down?)"; return;; esac
  a=$(( NOW - s ))
  if [ "$a" -lt "$PASS_MAX" ]; then res PASS tm-pass "current pass started $(( a / 60 )) min ago"
  else res FAIL tm-pass "TM pass is $(( a / 60 )) min old (cap $(( PASS_MAX / 60 )) min): the always-on session is stuck or down"; fi
}

check_reviews() {
  local repos r late="" n created c prs bad=""
  repos=$(stack_repos)
  while read -r r; do
    [ -n "$r" ] || continue
    if ! prs=$($GH pr list --repo "$r" --state open -L 100 --json number,createdAt,isDraft,labels </dev/null 2>/dev/null) || ! printf '%s\n' "$prs" | jq -e 'type == "array"' >/dev/null 2>&1; then bad="$bad $r"; continue; fi
    while IFS='|' read -r n created; do
      [ -n "$n" ] || continue; c=$(hive_iso_to_epoch "$created")
      [ -n "$c" ] && [ $((NOW - c)) -ge 7200 ] && late="$late $r#$n"
    done <<EOT
$(printf '%s\n' "$prs" | jq -r '.[] | select((.isDraft | not) and ([.labels[].name] | any(. == "review-passed" or . == "review-blocked") | not)) | "\(.number)|\(.createdAt)"' 2>/dev/null)
EOT
  done <<EOT
$repos
EOT
  if [ -n "$late" ]; then res FAIL reviews "PR(s) unreviewed 2h+:$late"
  elif [ -n "$bad" ]; then res FAIL reviews "could not list PRs of:$bad"
  else res PASS reviews "no PR unreviewed past 2h"; fi
}

check_channel() {
  local out
  if out=$($PING_CMD 2>&1 </dev/null); then res PASS channel "answered a ping"
  else res FAIL channel "no answer: $(printf '%s' "$out" | tr '\n' ' ' | cut -c1-100)"; fi
}

check_hub() {
  local url=${HUB_URL:-} code
  [ -n "$url" ] || url=$(sed -n 's/^[[:space:]]*\(export[[:space:]]*\)\{0,1\}HUB_URL=//p' "$HIVE_STATE/hub.conf" 2>/dev/null | head -n 1 | tr -d '\r"'"'"' ')
  if [ -z "$url" ]; then res FAIL hub "no HUB_URL (hive.conf or $HIVE_STATE/hub.conf)"; return; fi
  code=$($CURL -s -o /dev/null -m 15 -w '%{http_code}' "${url%/}/healthz" </dev/null 2>/dev/null)
  if [ "$code" = 200 ]; then res PASS hub "/healthz 200"; else res FAIL hub "/healthz returned ${code:-no response}"; fi
}

check_beacons() {
  local h stale="" cnt=0
  for h in $HIVE_ACCOUNT $(hive_peers); do
    cnt=$((cnt+1)); hive_beacon "$h"
    [ "$b_age" -lt "$BEACON_STALE_SECS" ] || stale="$stale $h($([ "$b_age" -ge 999999 ] && echo none || echo $(( b_age / 60 ))m))"
  done
  if [ -n "$stale" ]; then res FAIL beacons "stale or missing beacon:$stale"; else res PASS beacons "$cnt account(s) fresh"; fi
}

run_checks() { check_automergers; check_tm_pass; check_reviews; check_channel; check_hub; check_beacons
  printf '%s' "$lines"; echo "selftest: $((total - fails))/$total PASS, $fails FAIL"; }

if [ "${1:-}" != --daily ]; then
  run_checks; [ "$fails" = 0 ]; exit $?
fi

# ---- --daily: the beacon tick's once-a-day post ----
hive_is_triagemaster || exit 0
tzf() { TZ=America/New_York hive_fmt "$NOW" "$1"; }
day=$(tzf +%Y-%m-%d); hr=$(tzf +%H)
[ $(( 10#${hr:-0} )) -ge "${HIVE_SELFTEST_HOUR:-9}" ] || exit 0
stamp=$HIVE_STATE/.selftest-day
[ "$(tr -d '\r \n' < "$stamp" 2>/dev/null)" = "$day" ] && exit 0
out=$(run_checks); rc=0; printf '%s\n' "$out" | grep -q '^FAIL ' && rc=1
failtxt=$(printf '%s\n' "$out" | grep '^FAIL ' | sed 's/^FAIL //' | tr '\n' ';' | sed 's/;$//; s/;/; /g')
summary=$(printf '%s\n' "$out" | tail -n 1)
if [ $rc = 1 ]; then
  msg="selftest FAIL $day: $failtxt"; [ ${#msg} -gt 200 ] && msg="${msg:0:197}..."
  if bash "$HIVE_DIR/hive-msg.sh" send FIRE "$msg" >/dev/null 2>>"$HIVE_STATE/beacon.log"; then
    hive_outbox FIRE "$msg"
  else echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) selftest: FIRE not sent, will retry next tick" >> "$HIVE_STATE/beacon.log"; exit 0; fi
fi
dig="selftest $day: ${summary#selftest: }"; [ -n "$failtxt" ] && dig="$dig; $failtxt"; [ ${#dig} -gt 200 ] && dig="${dig:0:197}..."
bash "$HIVE_DIR/hive-msg.sh" send INFO "$dig" >/dev/null 2>>"$HIVE_STATE/beacon.log"; mrc=$?
if [ $rc = 1 ] || [ $mrc = 0 ] || [ $mrc = 4 ]; then
  hive_outbox DIGEST "$dig"; printf '%s\n' "$day" > "$stamp"
else echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) selftest: digest not sent, will retry next tick" >> "$HIVE_STATE/beacon.log"; fi
exit 0
