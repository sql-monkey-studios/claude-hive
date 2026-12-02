#!/bin/bash
# hive_orphans_stop stops hive daemons left running outside any screen (2026-12-01): on a Mac, leftovers from screens quit before
# hive_screen_stop held the supervisors' pid locks, so the watchdog's restarts (also onto new hive code) exited every minute and the
# beacon went silent; two automergers ran per repo. Only leftovers go: a daemon in its screen, one with a live parent, a supervisor
# hive-join.sh nohup'd on purpose (recorded in nohup-supervisors.pids) and a process that merely mentions a daemon name all stay.
# Daemon scripts here are fakes under $T/tools/agents named by HIVE_ORPHAN_SCRIPTS, so the real hive is never touched.
#   bash tools/agents/tests/orphans-stop.sh
. "$(dirname "$0")/lib.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/hive-orphans.XXXXXX") || exit 1
hive_test_guard
hive_fixture "$T" || exit 1
command -v screen >/dev/null 2>&1 || { echo "orphans-stop: skipped (no screen)"; exit 0; }
case $(uname -s) in MINGW*|MSYS*|CYGWIN*) echo "orphans-stop: skipped (Windows)"; exit 0;; esac
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
export HIVE_ACCOUNT=bob; . "$AG/hive-env.sh" >/dev/null 2>&1
M=hos$$; tag=hos$$
D=$T/tools/agents; mkdir -p "$D"
trap 'screen -S ${tag} -X quit >/dev/null 2>&1; pkill -f "$M" 2>/dev/null; pkill -f "sleep [34]$$" 2>/dev/null; hive_test_cleanup' EXIT
# fail fast (not hang) when the function under test is missing or broken
type hive_orphans_stop >/dev/null 2>&1 && type hive_orphan_cmd_match >/dev/null 2>&1 || { echo "FAIL hive_orphans_stop/hive_orphan_cmd_match missing"; exit 1; }
# run a command under a hard timeout (secs): a hang is a failure, never a stuck test
tmo() { local s=$1 pid w rc; shift; "$@" & pid=$!; ( sleep "$s"; kill -KILL "$pid" 2>/dev/null ) >/dev/null 2>&1 & w=$!; wait "$pid" 2>/dev/null; rc=$?; kill "$w" 2>/dev/null; return $rc; }
export HIVE_ORPHAN_SCRIPTS="$M-root.sh $M-stubborn.sh $M-screened.sh $M-owned.sh $M-nohup.sh"
mk() { printf '#!/bin/bash\n%s\n' "$2" > "$D/$M-$1.sh"; }
mk root "sleep 4$$ & wait"
mk stubborn 'trap "" TERM HUP; while :; do sleep 1; done'
mk screened "sleep 3$$"
mk owned "sleep 3$$"
mk nohup 'trap "" TERM HUP; while :; do sleep 1; done'
alive() { pgrep -f "$1" >/dev/null 2>&1 && echo alive || echo gone; }
waitfor() { local i; for i in $(seq 1 40); do [ "$(alive "$1")" = alive ] && return 0; sleep 0.1; done; return 1; }
pidof_m() { pgrep -f "$1" 2>/dev/null | head -n 1; }

# match unit cases
m() { HIVE_ORPHAN_SCRIPTS= hive_orphan_cmd_match "$1" && echo yes || echo no; }
check "real daemon line matches" "$(m "bash /g/tools/agents/hive-msg.sh listen")" yes
check "windows/ supervisor matches" "$(m "bash /g/tools/agents/windows/hive-supervise.sh msg")" yes
check "relative path, as the watchdog execs it, matches" "$(m "bash tools/agents/windows/hive-supervise.sh msg")" yes
check "a relative path outside tools/agents does not" "$(m "bash agents/hive-msg.sh")" no
check "node voice runner matches" "$(m "node /g/tools/agents/hive-voice.mjs")" yes
check "an editor on a daemon file does not" "$(m "vim /g/tools/agents/hive-msg.sh")" no
check "a name only mentioned in args does not" "$(m "bash -c echo /g/tools/agents/hive-msg.sh")" no
check "a longer basename does not" "$(m "bash /g/tools/agents/hive-msg.sh.bak")" no
check "a script outside tools/agents does not" "$(m "bash /tmp/hive-msg.sh")" no

# a leftover: a daemon tree whose starter exited (reparented, as a screen's window command is when the screen goes)
( bash "$D/$M-root.sh" & ) ; waitfor "sleep 4$$"
# a leftover that ignores TERM
( bash "$D/$M-stubborn.sh" & ) ; waitfor "$M-stubborn.sh"
# a daemon in its screen: stays
screen -dmS $tag bash "$D/$M-screened.sh"; waitfor "$M-screened.sh"
# a daemon whose parent is alive (this test): stays
bash "$D/$M-owned.sh" & owned=$!; waitfor "$M-owned.sh"
# a supervisor hive-join.sh started on purpose with nohup (reparented, recorded in nohup-supervisors.pids): stays
( bash "$D/$M-nohup.sh" & ) ; waitfor "$M-nohup.sh"
nhpid=$(pgrep -f "bash $D/$M-nohup.sh" | head -n 1); echo "msg $nhpid" > "$HIVE_STATE/nohup-supervisors.pids"
# a pid-1 process whose args merely mention a daemon name: stays
( bash -c "exec -a 'vim $D/$M-root.sh' sleep 3$$" & ) ; waitfor "vim $D/$M-root.sh"
decoy=$(pgrep -f "vim $D/$M-root.sh" | head -n 1)

reaper=$(ps -o ppid= -p "$(pgrep -f "bash $D/$M-root.sh" | head -n 1)" | tr -d ' ')
outf=$T/orph.out
HIVE_ORPHAN_PPIDS="$reaper" HIVE_SCREEN_STOP_SECS=1 tmo 30 hive_orphans_stop > "$outf" 2>/dev/null || check "hive_orphans_stop finishes in time" timeout-or-error ok
out=$(cat "$outf")
sleep 0.5
check "the leftover is stopped" "$(alive "bash $D/$M-root.sh")" gone
check "its child is stopped too" "$(alive "sleep 4$$")" gone
check "a leftover ignoring TERM is killed" "$(alive "$M-stubborn.sh")" gone
check "a daemon in its screen stays" "$(alive "$M-screened.sh")" alive
check "a daemon with a live parent stays" "$(alive "$M-owned.sh")" alive
check "a nohup'd hive-join supervisor stays" "$(kill -0 "$nhpid" 2>/dev/null && echo alive || echo gone)" alive
check "a process only mentioning a daemon name stays" "$(kill -0 "$decoy" 2>/dev/null && echo alive || echo gone)" alive
check "each leftover is reported" "$(printf '%s\n' "$out" | grep -c "$M")" 2
out=$(HIVE_ORPHAN_PPIDS="$reaper" tmo 30 hive_orphans_stop)
check "nothing left: reports nothing" "$out" ""
kill "$owned" "$nhpid" "$decoy" 2>/dev/null
echo "orphans-stop: $pass passed, $fail failed"; [ "$fail" = 0 ]
