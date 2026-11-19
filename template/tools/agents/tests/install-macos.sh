#!/bin/bash
# Offline tests for hive-install-macos.sh, hive-supervisor.sh and the headless hive-keepalive.sh (issue #389). Everything runs in a
# temp HOME / HIVE_STATE with stubbed launchctl, open, screen and claude on PATH: no real LaunchAgent, screen or session is touched.
#   bash tools/agents/tests/install-macos.sh
. "$(dirname "$0")/lib.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/hive-macos-test.XXXXXX") || exit 1; trap 'rm -rf "$T"' EXIT
hive_fixture "$T" || exit 1
git init -q "$T/repo"
mkdir -p "$T/home" "$T/state" "$T/la" "$T/bin"
export HOME=$T/home HIVE_STATE_DIR=$T/state REPO_PATH=$T/repo HIVE_ACCOUNT=alice HIVE_LAUNCH_DIR=$T/la
S=$T/state; LA=$T/la; CALLS=$T/calls.log; SCREENS=$T/screens.txt; : > "$CALLS"; : > "$SCREENS"
# stubs: launchctl/open/osascript only log; screen keeps a fake session list (-dmS adds, -ls lists, -X quit removes); claude logs args and env
for c in launchctl open osascript; do printf '#!/bin/bash\necho "%s $*" >> "%s"\n' "$c" "$CALLS" > "$T/bin/$c"; done
cat > "$T/bin/screen" <<EOF2
#!/bin/bash
echo "screen \$*" >> "$CALLS"
case \$1 in
  -dmS) echo "\$2" >> "$SCREENS";;
  -ls) while read -r n; do echo "	123.\$n	(Detached)"; done < "$SCREENS";;
  -S) [ "\$3" = -X ] && grep -vx "\$2" "$SCREENS" > "$SCREENS.n"; mv "$SCREENS.n" "$SCREENS" 2>/dev/null;;
esac
exit 0
EOF2
cat > "$T/bin/claude" <<EOF2
#!/bin/bash
{ echo "claude \$*"; echo "CLAUDECODE=\${CLAUDECODE:-unset} CLAUDE_CODE_X=\${CLAUDE_CODE_X:-unset} HIVE_SESSION=\${HIVE_SESSION:-}"; } >> "$T/claude.log"
exit 0
EOF2
chmod +x "$T"/bin/*
export PATH=$T/bin:$PATH
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
has()   { if grep -qF -- "$3" "$2" 2>/dev/null; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: '$3' not in $2"; fi; }
hasnt() { if grep -qF -- "$3" "$2" 2>/dev/null; then fail=$((fail+1)); echo "FAIL $1: '$3' found in $2"; else pass=$((pass+1)); fi; }
I=$AG/hive-install-macos.sh
LABEL=local.hive-project-alice-boot; PLIST=$LA/$LABEL.plist; CMD=$S/hive-boot.command

# an old hand-made keepalive agent for this account and repo, one for another account, one that is not a hive job
printf '<plist><dict><key>Label</key><string>com.me.hive-project-alice</string><key>EnvironmentVariables</key><dict><key>HIVE_ACCOUNT</key><string>alice</string></dict><key>WorkingDirectory</key><string>%s</string></dict></plist>\n' "$T/repo" > "$LA/com.me.hive-project-alice.plist"
printf '<plist><dict><key>Label</key><string>com.me.hive-project-bob</string><key>EnvironmentVariables</key><dict><key>HIVE_ACCOUNT</key><string>bob</string></dict></dict></plist>\n' > "$LA/com.me.hive-project-bob.plist"
printf '<plist/>\n' > "$LA/com.other.thing.plist"

# safety: the scripts must reach the stubs, never a real launchctl or screen. Prove it before anything runs for real.
for c in launchctl screen open claude; do [ "$(PATH=$PATH bash -c "command -v $c")" = "$T/bin/$c" ] || { echo "FAIL stub for $c is not first on PATH; aborting"; exit 1; }; done
out=$(bash "$I" 2>&1); check "install: exit" "$?" 0
[ -s "$CALLS" ] || { echo "FAIL the launchctl stub was not used; aborting"; exit 1; }
[ -f "$PLIST" ] && pass=$((pass+1)) || { fail=$((fail+1)); echo "FAIL plist missing"; }
[ -x "$CMD" ] && pass=$((pass+1)) || { fail=$((fail+1)); echo "FAIL command missing or not executable"; }
has "plist label" "$PLIST" "<key>Label</key><string>$LABEL</string>"
has "plist runs open" "$PLIST" "<string>/usr/bin/open</string><string>-a</string><string>Terminal</string><string>$CMD</string>"
has "plist RunAtLoad" "$PLIST" "<key>RunAtLoad</key><true/>"
hasnt "plist has no KeepAlive (a bash job under launchd hits TCC)" "$PLIST" "KeepAlive"
has "command shebang" "$CMD" "#!/bin/bash"
has "command unsets CLAUDE env" "$CMD" "CLAUDE[A-Z0-9_]*"
has "command starts one supervisor screen" "$CMD" "screen -dmS hive-supervisor-alice bash -l $T/repo/tools/agents/hive-supervisor.sh"
has "command guards a second screen" "$CMD" "grep -q '\\.hive-supervisor-alice[[:space:]]'"
has "command closes its window" "$CMD" "tell application \\\"Terminal\\\" to close"
has "command sets the account" "$CMD" "HIVE_ACCOUNT=alice"
bash -n "$CMD" && pass=$((pass+1)) || { fail=$((fail+1)); echo "FAIL command is not valid bash"; }
plutil -lint "$PLIST" >/dev/null 2>&1 || ! command -v plutil >/dev/null && pass=$((pass+1)) || { fail=$((fail+1)); echo "FAIL plutil -lint"; }
[ ! -e "$LA/com.me.hive-project-alice.plist" ] && pass=$((pass+1)) || { fail=$((fail+1)); echo "FAIL old hand-made alice agent kept"; }
[ -e "$LA/com.me.hive-project-bob.plist" ] && [ -e "$LA/com.other.thing.plist" ] && pass=$((pass+1)) || { fail=$((fail+1)); echo "FAIL removed another account's or a non-hive agent"; }
has "old agent unloaded by its label" "$CALLS" "launchctl bootout gui/$(id -u)/com.me.hive-project-alice"
has "new job bootstrapped" "$CALLS" "launchctl bootstrap gui/$(id -u) $PLIST"

# a neighbouring job whose name merely contains project-alice must survive (substring match would hit hive-webproject-alice)
printf '<plist><dict><key>Label</key><string>com.me.hive-webproject-alice</string><key>EnvironmentVariables</key><dict><key>HIVE_ACCOUNT</key><string>alice</string></dict></dict></plist>\n' > "$LA/com.me.hive-webproject-alice.plist"
bash "$I" >/dev/null 2>&1
[ -e "$LA/com.me.hive-webproject-alice.plist" ] && pass=$((pass+1)) || { fail=$((fail+1)); echo "FAIL install removed hive-webproject-alice"; }

# idempotent: a second run leaves the same two files, byte for byte, and reloads once more
c1=$(cat "$PLIST" "$CMD" | cksum); out=$(bash "$I" 2>&1); check "reinstall: exit" "$?" 0
check "reinstall: identical files" "$(cat "$PLIST" "$CMD" | cksum)" "$c1"
check "reinstall: one plist for this hive" "$(ls "$LA" | grep -c "^$LABEL")" 1
check "reinstall: unloads before bootstrap" "$(grep -c "bootout gui/$(id -u)/$LABEL" "$CALLS")" 3

# --no-load writes the files without touching launchd
: > "$CALLS"; rm -f "$PLIST" "$CMD"; bash "$I" --no-load >/dev/null 2>&1
check "--no-load: files written" "$([ -f "$PLIST" ] && [ -f "$CMD" ] && echo y)" y
check "--no-load: launchctl untouched" "$(grep -c launchctl "$CALLS")" 0

# uninstall removes both
bash "$I" --uninstall >/dev/null 2>&1; check "uninstall: exit" "$?" 0
check "uninstall: plist gone" "$([ -e "$PLIST" ] && echo y || echo n)" n
check "uninstall: command gone" "$([ -e "$CMD" ] && echo y || echo n)" n
has "uninstall: unloads the job" "$CALLS" "launchctl bootout gui/$(id -u)/$LABEL"
bash "$I" --uninstall >/dev/null 2>&1; check "uninstall twice: exit" "$?" 0
[ -e "$LA/com.me.hive-webproject-alice.plist" ] && pass=$((pass+1)) || { fail=$((fail+1)); echo "FAIL uninstall removed hive-webproject-alice"; }

# supervisor: restarts a missing screen, leaves a running one alone
SUP=$AG/hive-supervisor.sh
export HIVE_SUPERVISOR_KINDS="msg automerge beacon"
printf 'hive-msg-alice\nhive-beacon-alice\n' > "$SCREENS"; : > "$CALLS"
echo 99999999 > "$S/keepalive.pid"   # dead pid: the keepalive must be restarted
CLAUDECODE=1 bash "$SUP" --once; check "supervisor: exit" "$?" 0
has "supervisor: starts the missing automerge screen" "$CALLS" "screen -dmS hive-automerge-alice"
has "supervisor: automerge runs the supervisor script" "$CALLS" "exec bash $T/repo/tools/agents/windows/hive-supervise.sh automerge"
check "supervisor: msg not restarted" "$(grep -c 'dmS hive-msg-alice' "$CALLS")" 0
check "supervisor: beacon not restarted" "$(grep -c 'dmS hive-beacon-alice' "$CALLS")" 0
has "supervisor: wipes dead screens" "$CALLS" "screen -wipe"
has "supervisor: starts the keepalive" "$CALLS" "screen -dmS hive-keepalive-alice"
has "supervisor: keepalive runs headless" "$CALLS" "exec bash $T/repo/tools/agents/hive-keepalive.sh --headless"
# everything up and a live keepalive: nothing to do
: > "$CALLS"; printf 'hive-msg-alice\nhive-beacon-alice\nhive-automerge-alice\nhive-keepalive-alice\n' > "$SCREENS"
# hive_keepalive_running checks the pid's command line for hive-keepalive.sh: run a sleeper that carries that name
printf "#!/bin/bash\nsleep 30\n" > "$T/hive-keepalive.sh"; bash "$T/hive-keepalive.sh" & KP=$!; echo "$KP" > "$S/keepalive.pid"
bash "$SUP" --once
check "supervisor: all up, nothing started" "$(grep -c 'dmS' "$CALLS")" 0
kill "$KP" 2>/dev/null; wait "$KP" 2>/dev/null
unset HIVE_SUPERVISOR_KINDS

# headless keepalive: claude -p with the prompt, CLAUDE* env dropped, extra args file honoured, one run with ONCE
rm -f "$S/keepalive.pid"; printf '# comment\n--model\nsonnet\n\n' > "$S/keepalive-args.txt"
CLAUDECODE=1 CLAUDE_CODE_X=1 HIVE_KEEPALIVE_ONCE=1 bash "$AG/hive-keepalive.sh" --headless >/dev/null 2>&1; check "headless: exit" "$?" 0
has "headless: claude -p" "$T/claude.log" "claude -p "
has "headless: skip-permissions" "$T/claude.log" "--dangerously-skip-permissions"
has "headless: extra args" "$T/claude.log" "--model sonnet"
has "headless: prompt is the AT prompt" "$T/claude.log" "HEADLESS RUN (keepalive)"
has "headless: CLAUDE env dropped, always-on set" "$T/claude.log" "CLAUDECODE=unset CLAUDE_CODE_X=unset HIVE_SESSION=always-on"
check "headless: pid file removed on exit" "$([ -e "$S/keepalive.pid" ] && echo y || echo n)" n
check "headless: --print-prompt still prints" "$(bash "$AG/hive-keepalive.sh" --print-prompt | head -c 1 | wc -c | tr -d ' ')" 1

# TERM during the back-off exits at once, not after the sleep; keepalive.pid is cleaned up
printf '#!/bin/bash\nexit 0\n' > "$T/bin/claude"; chmod +x "$T/bin/claude"; rm -f "$S/keepalive.pid"
HEADLESS_BACKOFF=600 bash "$AG/hive-keepalive.sh" --headless >/dev/null 2>&1 & KP=$!
i=0; while [ ! -s "$S/keepalive.pid" ] && [ "$i" -lt 50 ]; do sleep 0.2; i=$((i+1)); done; sleep 1   # claude (stub) has exited: now in the back-off
kill -TERM "$KP"; t0=$(date +%s); i=0; while kill -0 "$KP" 2>/dev/null && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i+1)); done
kill -0 "$KP" 2>/dev/null && { fail=$((fail+1)); echo "FAIL TERM during back-off did not exit within 5s"; kill -KILL "$KP"; } || pass=$((pass+1))
wait "$KP" 2>/dev/null
check "term: pid file removed" "$([ -e "$S/keepalive.pid" ] && echo y || echo n)" n
HEADLESS_BACKOFF=600 bash "$AG/hive-keepalive.sh" --headless >/dev/null 2>&1 & KP=$!; sleep 2
kill -HUP "$KP"; i=0; while kill -0 "$KP" 2>/dev/null && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i+1)); done
kill -0 "$KP" 2>/dev/null && { fail=$((fail+1)); echo "FAIL HUP did not exit"; kill -KILL "$KP"; } || pass=$((pass+1))
wait "$KP" 2>/dev/null

echo "install-macos: $pass passed, $fail failed"; [ "$fail" = 0 ]
