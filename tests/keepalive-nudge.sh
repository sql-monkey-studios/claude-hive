#!/bin/bash
# hive-keepalive.sh --nudge: clears the input box, types the text, then sends Enter as a separate keystroke
# (text+CR in one write is a paste to Claude Code and is never submitted). Usage: bash tests/keepalive-nudge.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-nudge.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home" HIVE_ACCOUNT=tester HIVE_STATE_DIR="$X/state"; mkdir -p "$HOME" "$X/ws/tools" "$X/bin"
cp -R "$HERE/template/tools/agents" "$X/ws/tools/agents"; cp "$X/ws/tools/agents/accounts/example-dev.conf" "$X/ws/tools/agents/accounts/tester.conf"
printf 'TRACKER=local\nTRACKER_DIR=.scratch\nPRIVATE=1\n' > "$X/ws/hive.conf"; mkdir -p "$X/ws/.scratch"
printf '#!/bin/bash\nfor a in "$@"; do printf "%%s\\x1f" "$a"; done >> "%s/log"; echo >> "%s/log"\n' "$X" "$X" > "$X/bin/screen"
chmod +x "$X/bin/screen"; echo 'exit 0' > "$X/bin/sleep"; chmod +x "$X/bin/sleep"
PATH="$X/bin:$PATH" bash "$X/ws/tools/agents/hive-keepalive.sh" --nudge "continue now" >/dev/null 2>&1
n=$(wc -l < "$X/log" | tr -d ' ')
[ "$n" = 3 ] && ok "three separate writes" || bad "expected 3 screen writes, got $n"
l1=$(sed -n 1p "$X/log"); l2=$(sed -n 2p "$X/log"); l3=$(sed -n 3p "$X/log")
case $l1 in *stuff$'\x1f'$'\025'$'\x1f'*) ok "clears the input box first";; *) bad "first write is not Ctrl-U";; esac
case $l2 in *stuff$'\x1f'"continue now"$'\x1f'*) ok "types the text without a CR";; *) bad "second write is not the bare text";; esac
case $l2 in *$'\r'*) bad "text write carries a CR (pasted, never submitted)";; esac
case $l3 in *stuff$'\x1f'$'\r'$'\x1f'*) ok "sends Enter on its own";; *) bad "third write is not a lone CR";; esac
# single instance: a live keepalive pid in the lock makes a second one exit at once
mkdir -p "$X/state"; sleep_pid=""; ( exec -a hive-keepalive.sh /bin/sleep 30 ) & sleep_pid=$!; echo "$sleep_pid" > "$X/state/keepalive.pid"
out=$(PATH="$X/bin:$PATH" bash "$X/ws/tools/agents/hive-keepalive.sh" 2>&1 | head -n 1)
case $out in *"another keepalive is running"*) ok "second keepalive exits";; *) bad "second keepalive did not exit: $out";; esac
kill "$sleep_pid" 2>/dev/null
[ $fail = 0 ] && echo PASS || { echo FAIL; exit 1; }
