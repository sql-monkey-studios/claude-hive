#!/bin/bash
# hive-keepalive.sh launch: the prompt (backticks, $(...)) reaches claude verbatim and is never executed, the screen command uses
# bash -c (not -lc), claude is called by absolute path, and a session that is gone after launch logs a FIRE.
# Usage: bash tests/keepalive-launch.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-launch.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home" HIVE_ACCOUNT=tester HIVE_STATE_DIR="$X/state"; mkdir -p "$HOME" "$X/ws/tools" "$X/bin"
cp -R "$HERE/template/tools/agents" "$X/ws/tools/agents"; cp "$X/ws/tools/agents/accounts/example-dev.conf" "$X/ws/tools/agents/accounts/tester.conf"
printf 'TRACKER=local\nTRACKER_DIR=.scratch\nPRIVATE=1\n' > "$X/ws/hive.conf"; mkdir -p "$X/ws/.scratch"
printf '\nrun `touch %s/marker1` and $(touch %s/marker2) and "quotes" $HOME\n' "$X" "$X" >> "$X/ws/tools/agents/hive-session-prompt.md"
# screen stub: records args, runs the launch command like screen would, and lists a live session only when $X/alive exists
cat > "$X/bin/screen" <<STUB
#!/bin/bash
echo "\$*" >> "$X/screen.log"
case \$1 in -ls) [ -f "$X/alive" ] && echo "	123.hive-ws-tester	(Detached)"; exit 0;; -dmS) shift 2; "\$@" >/dev/null 2>&1; exit 0;; esac
exit 0
STUB
printf '#!/bin/bash\nprintf "%%s" "$1" > "%s/claude.arg"; echo x >> "%s/claude.calls"\n' "$X" "$X" > "$X/bin/claude"
# sleep stub: records the call, and ends the keepalive loop (its parent) on the 4th call
cat > "$X/bin/sleep" <<STUB
#!/bin/bash
echo "\$1" >> "$X/sleep.log"; [ \$(wc -l < "$X/sleep.log") -ge 4 ] && kill -TERM \$PPID; exit 0
STUB
chmod +x "$X/bin/"*
run() { PATH="$X/bin:$PATH" bash "$X/ws/tools/agents/hive-keepalive.sh" > "$X/out" 2>&1; }
want=$(PATH="$X/bin:$PATH" bash "$X/ws/tools/agents/hive-keepalive.sh" --print-prompt)
rm -f "$X/alive" "$X/sleep.log" "$X/claude.arg" "$X/screen.log"; mkdir -p "$X/state"
run
got=$(cat "$X/claude.arg" 2>/dev/null)
[ "$got" = "$(printf '%s' "$want")" ] && [ -n "$got" ] && ok "prompt reaches claude verbatim" || bad "prompt mangled or claude not run"
{ [ -e "$X/marker1" ] || [ -e "$X/marker2" ]; } && bad "prompt backticks / \$(...) were executed" || ok "prompt never executed"
grep -q -- ' bash -c ' "$X/screen.log" && ! grep -q -- 'bash -lc' "$X/screen.log" && ok "launches with bash -c, not -lc" || bad "launch is not plain bash -c"
grep -q -- "$X/bin/claude" "$X/screen.log" && ok "claude called by absolute path" || bad "claude not called by absolute path"
grep -q '^10$' "$X/sleep.log" && grep -q 'FIRE.*failed to start' "$X/state/outbox.log" && grep -q 'FIRE session failed to start' "$X/out" && ok "dead session after launch logs FIRE" || bad "no FIRE for a dead session"
# a live session after launch must not log a FIRE
rm -f "$X/sleep.log" "$X/state/outbox.log"; sed -i.bak "s|-dmS) shift 2;|-dmS) touch \"$X/alive\"; shift 2;|" "$X/bin/screen"; rm -f "$X/bin/screen.bak"
run
grep -q FIRE "$X/state/outbox.log" 2>/dev/null && bad "FIRE logged for a live session" || ok "live session logs no FIRE"
# claude missing: no launch, FIRE logged
rm -f "$X/alive" "$X/bin/claude" "$X/sleep.log" "$X/state/outbox.log" "$X/screen.log"
PATH="$X/bin:/usr/bin:/bin" bash "$X/ws/tools/agents/hive-keepalive.sh" > "$X/out" 2>&1
grep -q 'claude not found' "$X/state/outbox.log" && ! grep -q -- '-dmS' "$X/screen.log" 2>/dev/null && ok "missing claude: FIRE, no launch" || bad "missing claude not handled"
[ $fail = 0 ] && echo PASS || { echo FAIL; exit 1; }
