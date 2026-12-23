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
# the callers that no other test runs with that mkdir (#616)
# hive-msg.sh's inbox lock waits for a held lock, then takes it over; sleeps are counted, not slept
rm -f "$L"
msg_lock() { bash -c '. "$1/hive-env.sh" >/dev/null 2>&1 || exit 9; eval "$(sed -n "/^lock_take()/,/^}/p" "$1/hive-msg.sh")"
  n=0; sleep() { n=$((n+1)); }; LOCKD=$2; lock_take 2>/dev/null; echo "$? $n"' _ "$AG" "$L"; }
check "hive-msg: a free inbox lock is taken at once" "$(msg_lock)" "0 0"
check "hive-msg: a held inbox lock is waited for, then taken over" "$(msg_lock)" "0 29"
# hive-resume.sh starts nothing while another run holds the lock. A copy of the script beside a hive-env.sh that says the work is
# stalled and replaces claude, screen and the outbox, so nothing real can start
R=$T/resume; "$real_mkdir" -p "$R"; cp "$AG/hive-resume.sh" "$R/"
cat > "$R/hive-env.sh" <<EOF
. "$AG/hive-env.sh" || return 1
hive_limit_stalled() { return 0; }
claude() { echo ran >> "$R/ran"; }
screen() { :; }
hive_outbox() { :; }
export PATH="$T/nomkdir:\$PATH"
EOF
: > "$T/state/resume.lock"; bash "$R/hive-resume.sh" >/dev/null 2>&1
check "hive-resume: a held lock starts no run" "$([ -e "$R/ran" ] && echo yes || echo no)" no
rm -f "$T/state/resume.lock"; bash "$R/hive-resume.sh" >/dev/null 2>&1
check "hive-resume: a free lock starts one run" "$(grep -c ran "$R/ran" 2>/dev/null)" 1
check "hive-resume: the lock is released" "$([ -e "$T/state/resume.lock" ] && echo yes || echo no)" no
echo "locks: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
