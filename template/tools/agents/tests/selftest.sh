#!/bin/bash
# Offline test for hive-selftest.sh (issue #134): each of the six checks passes and fails with injected inputs (screen, gh,
# curl, ping, stack, pass stamp, beacons); hive-msg.sh ping; --daily posts once per ET day at 09:00+, only on the
# triagemaster, and a FAIL raises a FIRE; the beacon tick runs it. No network: gh, curl, screen and hive-msg are stubs.
#   bash tools/agents/tests/selftest.sh
. "$(dirname "$0")/lib.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/hive-selftest-test.XXXXXX") || exit 1
hive_test_guard
hive_fixture "$T" || exit 1
mkdir -p "$T/state" "$T/bin"
git init -q "$T/root"; git -C "$T/root" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
export HIVE_STATE_DIR=$T/state REPO_PATH=$T/root HIVE_ACCOUNT=alice
S=$T/state
iso() { perl -e 'use POSIX; print strftime("%Y-%m-%dT%H:%M:%SZ", gmtime($ARGV[0]))' "$1"; }
RNOW=$(date +%s)
# 2026-11-27 14:00 UTC = 09:00 EST (ET is UTC-5 in November)
ET9=$(perl -MTime::Local -e 'print timegm(0,0,14,27,10,2026)'); ET845=$((ET9 - 900)); NEXTDAY=$((ET9 + 86400))
# stubs: stack list, hive-msg (records sends; ping subcommand = the real one saved aside), gh, curl, screen, ping
cp "$AG/hive-msg.sh" "$AG/hive-msg-real.sh"
cat > "$AG/hive-stack.sh" <<EOF2
#!/bin/bash
[ "\$1" = list ] && cat "$T/stack.list"
EOF2
cat > "$AG/hive-msg.sh" <<EOF2
#!/bin/bash
[ -e "$T/msg.fail" ] && exit 1
echo "\$*" >> "$T/msg.log"
EOF2
cat > "$T/bin/gh" <<EOF2
#!/bin/bash
r=; while [ \$# -gt 0 ]; do [ "\$1" = --repo ] && r=\$2; shift; done
f="$T/prs.\$(echo "\$r" | tr / _)"; [ -e "\$f" ] && cat "\$f" || echo '[]'
EOF2
cat > "$T/bin/curl" <<EOF2
#!/bin/bash
cat "$T/hub.code"
EOF2
cat > "$T/ping.sh" <<EOF2
#!/bin/bash
[ -e "$T/ping.fail" ] && { echo "no message"; exit 1; }; exit 0
EOF2
chmod +x "$T/bin/gh" "$T/bin/curl"
export HIVE_SELFTEST_SCREEN_CMD="cat $T/screen.out" HIVE_SELFTEST_GH=$T/bin/gh HIVE_SELFTEST_CURL=$T/bin/curl
export HIVE_SELFTEST_PING_CMD="bash $T/ping.sh" HUB_URL=https://hub.example
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
st() { bash "$AG/hive-selftest.sh" "$@" 2>&1; }
line() { printf '%s\n' "$OUT" | grep "^$1 $2:" | cut -c1-4; }   # PASS/FAIL of one check in $OUT
run() { OUT=$(st); RC=$?; }

# healthy world
printf 'example/project\nexample/other\n' > "$T/stack.list"
printf 'There are screens on:\n\t111.hive-automerge-project-alice\t(Detached)\n\t222.hive-automerge-other-alice\t(Detached)\n' > "$T/screen.out"
echo "$RNOW" > "$S/.tm-pass-start"
echo 200 > "$T/hub.code"
echo '{}' > "$S/usage-snapshot.json"
{ for p in bob carol dave; do echo "$RNOW|$p|USAGE|10% 20% 2030-01-01T00:00:00Z r5=2030-01-01T00:00:00Z agents=1"; done; } > "$S/msg-inbox.log"
run
check "all pass: exit 0" "$RC" 0
check "all pass: summary" "$(printf '%s\n' "$OUT" | tail -n 1)" "selftest: 6/6 PASS, 0 FAIL"
check "all pass: six PASS lines" "$(printf '%s\n' "$OUT" | grep -c '^PASS ')" 6

# 1 automergers
printf 'There are screens on:\n\t111.hive-automerge-project-alice\t(Detached)\n\t222.hive-automerge-other-alicex\t(Detached)\n' > "$T/screen.out"
run; check "automerger missing: FAIL" "$(line FAIL automergers)" FAIL; check "automerger missing: exit 1" "$RC" 1
check "automerger missing: names the repo" "$(printf '%s\n' "$OUT" | grep -c 'automergers:.*example/other')" 1
printf '' > "$T/stack.list"; run; check "empty stack: FAIL" "$(line FAIL automergers)" FAIL
printf 'example/project\nexample/other\n' > "$T/stack.list"
printf '\t111.hive-automerge-project-alice\t(Detached)\n\t222.hive-automerge-other-alice\t(Detached)\n' > "$T/screen.out"
# 2 tm-pass
echo $((RNOW - 7200 - 600)) > "$S/.tm-pass-start"; run
check "stale pass: FAIL" "$(line FAIL tm-pass)" FAIL
echo $((RNOW - 3000)) > "$S/.tm-pass-start"; run; check "pass 50 min old: PASS" "$(line PASS tm-pass)" PASS
rm -f "$S/.tm-pass-start"; run; check "no pass stamp: FAIL" "$(line FAIL tm-pass)" FAIL
echo "$RNOW" > "$S/.tm-pass-start"
# 3 reviews
old=$(iso $((RNOW - 7300))); new=$(iso $((RNOW - 600)))
echo "[{\"number\":7,\"createdAt\":\"$old\",\"isDraft\":false,\"labels\":[]}]" > "$T/prs.example_other"; run
check "unreviewed 2h+ PR: FAIL" "$(line FAIL reviews)" FAIL
check "unreviewed PR: names it" "$(printf '%s\n' "$OUT" | grep -c 'example/other#7')" 1
echo "[{\"number\":7,\"createdAt\":\"$old\",\"isDraft\":false,\"labels\":[{\"name\":\"review-passed\"}]},{\"number\":8,\"createdAt\":\"$old\",\"isDraft\":true,\"labels\":[]},{\"number\":9,\"createdAt\":\"$new\",\"isDraft\":false,\"labels\":[]}]" > "$T/prs.example_other"; run
check "labelled, draft and young PRs: PASS" "$(line PASS reviews)" PASS
echo 'not json' > "$T/prs.example_project"; run; check "unreadable PR list: FAIL" "$(line FAIL reviews)" FAIL
rm -f "$T"/prs.*
# 4 channel
touch "$T/ping.fail"; run; check "channel silent: FAIL" "$(line FAIL channel)" FAIL; rm -f "$T/ping.fail"
# 5 hub
echo 503 > "$T/hub.code"; run; check "hub 503: FAIL" "$(line FAIL hub)" FAIL
echo 200 > "$T/hub.code"; HUB_URL= run; check "no HUB_URL: FAIL" "$(line FAIL hub)" FAIL
echo "HUB_URL=https://hub.example" > "$S/hub.conf"; HUB_URL= run; check "HUB_URL from hub.conf: PASS" "$(line PASS hub)" PASS; rm -f "$S/hub.conf"
# 6 beacons
{ echo "$RNOW|bob|USAGE|10% 20% 2030-01-01T00:00:00Z r5=2030-01-01T00:00:00Z agents=1"
  echo "$((RNOW - 86400))|carol|USAGE|10% 20% 2030-01-01T00:00:00Z r5=2030-01-01T00:00:00Z agents=1"; } > "$S/msg-inbox.log"; run
check "stale and missing beacons: FAIL" "$(line FAIL beacons)" FAIL
check "beacons: names carol and dave" "$(printf '%s\n' "$OUT" | grep -c 'beacons:.*carol.*dave')" 1
{ for p in bob carol dave; do echo "$RNOW|$p|USAGE|10% 20% 2030-01-01T00:00:00Z r5=2030-01-01T00:00:00Z agents=1"; done; } > "$S/msg-inbox.log"
run; check "healthy again" "$RC" 0

# hive-msg.sh ping (the real script, curl on PATH is a stub)
echo "HIVE_MSG_TOPIC=hive-testtopic" > "$S/msg.conf"
printf '#!/bin/bash\ncat "%s/curl.out"\n' "$T" > "$T/bin/curl"
PATH=$T/bin:$PATH hive_require_stub "$T/bin" curl
echo '{"id":"a","time":1,"event":"message","message":"bob HELLO"}' > "$T/curl.out"
PATH=$T/bin:$PATH bash "$AG/hive-msg-real.sh" ping >/dev/null 2>&1; check "msg ping: a recent message answers" "$?" 0
echo '{"id":"a","event":"open"}' > "$T/curl.out"
PATH=$T/bin:$PATH bash "$AG/hive-msg-real.sh" ping >/dev/null 2>&1; check "msg ping: only an open event is silence" "$?" 1
rm -f "$S/msg.conf"; printf '#!/bin/bash\ncat "%s/hub.code"\n' "$T" > "$T/bin/curl"

# --daily
echo alice > "$S/triagemaster"
sent() { [ -f "$T/msg.log" ] || { echo 0; return; }; grep -c "^send $1 " "$T/msg.log"; true; }
daily() { HIVE_NOW=$1 HIVE_ACCOUNT=${ACCT:-alice} bash "$AG/hive-selftest.sh" --daily >/dev/null 2>&1; }
echo "$ET9" > "$S/.tm-pass-start"
daily $ET845
check "before 09:00 ET: nothing posted" "$(sent INFO)" 0
check "before 09:00 ET: no stamp" "$([ -e "$S/.selftest-day" ] && echo yes || echo no)" no
daily $ET9
check "09:00 ET: digest posted" "$(sent INFO)" 1
check "09:00 ET: digest text" "$(grep '^send INFO ' "$T/msg.log" | cut -c1-52)" "send INFO selftest 2026-11-27: 6/6 PASS, 0 FAIL"
check "healthy: no FIRE" "$(sent FIRE)" 0
check "stamp holds the ET day" "$(cat "$S/.selftest-day")" 2026-11-27
check "outbox DIGEST" "$(grep -c '^\[DIGEST\] selftest 2026-11-27' "$S/outbox.log")" 1
daily $((ET9 + 600)); daily $((ET9 + 3600))
check "once per day: not repeated" "$(sent INFO)" 1
echo "$NEXTDAY" > "$S/.tm-pass-start"; daily $NEXTDAY
check "next ET day: posts again" "$(sent INFO)" 2
# a FAIL raises a FIRE (hub down) and still posts the digest
rm -f "$S/.selftest-day"; echo 500 > "$T/hub.code"; : > "$T/msg.log"; rm -f "$S/outbox.log"
echo "$ET9" > "$S/.tm-pass-start"; daily $ET9
check "FAIL: one FIRE" "$(sent FIRE)" 1
check "FAIL: FIRE text" "$(grep '^send FIRE ' "$T/msg.log" | cut -c1-39)" "send FIRE selftest FAIL 2026-11-27: hub"
check "FAIL: outbox FIRE" "$(grep -c '^\[FIRE\]' "$S/outbox.log")" 1
check "FAIL: digest carries the FAIL" "$(grep -c '^send INFO .*5/6 PASS, 1 FAIL; hub: ' "$T/msg.log")" 1
check "FAIL: stamped" "$(cat "$S/.selftest-day")" 2026-11-27
# a FIRE that cannot be sent retries on the next tick, without a digest or stamp
rm -f "$S/.selftest-day"; : > "$T/msg.log"; touch "$T/msg.fail"; daily $ET9
check "FIRE send failed: no stamp" "$([ -e "$S/.selftest-day" ] && echo yes || echo no)" no
rm -f "$T/msg.fail"; daily $ET9
check "FIRE retried next tick" "$(sent FIRE)" 1
echo 200 > "$T/hub.code"
# not the triagemaster: nothing
rm -f "$S/.selftest-day"; : > "$T/msg.log"; echo 500 > "$T/hub.code"; ACCT=bob daily $ET9; ACCT=alice
check "non-TM: no post" "$(grep -c . "$T/msg.log")" 0
check "non-TM: no stamp" "$([ -e "$S/.selftest-day" ] && echo yes || echo no)" no
echo 200 > "$T/hub.code"
# the beacon tick runs it
cp "$HIVE_TEST_SRC/hive-selftest.sh" "$AG/hive-selftest.sh"; : > "$T/msg.log"; rm -f "$S/.selftest-day"
HIVE_NOW=$ET9 HIVE_ACCOUNT=alice bash "$AG/hive-beacon.sh" >/dev/null 2>&1
check "beacon tick runs the daily self-test" "$(sent INFO)" 1
echo "selftest: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
