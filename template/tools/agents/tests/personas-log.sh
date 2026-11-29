#!/bin/bash
# Personas (issue #182) must never break the channel's parsers: hive-msg.sh listen still files persona-tagged routine lines
# (CLAIM, HELLO) in the inbox as sent, `claimed` still reads a tagged CLAIM, and FIRE/ASK lines wake the TM byte for byte as
# before. Stub curl serves the lines; no network.   bash tools/agents/tests/personas-log.sh
. "$(dirname "$0")/lib.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/hive-persona-test.XXXXXX") && [ -d "$T" ] || exit 1
T=$(cd "$T" && pwd) && case $T in */hive-persona-test.*) ;; *) exit 1;; esac
trap 'kill $LP 2>/dev/null; rm -rf "$T"' EXIT
hive_fixture "$T" || exit 1
mkdir -p "$T/bin" "$T/chan"
cat > "$T/bin/curl" <<'STUB'
#!/bin/bash
cat >/dev/null; cat "$HIVE_TEST_STREAM" 2>/dev/null; exit 0
STUB
chmod +x "$T/bin/curl"
export PATH="$T/bin:$PATH" HIVE_TEST_STREAM=$T/stream.json HIVE_STATE_DIR=$T/chan
echo "HIVE_MSG_TOPIC=hive-testtopic" > "$T/chan/msg.conf"
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
now=$(date -u +%s)
{
  printf '{"id":"m1","time":%s,"event":"message","message":"bob CLAIM 42 (Nova) [s4/100]"}\n' "$now"
  printf '{"id":"m2","time":%s,"event":"message","message":"bob HELLO bob ~Nova [s5/100]"}\n' "$now"
  printf '{"id":"m3","time":%s,"event":"message","message":"bob FIRE peer-silent dave (last message 2026-11-29T10:00:00Z) [s6/100]"}\n' "$now"
} > "$T/stream.json"
HIVE_ACCOUNT=carol bash "$AG/hive-msg.sh" listen & LP=$!
for _ in $(seq 1 150); do [ "$(cat "$T/chan/.msg-last-id" 2>/dev/null)" = "m3" ] && break; sleep 0.1; done
sleep 1; kill $LP 2>/dev/null; wait $LP 2>/dev/null
check "tagged CLAIM filed with its tag, count stripped" "$(grep '|bob|CLAIM|' "$T/chan/msg-inbox.log" | cut -d'|' -f2-)" "bob|CLAIM|42 (Nova)"
check "tagged HELLO filed" "$(grep '|bob|HELLO|' "$T/chan/msg-inbox.log" | cut -d'|' -f2-)" "bob|HELLO|bob ~Nova"
check "a tagged CLAIM is still a claim (claimed reads the issue number first)" "$(HIVE_ACCOUNT=carol bash "$AG/hive-msg.sh" claimed 42 && echo claimed || echo free)" claimed
check "FIRE wakes the TM byte for byte" "$(cat "$T/chan/msg-wake.txt")" "MSG FIRE bob peer-silent dave (last message 2026-11-29T10:00:00Z)"
check "the tagged routine lines woke nobody" "$(grep -c 'Nova' "$T/chan/msg-wake.txt")" 0
echo "personas-log: $pass passed, $fail failed"; [ $fail = 0 ]
