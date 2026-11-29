#!/bin/bash
# hive-keepalive.sh refreshes usage-snapshot.json headlessly (hive-usage.sh) when it is older than USAGE_REFRESH_MINUTES, and
# hive_worker_target refuses new workers when the snapshot is older than USAGE_STALE_HOURS. Usage: bash tests/keepalive-usage.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-usage.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home" HIVE_ACCOUNT=tester HIVE_STATE_DIR="$X/state"; mkdir -p "$HOME" "$X/ws/tools" "$X/bin" "$X/state"
cp -R "$HERE/template/tools/agents" "$X/ws/tools/agents"; cp "$X/ws/tools/agents/accounts/example-dev.conf" "$X/ws/tools/agents/accounts/tester.conf"
printf 'TRACKER=local\nTRACKER_DIR=.scratch\nPRIVATE=1\n' > "$X/ws/hive.conf"; mkdir -p "$X/ws/.scratch"
A=$X/ws/tools/agents
# hive-usage.sh stub: records the call (and fails when $X/usage-fail exists)
printf '#!/bin/bash\necho called >> "%s/usage.calls"\n[ -f "%s/usage-fail" ] && exit 1\nexit 0\n' "$X" "$X" > "$A/hive-usage.sh"
printf '#!/bin/bash\ncase $1 in -ls) echo "	123.hive-ws-tester	(Detached)";; esac\nexit 0\n' > "$X/bin/screen"
cat > "$X/bin/sleep" <<STUB
#!/bin/bash
echo "\$1" >> "$X/sleep.log"; [ \$(wc -l < "$X/sleep.log") -ge 2 ] && kill -TERM \$PPID; exit 0
STUB
chmod +x "$X/bin/"* "$A/hive-usage.sh"
# set the snapshot's age in seconds (touch -t takes a local time; compute it portably)
age() { local t; t=$(( $(date +%s) - $1 )); touch -t "$(date -r "$t" +%Y%m%d%H%M.%S 2>/dev/null || date -d "@$t" +%Y%m%d%H%M.%S)" "$X/state/usage-snapshot.json"; }
run() { rm -f "$X/sleep.log" "$X/usage.calls"; PATH="$X/bin:$PATH" bash "$A/hive-keepalive.sh" > "$X/out" 2>&1; sleep 1; }
echo '{"rate_limits":{"five_hour":{"used_percentage":10},"seven_day":{"used_percentage":10}}}' > "$X/state/usage-snapshot.json"
age 1800; run
[ -s "$X/usage.calls" ] && ok "stale (30m) snapshot runs hive-usage.sh" || bad "hive-usage.sh not run for a 30m-old snapshot"
age 60; run
[ -s "$X/usage.calls" ] && bad "fresh snapshot still ran hive-usage.sh" || ok "fresh snapshot does not run hive-usage.sh"
grep -q 'hive-usage.sh failed' "$X/out" && bad "failure logged on success" || ok "no log line on success"
age 1800; touch "$X/usage-fail"; run
grep -q 'hive-usage.sh failed' "$X/out" && ok "failure logs one line" || bad "no log line on failure"
rm -f "$X/usage-fail"
# stale gate: a library call under the same env
printf '%s 3\nexample/project 3\n' "$(date +%s)" > "$X/state/ready-stack.txt"   # ready work in the stack: the floor of one applies (issue #184)
target() { ( export PATH="$X/bin:$PATH"; . "$A/hive-env.sh" >/dev/null 2>&1; hive_worker_target 2>"$X/target.err" ); }
age 3600; t=$(target); [ "${t:-0}" -gt 0 ] && ok "snapshot over the 30 min pace limit (1h): pace unknown, floor of one (target $t)" || bad "fresh snapshot gave target ${t:-?}"
age $((7 * 3600)); t=$(target)
[ "$t" = 1 ] && grep -q 'usage snapshot is over 6h old' "$X/target.err" && ok "7h-old snapshot: one worker at most, with a reason" || bad "stale snapshot: target ${t:-?}, reason: $(cat "$X/target.err")"
t=$( export USAGE_STALE_HOURS=12; . "$A/hive-env.sh" >/dev/null 2>&1; hive_worker_target 2>/dev/null ); [ "${t:-0}" -gt 0 ] && ok "USAGE_STALE_HOURS overrides the threshold" || bad "override ignored (target ${t:-?})"
rm -f "$X/state/usage-snapshot.json"; t=$(target); [ "${t:-0}" -gt 0 ] && ok "missing snapshot is not stale" || bad "missing snapshot refused workers"
[ $fail = 0 ] && echo PASS || { echo FAIL; exit 1; }
