#!/bin/bash
# Offline test for issue #154: a silent triagemaster (no message of any type for 2 h plus an unanswered ASK) is not viable, so the
# next in line takes the role (hive-succession.sh); hive-msg.sh hello sends a liveness HELLO only after 60 min with no send (the
# headless wrapper and keepalive call it between passes); hive_channel_fresh sees a fresh peer USAGE (CRLF, case) and the
# hive-tm-check.sh warning names the newest peer beacon. Stub curl/gh, scratch state. No network.   bash tools/agents/tests/silent-tm.sh
. "$(dirname "$0")/lib.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/hive-silenttm-test.XXXXXX") || exit 1
hive_test_guard
hive_fixture "$T" "STUDIO_REPO=example/studio" || exit 1
mkdir -p "$T/bin" "$T/state" "$T/studio"
printf '#!/bin/bash\ncase " $* " in *" -K "*) cat >/dev/null;; esac; echo "curl $*" >> "$HIVE_TEST_LOG"; for a in "$@"; do [ "$a" = -w ] && printf 200; done; exit 0\n' > "$T/bin/curl"
printf '#!/bin/bash\ncase "$*" in "pr list"*) echo "[]";; *) exit 1;; esac\n' > "$T/bin/gh"
chmod +x "$T/bin/gh" "$T/bin/curl"; hive_stub_jq "$T/bin"
git init -q "$T/root"; git -C "$T/root" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
export PATH="$T/bin:$PATH" HIVE_STATE_DIR=$T/state HIVE_STUDIO_CACHE=$T/studio REPO_PATH=$T/root HIVE_TEST_LOG=$T/calls.log
hive_require_stub "$T/bin" gh curl
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
S=$T/state; INBOX=$S/msg-inbox.log; : > "$HIVE_TEST_LOG"
echo "HIVE_MSG_TOPIC=hive-testtopic" > "$S/msg.conf"
env_do() { HIVE_ACCOUNT=$1 bash -c '. "$1/hive-env.sh" || exit 1; eval "$2"' _ "$AG" "$2"; }
now=$(date +%s)
iso() { env_do alice "TZ=UTC hive_epoch_fmt $1 +%Y-%m-%dT%H:%M:%SZ"; }
far=$(iso $((now + 4 * 86400))); r5=$(iso $((now + 3600)))
usage() { echo "$1|$2|USAGE|10% 20% $far r5=$r5 agents=1"; }
printf '# queue\ncarol=on\nbob=on\n' > "$T/studio/accounts-active.conf"
tm() { rm -f "$S/triagemaster" "$S"/.tm-unresponsive-*; tmk; }
tmk() { rm -f "$S/triagemaster"; HIVE_ACCOUNT=dave bash "$AG/hive-succession.sh"; }

# 1 viability: carol is top. Her beacon is fresh (under 6 h) but she has been silent 2h30 with an ASK unanswered
{ usage $((now - 600)) bob; usage $((now - 9000)) carol; echo "$((now - 9000))|carol|HELLO|carol"; } > "$INBOX"
check "quiet 2h30, no ASK: still the holder" "$(tm)" carol
echo "$((now - 3000))|bob|ASK|@carol triage is stalled, why?" >> "$INBOX"
check "quiet 2h30 + unanswered ASK to her: next in line" "$(tm)" bob
{ usage $((now - 600)) bob; usage $((now - 9000)) carol; echo "$((now - 1200))|bob|ASK|@carol just now"; } > "$INBOX"
check "ASK under 30 min old: still the holder" "$(tm)" carol
{ usage $((now - 600)) bob; usage $((now - 9000)) carol; echo "$((now - 3000))|bob|ASK|@carol why?"; echo "$((now - 2500))|carol|ANSWER|on it"; } > "$INBOX"
check "she answered (heard 41 min ago): holder" "$(tm)" carol
{ usage $((now - 600)) bob; usage $((now - 9000)) carol; echo "$((now - 3000))|bob|ASK|@bob not for carol"; } > "$INBOX"
check "ASK to someone else does not count" "$(tm)" carol
{ usage $((now - 600)) bob; usage $((now - 9000)) carol; } > "$INBOX"
echo "q1|carol|$((now - 3000))" > "$S/ask-open.txt"
check "own open ASK to her unanswered 50 min: next in line" "$(tm)" bob
rm -f "$S/ask-open.txt"
{ usage $((now - 600)) bob; usage $((now - 5000)) carol; echo "$((now - 3000))|bob|ASK|@carol why?"; } > "$INBOX"
check "heard 83 min ago (under 2 h) + ASK: holder" "$(tm)" carol

base_in() { { usage $((now - 600)) bob; usage $((now - 9000)) carol; echo "$((now - 9000))|carol|HELLO|carol"; } > "$INBOX"; }
# 1b handle tokens, stale and broadcast ASKs, ANSWERs, self, hysteresis
base_in; echo "$((now - 3000))|bob|ASK|@carolyn why?" >> "$INBOX"
check "ASK to @carolyn is not an ASK to carol (prefix handle)" "$(tm)" carol
base_in; echo "$((now - 3000))|bob|ASK|@CAROL: why?" >> "$INBOX"
check "ASK to @CAROL: (case, colon) is an ASK to carol" "$(tm)" bob
base_in; printf '%s|bob\r|ASK|@carol, why?\r\n' "$((now - 3000))" >> "$INBOX"
check "CR on the handle and a comma after @carol still match" "$(tm)" bob
base_in; echo "$((now - 30 * 3600))|bob|ASK|anyone there?" >> "$INBOX"
check "a 30 h old broadcast ASK is ignored" "$(tm)" carol
base_in; echo "$((now - 3000))|bob|ASK|anyone there?" >> "$INBOX"
check "a 50 min old broadcast ASK nobody answered: next in line" "$(tm)" bob
base_in; { echo "$((now - 3000))|bob|ASK|anyone there?"; echo "$((now - 2500))|dave|ANSWER|dave here"; } >> "$INBOX"
check "a broadcast ASK answered by someone else: holder" "$(tm)" carol
# the TM itself: carol's own last-sent marker, not the inbox echo
selfu() { rm -f "$S"/.tm-unresponsive-*; env_do carol 'hive_tm_unresponsive carol && echo unresponsive || echo ok'; }
base_in; grep -v "|carol|" "$INBOX" > "$INBOX.n"; mv "$INBOX.n" "$INBOX"; echo "$((now - 3000))|bob|ASK|@carol why?" >> "$INBOX"
echo $((now - 600)) > "$S/.msg-last-sent"; check "self: sent 10 min ago (listener lagging): never demotes itself" "$(selfu)" ok
echo $((now - 9000)) > "$S/.msg-last-sent"; check "self: sent nothing for 2h30 and an ASK pending" "$(selfu)" unresponsive
rm -f "$S/.msg-last-sent"
# hysteresis: once judged, the verdict holds until it speaks, however the ASK ages out or gets answered
base_in; echo "$((now - 3000))|bob|ASK|@carol why?" >> "$INBOX"; check "flap: judged unresponsive" "$(tm)" bob
base_in; check "flap: ASK gone, still no word from carol: stays out" "$(tmk)" bob
{ usage $((now - 600)) bob; usage $((now - 9000)) carol; echo "$((now - 9000))|carol|HELLO|carol"; echo "$((now - 100))|carol|HELLO|carol"; } > "$INBOX"
check "flap: carol speaks: holder again" "$(tmk)" carol
base_in; check "flap: and one quiet inbox does not depose her again" "$(tmk)" carol
# combined with the voice-runner liveness handover (#129): either one makes the holder non-viable (OR)
base_in; echo "$((now - 3000))|bob|ASK|@carol why?" >> "$INBOX"
printf 'carol %s\n' "$now" > "$S/peer-presence.txt"
check "combined: voice runner live but quiet + ASK: next in line" "$(tm)" bob
base_in; printf 'carol %s\n' "$((now - 3600))" > "$S/peer-presence.txt"
check "combined: voice runner gone 1 h, channel quiet 2h30 but no ASK: next in line (presence alone)" "$(tm)" bob
printf 'carol %s\n' "$now" > "$S/peer-presence.txt"; check "combined: runner live, no ASK: holder" "$(tm)" carol
rm -f "$S/peer-presence.txt"

# 2 liveness HELLO between claude passes: hive-msg.sh hello
hello() { HIVE_ACCOUNT=alice bash "$AG/hive-msg.sh" hello 2>/dev/null; grep -c "alice HELLO" "$HIVE_TEST_LOG"; }
rm -f "$S"/.msg-*; : > "$HIVE_TEST_LOG"; echo $((now - 600)) > "$S/.msg-last-sent"
check "hello: sent 10 min ago: nothing" "$(hello)" 0
echo $((now - 3700)) > "$S/.msg-last-sent"
check "hello: silent 62 min: HELLO" "$(hello)" 1
check "hello: the HELLO counts as a send" "$(hello)" 1
echo $((now - 3700)) > "$S/.msg-last-sent"; HIVE_MSG_NOSEND=1 hello >/dev/null
check "hello: NOSEND sends nothing" "$(grep -c 'alice HELLO' "$HIVE_TEST_LOG")" 1

# 3 headless wrapper calls it between passes: one pass with a stub claude, last send 2 h ago -> a HELLO goes out
ROOT_FIX=$T/repo; mkdir -p "$T/home/.local/bin" "$ROOT_FIX/docs/agents"; echo v1 > "$ROOT_FIX/docs/agents/hive.md"
printf '#!/bin/bash\nexit 0\n' > "$T/home/.local/bin/claude"; chmod +x "$T/home/.local/bin/claude"
cp "$T/bin/curl" "$T/bin/jq" "$T/home/.local/bin/" 2>/dev/null   # the wrapper puts /usr/bin ahead of PATH: keep the stubs first
rm -f "$S"/.msg-*; : > "$HIVE_TEST_LOG"; echo $((now - 7200)) > "$S/.msg-last-sent"
HOME=$T/home HIVE_ACCOUNT=alice HIVE_STATE_DIR=$S REPO_PATH=$ROOT_FIX HIVE_HEADLESS_ONCE=1 PASS_CHECK_SECONDS=1 \
  bash "$AG/hive-at-headless.sh" >/dev/null 2>&1
check "headless: a HELLO between passes" "$(grep -c 'alice HELLO' "$HIVE_TEST_LOG")" 1

# 3b paused wrapper: no heartbeat while at-headless.pause exists (peers must see it silent); the loop never exits, so stop it
rm -f "$S"/.msg-*; : > "$HIVE_TEST_LOG"; echo $((now - 7200)) > "$S/.msg-last-sent"; : > "$T/home/.claude/hive/at-headless.pause" 2>/dev/null || { mkdir -p "$T/home/.claude/hive"; : > "$T/home/.claude/hive/at-headless.pause"; }
HOME=$T/home HIVE_ACCOUNT=alice HIVE_STATE_DIR=$S REPO_PATH=$ROOT_FIX bash "$AG/hive-at-headless.sh" >/dev/null 2>&1 & wp=$!
sleep 3; kill "$wp" 2>/dev/null; wait "$wp" 2>/dev/null; rm -f "$T/home/.claude/hive/at-headless.pause"
check "headless: paused sends no HELLO" "$(grep -c 'alice HELLO' "$HIVE_TEST_LOG")" 0
# 3c one gate: HIVE_HELLO_GATE_SECS governs hello and the heartbeat alike
rm -f "$S"/.msg-*; : > "$HIVE_TEST_LOG"; echo $((now - 1000)) > "$S/.msg-last-sent"
HIVE_HELLO_GATE_SECS=600 HIVE_ACCOUNT=alice bash "$AG/hive-msg.sh" hello >/dev/null 2>&1
check "gate knob: hello honours HIVE_HELLO_GATE_SECS (1000 s >= 600)" "$(grep -c 'alice HELLO' "$HIVE_TEST_LOG")" 1
echo $((now - 1000)) > "$S/.msg-last-sent"; : > "$HIVE_TEST_LOG"
HIVE_HELLO_GATE_SECS=600 HIVE_ACCOUNT=alice bash "$AG/hive-msg.sh" heartbeat >/dev/null 2>&1
check "gate knob: heartbeat honours it too" "$(grep -c 'alice HELLO' "$HIVE_TEST_LOG")" 1
echo $((now - 1000)) > "$S/.msg-last-sent"; : > "$HIVE_TEST_LOG"
HIVE_HELLO_GATE_SECS=1200 HIVE_ACCOUNT=alice bash "$AG/hive-msg.sh" heartbeat >/dev/null 2>&1; HIVE_HELLO_GATE_SECS=1200 HIVE_ACCOUNT=alice bash "$AG/hive-msg.sh" hello >/dev/null 2>&1
check "gate knob: 1000 s < 1200: neither sends" "$(grep -c 'alice HELLO' "$HIVE_TEST_LOG")" 0

# 4 hive_channel_fresh and the tm-check warning
printf '%s|TommyKneeland|USAGE|1%% 2%% x\r\n' "$((now - 3600))" > "$INBOX"
check "channel fresh: peer USAGE with CR line end" "$(env_do alice 'hive_channel_fresh && echo fresh || echo none')" fresh
printf '%s|tommykneeland|USAGE|1%% 2%% x\n' "$((now - 8 * 3600))" > "$INBOX"
w=$(HIVE_ACCOUNT=alice HIVE_TM_CHECK_SKIP_PROCS=1 bash "$AG/hive-tm-check.sh" 2>/dev/null | grep 'no peer USAGE')
printf '%s|TommyKneeland\r|USAGE|1%% 2%% x\n' "$((now - 3600))" > "$INBOX"
check "newest usage: one normalisation (CR, case) in the helper" "$(env_do alice 'hive_newest_usage')" "$((now - 3600)) TommyKneeland"
printf '%s|alice|USAGE|1%% 2%% x\n' "$((now - 60))" >> "$INBOX"
check "newest usage: ignores this account (any case)" "$(env_do ALICE "HIVE_INBOX='$INBOX' hive_newest_usage" 2>/dev/null | cut -d' ' -f2)" "TommyKneeland"
printf '%s|tommykneeland|USAGE|1%% 2%% x\n' "$((now - 8 * 3600))" > "$INBOX"
w=$(HIVE_ACCOUNT=alice HIVE_TM_CHECK_SKIP_PROCS=1 bash "$AG/hive-tm-check.sh" 2>/dev/null | grep 'no peer USAGE')
case $w in *"newest: tommykneeland, 480 min ago"*) check "tm-check names the newest beacon" ok ok;; *) check "tm-check names the newest beacon" "$w" "newest: tommykneeland";; esac
echo "silent-tm: $pass passed, $fail failed"; rm -rf "$T"; [ "$fail" = 0 ]
