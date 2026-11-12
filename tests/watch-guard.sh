#!/bin/bash
# hive-watch-guard.sh: blocks a stop in AT mode with no watcher running; silent in MT mode, on a repeat stop,
# and while a watcher runs. Usage: bash tests/watch-guard.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/hive-guard.XXXXXX")" && pwd); trap 'kill $W 2>/dev/null; rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home" HIVE_ACCOUNT=tester HIVE_STATE_DIR="$X/state"; mkdir -p "$HOME" "$X/ws/tools" "$X/ws/.scratch"
cp -R "$HERE/template/tools/agents" "$X/ws/tools/agents"; cp "$X/ws/tools/agents/accounts/example-dev.conf" "$X/ws/tools/agents/accounts/tester.conf"
printf 'TRACKER=local\nTRACKER_DIR=.scratch\nPRIVATE=1\n' > "$X/ws/hive.conf"
G="$X/ws/tools/agents/hive-watch-guard.sh"
out=$(echo '{}' | bash "$G"); echo "$out" | grep -q '"decision":"block"' && ok "AT mode, no watcher: stop is blocked" || bad "no block without a watcher: $out"
echo "$out" | grep -q 'hive-triage-watch.sh' && ok "the reason names the relaunch command" || bad "reason lacks the command"
out=$(echo '{"stop_hook_active":true}' | bash "$G"); [ -z "$out" ] && ok "a repeat stop is never blocked (no loop)" || bad "blocked a repeat stop"
mkdir -p "$X/state"; echo MT > "$X/state/at-mode"; out=$(echo '{}' | bash "$G"); [ -z "$out" ] && ok "MT mode: silent" || bad "blocked in MT mode"
echo AT > "$X/state/at-mode"
cp "$HERE/template/tools/agents/hive-triage-watch.sh" "$X/ws/tools/agents/hive-triage-watch.sh.bak"
printf '#!/bin/bash\nsleep 30\n' > "$X/ws/tools/agents/hive-triage-watch.sh"; bash "$X/ws/tools/agents/hive-triage-watch.sh" & W=$!
sleep 1; out=$(echo '{}' | bash "$G"); [ -z "$out" ] && ok "watcher running: silent" || bad "blocked while the watcher runs"
[ $fail = 0 ] && echo PASS || { echo FAIL; exit 1; }
