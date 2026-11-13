#!/bin/bash
# Offline tests for the ntfy message budget (issue #27): the USAGE beacon sends only on a real change or once an hour,
# HELLO only when nothing else went out for an hour, an HTTP 429 starts a backoff that drops USAGE/HELLO/INFO (never
# CLAIM), and peer-silent counts USAGE as well as HELLO. Stub curl and gh first on PATH, scratch HIVE_STATE_DIR.
# No network. macOS, Linux and Git Bash.   bash tools/agents/tests/ntfy-quota.sh
. "$(dirname "$0")/lib.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/hive-quota-test.XXXXXX"); trap 'rm -rf "$T"' EXIT
hive_fixture "$T" || exit 1
mkdir -p "$T/bin" "$T/state"
# stub curl: logs every call (args and the -K config); HIVE_TEST_429=<retry-after|-> answers 429 (with a Retry-After
# header unless "-"), as curl -sf -w '%{http_code}' -D <file> would: exit 22, the code on stdout
cat > "$T/bin/curl" <<'STUB'
#!/bin/bash
cfg=$(cat); echo "curl $* | $cfg" >> "$HIVE_TEST_LOG"
if [ -n "${HIVE_TEST_429:-}" ]; then
  hdr=""; while [ $# -gt 0 ]; do [ "$1" = -D ] && hdr=$2; shift; done
  if [ -n "$hdr" ]; then { printf 'HTTP/1.1 429 Too Many Requests\r\n'; [ "$HIVE_TEST_429" != - ] && printf 'Retry-After: %s\r\n' "$HIVE_TEST_429"; printf '\r\n'; } > "$hdr"; fi
  printf 429; exit 22
fi
case "$*" in *http_code*) printf 200;; esac
exit 0
STUB
cat > "$T/bin/gh" <<'STUB'
#!/bin/bash
echo "gh $*" >> "$HIVE_TEST_LOG"
case "$*" in "issue list"*) echo;; *) exit 1;; esac
STUB
chmod +x "$T/bin/curl" "$T/bin/gh"
git init -q "$T/repo"; git -C "$T/repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
export PATH="$T/bin:$PATH" HIVE_STATE_DIR=$T/state REPO_PATH=$T/repo HIVE_TEST_LOG=$T/calls.log HIVE_ACCOUNT=alice
. "$AG/hive-env.sh" || exit 1
echo "HIVE_MSG_TOPIC=hive-testtopic" > "$T/state/msg.conf"
S=$T/state; INBOX=$S/msg-inbox.log; now=$(date +%s)
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
sent() { grep -c "alice $1" "$HIVE_TEST_LOG"; }   # sent <TYPE>: messages of that type that reached curl
snap() {  # snap <5h %> <7d %> [5h reset epoch]
  echo "{\"rate_limits\":{\"five_hour\":{\"used_percentage\":$1,\"resets_at\":${3:-$((now + 7200))}},\"seven_day\":{\"used_percentage\":$2,\"resets_at\":$((now + 4 * 86400))}}}" > "$S/usage-snapshot.json"; }
beacon() { HIVE_NOW=$((now + $1)) bash "$AG/hive-beacon.sh"; }   # beacon <seconds from now>

# --- USAGE beacon: unchanged numbers are suppressed inside an hour, sent after it
: > "$HIVE_TEST_LOG"; snap 10 20
beacon 0; check "first beacon sent" "$(sent USAGE)" 1
beacon 1800; check "unchanged beacon suppressed at 30 min" "$(sent USAGE)" 1
check "suppressed beacon exits 0" "$(beacon 1900 >/dev/null; echo $?)" 0
beacon 3700; check "unchanged beacon sent after 60 min" "$(sent USAGE)" 2
# --- a move of 5 points (5h or 7d) since the last sent beacon sends; 4 does not
snap 14 20; beacon 3800; check "5h +4 points suppressed" "$(sent USAGE)" 2
snap 15 20; beacon 3900; check "5h +5 points sent" "$(sent USAGE)" 3
snap 15 25; beacon 4000; check "7d +5 points sent" "$(sent USAGE)" 4
snap 15 25 $((now + 9000)); beacon 4100; check "new 5h reset sent" "$(sent USAGE)" 5

# --- HELLO: only when nothing went out from this account for 75 min (the beacon above counts)
age_file() { touch -t "$(hive_fmt $(( $(date +%s) - $2 )) +%Y%m%d%H%M.%S)" "$1"; }   # age_file <file> <seconds old>
hb() { bash "$AG/hive-msg.sh" heartbeat >/dev/null; }
: > "$HIVE_TEST_LOG"; : > "$INBOX"
check "a sent USAGE stamps .msg-sent-ok" "$([ -f "$S/.msg-sent-ok" ] && echo yes)" yes
hb; check "HELLO suppressed after a recent send" "$(sent HELLO)" 0
age_file "$S/.msg-sent-ok" 3700; hb; check "HELLO suppressed at 62 min (the hourly beacon wins)" "$(sent HELLO)" 0
age_file "$S/.msg-sent-ok" 4600; hb; check "HELLO sent after 75 min of silence" "$(sent HELLO)" 1
hb; check "the HELLO itself counts as a send" "$(sent HELLO)" 1

# --- HTTP 429: a backoff from Retry-After (default 1 h); USAGE, HELLO and INFO are dropped without calling curl, CLAIM still goes
msg() { bash "$AG/hive-msg.sh" send "$@" >/dev/null 2>&1; echo $?; }
calls() { grep -c '^curl' "$HIVE_TEST_LOG"; }
: > "$HIVE_TEST_LOG"; rm -f "$S/.msg-quota-until"; age_file "$S/.msg-sent-ok" 4000
rc=$(HIVE_TEST_429=600 msg CLAIM 5); check "429 send fails" "$([ "$rc" != 0 ] && echo nonzero)" nonzero
qu=$(cat "$S/.msg-quota-until" 2>/dev/null); qu=${qu:-0}
check "429 sets the backoff from Retry-After" "$([ "$qu" -ge $((now + 590)) ] && [ "$qu" -le $(( $(date +%s) + 600 )) ] && echo yes)" yes
check "429 logged once" "$(grep -c 429 "$S/msg-quota.log" 2>/dev/null)" 1
check "429 does not stamp success" "$([ $(( $(date +%s) - $(hive_mtime "$S/.msg-sent-ok") )) -ge 3900 ] && echo old)" old
n=$(calls)
check "USAGE dropped in backoff (non-zero)" "$([ "$(msg USAGE 1% 2%)" != 0 ] && echo nonzero)" nonzero
msg HELLO alice >/dev/null; msg INFO hi >/dev/null
check "USAGE/HELLO/INFO never reach curl" "$(calls)" "$n"
check "dropped sends do not stamp success" "$([ $(( $(date +%s) - $(hive_mtime "$S/.msg-sent-ok") )) -ge 3900 ] && echo old)" old
snap 50 50; check "beacon in backoff exits 1" "$(beacon 9000 >/dev/null 2>&1; echo $?)" 1
check "beacon in backoff: no USAGE sent" "$(sent USAGE)" 0
hb; check "heartbeat in backoff: no HELLO sent" "$(sent HELLO)" 0
check "drops are not logged again" "$(grep -c . "$S/msg-quota.log")" 1
check "CLAIM still tries in backoff" "$(msg CLAIM 6)" 0
check "CLAIM reached curl" "$(sent 'CLAIM 6')" 1
for t in RELEASE ASK ANSWER FIRE TM; do msg "$t" x >/dev/null; done
check "RELEASE ASK ANSWER FIRE TM still try" "$(grep -cE 'alice (RELEASE|ASK|ANSWER|FIRE|TM) x' "$HIVE_TEST_LOG")" 5
out=$(HIVE_TM_CHECK_SKIP_PROCS=1 bash "$AG/hive-tm-check.sh" 2>/dev/null | grep -c '^WARN.*quota')
check "tm-check warns while the backoff is active" "$out" 1
echo $((now - 10)) > "$S/.msg-quota-until"
check "expired backoff: USAGE goes again" "$(msg USAGE 1% 2%)" 0
out=$(HIVE_TM_CHECK_SKIP_PROCS=1 bash "$AG/hive-tm-check.sh" 2>/dev/null | grep -c '^WARN.*quota')
check "tm-check quiet once it expired" "$out" 0
rm -f "$S/.msg-quota-until"; HIVE_TEST_429=- msg FIRE x >/dev/null; qu=$(cat "$S/.msg-quota-until" 2>/dev/null); qu=${qu:-0}
check "429 without Retry-After backs off 1 h" "$([ "$qu" -ge $((now + 3590)) ] && [ "$qu" -le $(( $(date +%s) + 3600 )) ] && echo yes)" yes
rm -f "$S/.msg-quota-until"

# --- peer-silent: a fresh USAGE keeps a peer alive even with an old HELLO; FIRE only after 2 h of neither
silent() { rm -f "$S/msg-wake.txt" "$S"/.msg-silent-*; touch "$S/.msg-sent-ok"; HIVE_MSG_NOSEND=1 bash "$AG/hive-msg.sh" heartbeat; }
{ echo "$((now - 3 * 3600))|bob|HELLO|bob"; echo "$((now - 600))|bob|USAGE|10% 20% x r5=y agents=0"; } > "$INBOX"
check "fresh USAGE + old HELLO: no peer-silent" "$(silent | grep -c peer-silent)" 0
check "fresh USAGE + old HELLO: no wake line" "$([ -s "$S/msg-wake.txt" ] && echo woke)" ""
{ echo "$((now - 3 * 3600))|bob|HELLO|bob"; echo "$((now - 90 * 60))|bob|USAGE|10% 20% x r5=y agents=0"; } > "$INBOX"
check "USAGE 90 min old (inside 2 h): no peer-silent" "$(silent | grep -c peer-silent)" 0
{ echo "$((now - 3 * 3600))|bob|HELLO|bob"; echo "$((now - 2 * 3600 - 300))|bob|USAGE|10% 20% x r5=y agents=0"; } > "$INBOX"
check "HELLO and USAGE both 2 h+ old: peer-silent fires" "$(silent | grep -c 'MSG FIRE peer-silent bob')" 1
echo "$((now - 3 * 3600))|bob|USAGE|10% 20% x r5=y agents=0" > "$INBOX"
check "a peer heard only by USAGE can go silent" "$(silent | grep -c 'MSG FIRE peer-silent bob')" 1
# --- the other liveness readers share HIVE_LIVE_SECS (7200): a 90-min-old USAGE is still live
check "HIVE_LIVE_SECS default" "$HIVE_LIVE_SECS" 7200

echo "ntfy-quota: $pass passed, $fail failed"
[ "$fail" = 0 ]
