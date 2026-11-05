#!/bin/bash
# at_limit_stalled: true only when AT mode is on, transcripts are idle for STALL_MINUTES, and the newest ends on a limit
# error. Usage: bash tests/limit-stall.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/at-stall.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home" AT_ACCOUNT=tester AT_STATE_DIR="$X/state"; mkdir -p "$HOME" "$X/ws/tools"
cp -R "$HERE/template/tools/agents" "$X/ws/tools/agents"; cp "$X/ws/tools/agents/accounts/example-dev.conf" "$X/ws/tools/agents/accounts/tester.conf"
printf 'TRACKER=local\nTRACKER_DIR=.scratch\nPRIVATE=1\n' > "$X/ws/autotriage.conf"; mkdir -p "$X/ws/.scratch"
. "$X/ws/tools/agents/at-env.sh" || { echo "  FAIL at-env"; exit 1; }
D=$(at_project_dir); mkdir -p "$D/s1/subagents"; T=$D/s1.jsonl; SUB=$D/s1/subagents/agent-a.jsonl
old() { touch -t "$(date -v-30M +%Y%m%d%H%M 2>/dev/null || date -d '-30 min' +%Y%m%d%H%M)" "$1"; }
echo '{"error":"You'"'"'ve hit your session limit · resets 6:50pm","type":"rate_limit"}' > "$T"
at_limit_stalled && bad "fresh transcript counted as stalled" || ok "recent activity is not a stall"
old "$T"; at_limit_stalled && ok "idle + limit error is a stall" || bad "idle + limit error not detected"
echo MT > "$AT_STATE/at-mode"; at_limit_stalled && bad "MT mode still restarts" || ok "MT mode never restarts"
echo AT > "$AT_STATE/at-mode"; echo '{"text":"all done"}' > "$T"; old "$T"
at_limit_stalled && bad "idle without limit error counted" || ok "idle without a limit error is not a stall"
echo '{"text":"waiting"}' > "$T"; old "$T"; echo '{"error":"You'"'"'ve hit your session limit","type":"rate_limit"}' > "$SUB"; old "$SUB"
at_limit_stalled && bad "subagent limit under a live main session restarts work" || ok "a subagent limit alone is not a stall (main session resumes it)"
[ $fail = 0 ] && echo PASS || { echo FAIL; exit 1; }
