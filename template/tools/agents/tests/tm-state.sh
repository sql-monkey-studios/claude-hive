#!/bin/bash
# Offline test for hive-tm-state.sh (issue #149): the TM's state record (tm-state.json), the auto-assign of ready tickets nobody
# took after the nudge window (headroom, reserve, stale and out accounts skipped), note/offer, open ASKs, the review queue, and the
# orders from the hub chat (assign, release, merge: never a PR that failed the review gate). gh and hive-msg are stubs, no network.
#   bash tools/agents/tests/tm-state.sh
. "$(dirname "$0")/lib.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/hive-tmstate-test.XXXXXX") || exit 1
hive_test_guard
hive_fixture "$T" || exit 1
mkdir -p "$T/state" "$T/bin"
git init -q "$T/root"; git -C "$T/root" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
cat > "$T/bin/gh" <<'STUB'
#!/bin/bash
echo "$*" >> "$HIVE_TEST_LOG"
case "$*" in
  "issue list"*) cat "$HIVE_TEST_ISSUES";;
  "pr list"*) cat "$HIVE_TEST_PRS";;
  "issue edit"*) [ -e "$HIVE_TEST_DIR/edit.fail" ] && exit 1; exit 0;;
  "issue view"*) echo "bob";;
  "pr view"*) cat "$HIVE_TEST_DIR/pr-$3.labels" 2>/dev/null; exit 0;;
  "pr merge"*) exit 0;;
  "api graphql"*) echo "false feat/x";;
  "api repos/"*) echo "reviewer";;
  *) exit 1;;
esac
STUB
chmod +x "$T/bin/gh"
cat > "$AG/hive-msg.sh" <<EOF2
#!/bin/bash
echo "msg \$*" >> "$T/calls.log"
EOF2
export PATH="$T/bin:$PATH" HIVE_STATE_DIR=$T/state REPO_PATH=$T/root HIVE_TEST_LOG=$T/gh.log HIVE_TEST_DIR=$T HIVE_TEST_ISSUES=$T/issues.json HIVE_TEST_PRS=$T/prs.json
hive_require_stub "$T/bin" gh
HIVE_ACCOUNT=alice . "$AG/hive-env.sh" || exit 1
now=$(date -u +%s); export HIVE_NOW=$now
iso() { TZ=UTC hive_fmt "$1" +%Y-%m-%dT%H:%M:%SZ; }
far=$(iso $((now + 4 * 86400))); r5=$(iso $((now + 7200)))
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
st() { HIVE_ACCOUNT=${ACCT:-alice} bash "$AG/hive-tm-state.sh" "$@"; }
j() { jq -r "$1" "$T/state/tm-state.json"; }
echo alice > "$T/state/triagemaster"
echo "{\"rate_limits\":{\"five_hour\":{\"used_percentage\":10,\"resets_at\":$((now+7200))},\"seven_day\":{\"used_percentage\":34,\"resets_at\":$((now+400000))}}}" > "$T/state/usage-snapshot.json"
# beacons: bob fresh and light, carol stale (3 h old), dave (reserve) fresh
printf '%s|bob|USAGE|10%% 20%% %s r5=%s agents=1 at=%s\n' "$now" "$far" "$r5" "$(iso "$now")" > "$T/state/msg-inbox.log"
printf '%s|carol|USAGE|10%% 20%% %s r5=%s agents=1 at=%s\n' "$((now-10800))" "$far" "$r5" "$(iso $((now-10800)))" >> "$T/state/msg-inbox.log"
printf '%s|dave|USAGE|1%% 1%% %s r5=%s agents=0 at=%s\n' "$now" "$far" "$r5" "$(iso "$now")" >> "$T/state/msg-inbox.log"
printf '%s|bob|ASK|@alice [q111] can bob merge #7 now?\n%s|carol|ASK|@alice [q222] old question\n%s|alice|ANSWER|[q222] yes\n' "$((now-600))" "$((now-900))" "$((now-800))" >> "$T/state/msg-inbox.log"
cat > "$T/issues.json" <<'J'
[{"number":1,"title":"Ready one","labels":[{"name":"ready-for-agent"},{"name":"p2"}],"assignees":[],"createdAt":"2026-01-01T00:00:00Z"},
 {"number":2,"title":"Alice has it","labels":[{"name":"ready-for-agent"}],"assignees":[{"login":"alice"}],"createdAt":"2026-01-01T00:00:00Z"},
 {"number":3,"title":"Ready three","labels":[{"name":"ready-for-agent"},{"name":"conflict-risk"}],"assignees":[],"createdAt":"2026-01-01T00:00:00Z"},
 {"number":4,"title":"Not ready","labels":[{"name":"needs-triage"}],"assignees":[],"createdAt":"2026-01-01T00:00:00Z"}]
J
cat > "$T/prs.json" <<'J'
[{"number":7,"title":"Fix seven","author":{"login":"bob"},"createdAt":"2026-01-01T00:00:00Z","isDraft":false,"labels":[{"name":"review-blocked"}],"headRefName":"feat/issue-9-x","body":""},
 {"number":8,"title":"Add eight","author":{"login":"carol"},"createdAt":"2026-01-01T00:00:00Z","isDraft":false,"labels":[],"headRefName":"feat/issue-10-y","body":"Closes #3"}]
J

# --- tick 1: inside the nudge window nothing is assigned; the record says why
st tick
check "record written" "$(j .v)" 1
check "holder" "$(j .holder)" alice
check "ticket 3 has a PR: not listed" "$(j '[.unassigned[].number] | join(",")')" 1
check "within window: reason" "$(j '.unassigned[0].reason | startswith("waiting for a taker")')" true
check "no assignment yet" "$(grep -c 'add-assignee' "$T/gh.log")" 0
check "carol beacon stale" "$(j '.workers[] | select(.handle=="carol") | .beaconStale')" true
check "bob beacon fresh" "$(j '.workers[] | select(.handle=="bob") | .beaconStale')" false
check "dave is reserve" "$(j '.workers[] | select(.handle=="dave") | .role')" reserve
check "worker weekly" "$(j '.workers[] | select(.handle=="bob") | .weeklyUsed')" 20
check "review queue: blocked PR held by its author" "$(j '.reviewQueue[] | select(.pr==7) | .holder')" bob
check "review queue: awaiting review held by the TM" "$(j '.reviewQueue[] | select(.pr==8) | .state + "/" + .holder')" "awaiting review/alice"
check "open asks: answered one left out" "$(j '[.asks[].text | test("q111")] | join(",")')" true
check "open asks: count" "$(j '.asks | length')" 1
check "ask age" "$(j '.asks[0].ageSec')" 600

# --- note and offer
st note "filed #50" "reviewing PR 8"
st offer 1 carol "carol is idle"
st tick
check "last action" "$(j .lastAction.text)" "filed #50"
check "activity" "$(j .activity.text)" "reviewing PR 8"
check "offered to" "$(j '.unassigned[0].offeredTo')" carol

# --- tick 2: past the window the offer restarts, then assigns to the account with headroom (bob: fresh, in, not reserve)
export HIVE_NOW=$((now + 31 * 60))
st tick
check "assigned to bob" "$(grep -c 'issue edit 1 --repo example/project --add-assignee bob' "$T/gh.log")" 1
check "never to reserve dave" "$(grep -c 'add-assignee dave' "$T/gh.log")" 0
check "never to stale carol" "$(grep -c 'add-assignee carol' "$T/gh.log")" 0
check "decision recorded" "$(j '.decisions[-1] | "\(.ticket) \(.to)"')" "1 bob"
check "decision reason" "$(j '.decisions[-1].reason | test("headroom")')" true
check "action noted" "$(j '.lastAction.text | startswith("assigned #1 to bob")')" true
check "assigned ticket leaves the list" "$(j '.unassigned | length')" 0

# --- no headroom anywhere: the record says so, nothing is assigned
export HIVE_NOW=$((now + 200 * 60)); : > "$T/gh.log"
# bob's beacon goes stale (hive_beacon reads the real clock) and alice reaches her 5h stop
grep -v '|bob|USAGE|' "$T/state/msg-inbox.log" > "$T/in.tmp"; printf '%s|bob|USAGE|10%% 20%% %s r5=%s agents=1 at=%s\n' "$((now-10800))" "$far" "$r5" "$(iso $((now-10800)))" >> "$T/in.tmp"; mv "$T/in.tmp" "$T/state/msg-inbox.log"
echo "{\"rate_limits\":{\"five_hour\":{\"used_percentage\":95,\"resets_at\":$((now+7200))},\"seven_day\":{\"used_percentage\":34,\"resets_at\":$((now+400000))}}}" > "$T/state/usage-snapshot.json"
st tick
check "stale beacons: no taker" "$(grep -c add-assignee "$T/gh.log")" 0
check "reason names no headroom" "$(j '.unassigned[0].reason | test("no account has headroom")')" true

# --- auto-assign off
export HIVE_NOW=$((now + 31 * 60)); printf '%s|bob|USAGE|10%% 20%% %s r5=%s agents=1 at=%s\n' "$now" "$far" "$r5" "$(iso "$now")" >> "$T/state/msg-inbox.log"
: > "$T/gh.log"; HIVE_TM_AUTOASSIGN=0 st tick
check "auto-assign off" "$(grep -c add-assignee "$T/gh.log")" 0

# --- only the triagemaster writes the record
rm -f "$T/state/tm-state.json"; ACCT=bob st tick; check "non-TM writes nothing" "$([ -e "$T/state/tm-state.json" ] && echo yes || echo no)" no
ACCT=alice

# --- orders from the hub chat
check "order assign" "$(st order assign 5 bob)" "OK: assigned #5 to bob"
check "order assign unknown account" "$(st order assign 5 zed | cut -c1-8)" "REFUSED:"
: > "$T/gh.log"
check "order release" "$(st order release 5 | cut -c1-3)" "OK:"
check "release removes the assignee" "$(grep -c 'remove-assignee bob' "$T/gh.log")" 1
check "release posts RELEASE" "$(grep -c 'msg send RELEASE 5' "$T/calls.log")" 1
: > "$T/gh.log"; echo review-blocked > "$T/pr-7.labels"
check "merge of a review-blocked PR is refused" "$(st order merge 7 | cut -c1-8)" "REFUSED:"
check "blocked PR never merged" "$(grep -c 'pr merge' "$T/gh.log")" 0
: > "$T/pr-8.labels"
check "merge without review-passed is refused" "$(st order merge 8 | cut -c1-8)" "REFUSED:"
check "unpassed PR never merged" "$(grep -c 'pr merge' "$T/gh.log")" 0
echo review-passed > "$T/pr-9.labels"
check "merge of a passed PR" "$(st order merge 9)" "OK: merged PR #9"
check "passed PR merged" "$(grep -c 'pr merge 9' "$T/gh.log")" 1
check "unknown order refused" "$(st order explode 1 | cut -c1-8)" "REFUSED:"
check "non-TM order refused" "$(ACCT=bob st order merge 9 | cut -c1-8)" "REFUSED:"
touch "$T/edit.fail"; check "failed assign is refused" "$(st order assign 5 bob | cut -c1-8)" "REFUSED:"; rm -f "$T/edit.fail"

# --- the beacon tick runs it
rm -f "$T/state/tm-state.json"; HIVE_ACCOUNT=alice bash "$AG/hive-beacon.sh" >/dev/null 2>&1
check "beacon tick writes the record" "$([ -s "$T/state/tm-state.json" ] && echo yes || echo no)" yes
echo "tm-state: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
