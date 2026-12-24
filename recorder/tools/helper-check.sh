#!/bin/bash
# By hand, on a Mac whose recorder is set up: the real helper under launchd (#701). Installs it (and leaves it installed), and checks
# that it logs in, that a killed one comes back, that a second one ends, and that a recorder it started outlives it.
# Nothing is recorded: the recorder it starts for real finds nobody in a voice channel. Run it while you are in none.
#   bash recorder/tools/helper-check.sh
cd "$(dirname "$0")/.." || exit 1
DIR=${HIVE_RECORDER_DIR:-$HOME/.claude-hive/recorder}
LOG=$DIR/helper.log
LABEL=dev.call-recorder.helper
started=$SECONDS
T=$(mktemp -d "${TMPDIR:-/tmp}/helper-check.XXXXXX")
fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
ready() { cat "$LOG" 2>/dev/null | grep -c "ready: type /record"; }
wait_ready() { for _ in $(seq "$2"); do [ "$(ready)" -gt "$1" ] && return 0; sleep 1; done; return 1; }
pid() { launchctl list | awk -v l="$LABEL" '$3 == l { print $1 }'; }

the_helper() {
n=$(ready); npm run -s helper:install
check "the installed helper logs in to Discord" "wait_ready $n 40"
out=$(node src/helper.mjs; tail -1 "$LOG")
check "a second helper ends by itself" "grep -q 'another helper runs' <<< \"\$out\""
old=$(pid); n=$(ready); kill -9 "$old"
check "a killed helper is back and logged in (it waits 30 s first)" "wait_ready $n 90"
check "it is a new process" "[ -n \"$(pid)\" ] && [ \"$(pid)\" != \"$old\" ]"
}

# the same start as /record, from a launchd service of its own
the_recorder() {
cat > "$T/start.mjs" <<EOF
import { startRecorder } from "$PWD/src/helper.mjs";
import { writeFileSync } from "node:fs";
const go = (script) => startRecorder({ channelId: "1", node: process.execPath, script, logFile: "$T/child.log" }).outcome;
writeFileSync("$T/real.json", JSON.stringify(await go("$PWD/src/main.mjs")));
writeFileSync("$T/lives.json", JSON.stringify(await go("$T/src/lives.mjs")));
setInterval(() => {}, 1000);
EOF
mkdir "$T/src"
cat > "$T/src/lives.mjs" <<EOF
import { writeFileSync } from "node:fs";
process.send({ recording: "test" });
writeFileSync("$T/pid", String(process.pid));
setTimeout(() => process.exit(0), 60000);
EOF
node --input-type=module -e "
import { launchdPlist, stableNode } from '$PWD/src/service.mjs';
import { writeFileSync } from 'node:fs';
writeFileSync('$T/test.plist', launchdPlist({ node: stableNode(), script: '$T/start.mjs', logFile: '$T/log', env: { PATH: process.env.PATH } }).replace('$LABEL', '$LABEL-test'));"
launchctl bootstrap "gui/$(id -u)" "$T/test.plist"
for _ in $(seq 40); do [ -s "$T/lives.json" ] && break; sleep 1; done
launchctl bootout "gui/$(id -u)/$LABEL-test"; sleep 2
check "the real recorder, started by a service, says why it does not record" "grep -q 'not in a voice channel' $T/real.json"
check "a recorder goes on when the helper that started it is gone" "kill -0 \$(cat $T/pid)"
kill "$(cat "$T/pid")"
}

the_recorder > "$T/two" & the_helper; wait
cat "$T/two"; grep -q FAIL "$T/two" && fail=1
echo "took $((SECONDS - started)) s"
rm -rf "$T"
exit $fail
