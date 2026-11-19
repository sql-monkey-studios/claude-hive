#!/bin/bash
# hive_limit_stalled: true only when AT mode is on, transcripts are idle for STALL_MINUTES, and the newest ends on a limit
# error. Usage: bash tests/limit-stall.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-stall.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home" HIVE_ACCOUNT=tester HIVE_STATE_DIR="$X/state"; mkdir -p "$HOME" "$X/ws/tools"
cp -R "$HERE/template/tools/agents" "$X/ws/tools/agents"; cp "$X/ws/tools/agents/accounts/example-dev.conf" "$X/ws/tools/agents/accounts/tester.conf"
printf 'TRACKER=local\nTRACKER_DIR=.scratch\nPRIVATE=1\n' > "$X/ws/hive.conf"; mkdir -p "$X/ws/.scratch"
. "$X/ws/tools/agents/hive-env.sh" || { echo "  FAIL hive-env"; exit 1; }
D=$(hive_project_dir); mkdir -p "$D/s1/subagents"; T=$D/s1.jsonl; SUB=$D/s1/subagents/agent-a.jsonl
old() { touch -t "$(date -v-30M +%Y%m%d%H%M 2>/dev/null || date -d '-30 min' +%Y%m%d%H%M)" "$1"; }
echo '{"error":"You'"'"'ve hit your session limit · resets 6:50pm","type":"rate_limit"}' > "$T"
hive_limit_stalled && bad "fresh transcript counted as stalled" || ok "recent activity is not a stall"
old "$T"; hive_limit_stalled && ok "idle + limit error is a stall" || bad "idle + limit error not detected"
echo MT > "$HIVE_STATE/at-mode"; hive_limit_stalled && bad "MT mode still restarts" || ok "MT mode never restarts"
echo AT > "$HIVE_STATE/at-mode"; echo '{"text":"all done"}' > "$T"; old "$T"
hive_limit_stalled && bad "idle without limit error counted" || ok "idle without a limit error is not a stall"
echo '{"text":"waiting"}' > "$T"; old "$T"; echo '{"error":"You'"'"'ve hit your session limit","type":"rate_limit"}' > "$SUB"; old "$SUB"
hive_limit_stalled && bad "subagent limit under a live main session restarts work" || ok "a subagent limit alone is not a stall (main session resumes it)"
# hive_session_idle: idle main/subagent transcripts in AT mode with a worker target wake the session
rm -f "$SUB"; echo '{"text":"done for now"}' > "$T"
hive_worker_target() { echo 2; }
hive_session_idle && bad "fresh transcript counted as idle" || ok "recent activity is not idle"
old "$T"; hive_session_idle && ok "idle 30m+ with a worker target is idle" || bad "idle session not detected"
hive_worker_target() { echo 0; }; hive_session_idle && bad "target 0 (5h/weekly stop) nudged" || ok "target 0 is never nudged"
hive_worker_target() { echo 2; }
echo '{"text":"working"}' > "$SUB"; hive_session_idle && bad "running subagent counted as idle" || ok "a running worker (fresh subagent transcript) is not idle"
old "$SUB"; echo '{"error":"You'"'"'ve hit your session limit","type":"rate_limit"}' > "$T"; old "$T"
hive_session_idle && bad "limit stall also counted as idle" || ok "a limit stall is left to hive_limit_stalled"
echo MT > "$HIVE_STATE/at-mode"; echo '{"text":"x"}' > "$T"; old "$T"; hive_session_idle && bad "MT mode nudged" || ok "MT mode is never nudged"
echo AT > "$HIVE_STATE/at-mode"
# hive_login_expired: the newest main transcript's last assistant entry is the /login notice
rm -f "$SUB"; printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"Login reached its time limit · Please run /login"}]}}' > "$T"
hive_login_expired && ok "an expired login is detected" || bad "expired login not detected"
printf '%s\n' '{"type":"user","text":"Keepalive: idle"}' '{"type":"assistant","message":{"content":[{"type":"text","text":"Nothing ready."}]}}' >> "$T"
hive_login_expired && bad "a recovered session counted as logged out" || ok "a later normal reply is not an expired login"
printf '%s\n' '{"type":"user","text":"Please run /login on the other box"}' > "$T"
hive_login_expired && bad "user text mentioning /login counted" || ok "only assistant entries count"
[ $fail = 0 ] && echo PASS || { echo FAIL; exit 1; }
