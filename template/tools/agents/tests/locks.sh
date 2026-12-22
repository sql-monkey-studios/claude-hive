#!/bin/bash
# Offline test for hive_lock / hive_unlock (hive-env.sh, #616): a lock does not depend on mkdir failing for the loser, so every
# case here runs with a mkdir on PATH that always exits 0.   bash tools/agents/tests/locks.sh
. "$(dirname "$0")/lib.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/hive-locks-test.XXXXXX") || exit 1
hive_test_guard
hive_fixture "$T" || exit 1
mkdir -p "$T/state"
real_mkdir=$(command -v mkdir)
hive_stub_mkdir "$T/nomkdir" || exit 1
export PATH="$T/nomkdir:$PATH" HIVE_STATE_DIR=$T/state HIVE_ACCOUNT=alice
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
L=$T/state/test.lock
# call <helper>: its exit code, from a fresh shell (each taker is its own process)
call() { bash -c '. "$1/hive-env.sh" >/dev/null 2>&1 || exit 9; "$2" "$3" 2>/dev/null; echo $?' _ "$AG" "$1" "$L"; }
there() { [ -e "$L" ] && echo yes || echo no; }

check "first taker gets the lock" "$(call hive_lock)" 0
check "second taker is refused" "$(call hive_lock)" 1
check "unlock succeeds" "$(call hive_unlock)" 0
check "unlock removes the lock" "$(there)" no
check "free again after unlock" "$(call hive_lock)" 0
call hive_unlock >/dev/null
check "unlock with nothing held succeeds" "$(call hive_unlock)" 0
# a lock directory left behind by the mkdir locks of an older install
"$real_mkdir" "$L"
check "a leftover lock directory counts as held" "$(call hive_lock)" 1
check "unlock removes a leftover lock directory" "$(call hive_unlock)$(there)" 0no
echo "locks: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
