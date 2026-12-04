#!/bin/bash
# Test for claude-hive #336: the old hive's kill switch. hive-old-system-off.sh against a throwaway bare repo standing in for
# claude-hive (HIVE_OFF_REMOTE), and hive-watchdog.sh's old_system_off() cut out of it with screen/launchctl/id stubbed, so the
# real machine is never touched:
#  - no marker and no tag: on, and the lookup is remembered for HIVE_OFF_CHECK_SECS (no second lookup inside the window);
#  - the tag appears: off, with the reason, and the marker is written so later checks need no network;
#  - the watchdog stops every hive-* screen but its own and boots out every launchd agent with "hive" in it except the new one's.
#   bash tools/agents/tests/old-system-off.sh
D=$(cd "$(dirname "$0")/.." && pwd)
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/hive-off-test.XXXXXX") && [ -d "$T" ] || { echo "old-system-off: cannot make a scratch dir" >&2; exit 1; }
trap 'rm -rf "$T"' EXIT
G() { git -c user.name=t -c user.email=t@example.com -c init.defaultBranch=main "$@"; }
G init -q --bare "$T/claude-hive.git"
G clone -q "$T/claude-hive.git" "$T/seed" 2>/dev/null
( cd "$T/seed" && echo x > f && G add f && G commit -q -m x && G push -q origin main ) 2>/dev/null
off() { HOME=$T/home HIVE_OFF_REMOTE=$1 HIVE_OFF_CHECK_SECS=${2:-600} bash "$D/hive-old-system-off.sh"; }

why=$(off "$T/claude-hive.git"); check "no tag: on" "$?" "1"
check "the lookup is remembered" "$(test -s "$T/home/.claude/hive/.old-system-off-checked" && echo y)" "y"
( cd "$T/seed" && G tag old-system-off && G push -q origin old-system-off ) 2>/dev/null
why=$(off "$T/claude-hive.git"); check "tag set, inside the window: still on (no lookup)" "$?" "1"
why=$(off "$T/claude-hive.git" 0); check "tag set, window over: off" "$?" "0"
case $why in *"tag old-system-off"*) r=y;; *) r="$why";; esac; check "says why" "$r" "y"
check "marker written" "$(test -f "$T/home/.claude-hive/old-system-off" && echo y)" "y"
why=$(off "$T/nowhere.git" 0); check "marker: off with no network" "$?" "0"
rm -rf "$T/home"; mkdir -p "$T/home/.claude-hive"; echo "hive install moved this machine" > "$T/home/.claude-hive/old-system-off"
why=$(off "$T/nowhere.git"); check "marker from hive install: off" "$why" "hive install moved this machine"

# the watchdog's stop-everything, with the machine stubbed
mkdir -p "$T/bin"
cat > "$T/bin/screen" <<'EOF'
#!/bin/bash
printf 'There are screens on:\n\t101.hive-watchdog-game-alice\t(Detached)\n\t102.hive-beacon-game-alice\t(Detached)\n\t103.hive-automerge-game-alice\t(Detached)\n\t104.other-thing\t(Detached)\n'
EOF
cat > "$T/bin/launchctl" <<'EOF'
#!/bin/bash
if [ "$1" = list ]; then printf 'PID\tStatus\tLabel\n-\t0\tlocal.hive-game-alice-boot\n-\t0\tcom.tkneeland.hive-derelict-login\n-\t0\tdev.claude-hive.daemon\n-\t0\tcom.apple.thing\n'
else echo "$*" >> "$STUB_LOG"; fi
EOF
printf '#!/bin/bash\necho 501\n' > "$T/bin/id"
chmod +x "$T/bin/"*
{
  echo 'stop() { echo "stop $1" >> "$STUB_LOG"; }'
  echo 'log() { :; }; hive_desktop_notify() { :; }'
  sed -n '/^old_system_off() {/,/^}/p' "$D/hive-watchdog.sh"
  echo 'old_system_off; echo "not off" >> "$STUB_LOG"'
} > "$T/wd.sh"
grep -q '^old_system_off() {' "$T/wd.sh" || { echo "old-system-off: old_system_off not found in hive-watchdog.sh" >&2; exit 1; }
run_wd() { : > "$T/stub.log"; HOME=$T/home HIVE_DIR=$D HIVE_OS=Darwin STY=101.hive-watchdog-game-alice STUB_LOG=$T/stub.log PATH="$T/bin:$PATH" bash "$T/wd.sh"; echo $?; }
check "watchdog exits when off" "$(run_wd)" "0"
check "watchdog stops the other hive screens, not its own" "$(grep '^stop' "$T/stub.log" | tr '\n' ' ')" "stop hive-beacon-game-alice stop hive-automerge-game-alice "
check "watchdog boots out the old agents only" "$(grep '^bootout' "$T/stub.log" | tr '\n' ' ')" "bootout gui/501/local.hive-game-alice-boot bootout gui/501/com.tkneeland.hive-derelict-login "
rm -f "$T/home/.claude-hive/old-system-off" "$T/home/.claude/hive/.old-system-off-checked"
HIVE_OFF_REMOTE=$T/nowhere.git; export HIVE_OFF_REMOTE
check "watchdog runs on while the hive is on" "$(run_wd; cat "$T/stub.log")" "0
not off"

echo "old-system-off: $pass passed, $fail failed"
[ "$fail" = 0 ]
