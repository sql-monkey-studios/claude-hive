#!/bin/bash
# Headless always-on AT/TM session for this machine (a detached screen never gets the interactive TUI): each run is one
# `claude -p` pass of the AT prompt (hive-keepalive.sh --print-prompt); when it exits the next one starts. Started by
# hive-watchdog.sh. A pass ends at PASS_MAX_SECONDS or when hive.md / the session prompt changes (see run_pass). Create ~/.claude/hive/at-headless.pause to hold it between passes. Log: ~/.claude/hive/at-headless.log
export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH" HIVE_SESSION=always-on
for v in $(env | grep -o '^CLAUDE[A-Z_]*'); do unset "$v"; done
. "$(dirname "$0")/hive-env.sh" || exit 1
cd "$ROOT" || exit 1
L=$HOME/.claude/hive/at-headless.log; mkdir -p "${L%/*}"
# Pass cap (issue #124): a pass ends after PASS_MAX_SECONDS (hive.conf, default 7200) or when the fingerprint of hive.md plus
# the session prompt changes after a pull, so a long pass never keeps running on stale rules. Every PASS_CHECK_SECONDS
# (default 60) this wrapper pulls and re-checks (a shell check, no model turn); on a hit it logs one line saying why and
# ends the claude process tree, and the loop below starts a fresh pass. HIVE_HEADLESS_ONCE=1 runs one pass (tests).
run_pass() {
  local fp0 start pid why="" tick=0
  fp0=$(hive_pass_fingerprint); start=$(date +%s)
  claude -p "$(bash tools/agents/hive-keepalive.sh --print-prompt)" --dangerously-skip-permissions </dev/null >> "$L" 2>&1 &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    sleep 1; tick=$((tick + 1))
    [ "$tick" -ge "$PASS_CHECK_SECONDS" ] || continue
    tick=0
    if [ $(( $(date +%s) - start )) -ge "$PASS_MAX_SECONDS" ]; then why="pass reached the ${PASS_MAX_SECONDS}s cap"
    else
      git pull -q --ff-only 2>/dev/null
      [ "$(hive_pass_fingerprint)" != "$fp0" ] && why="hive.md or the session prompt changed on main"
    fi
    if [ -n "$why" ]; then
      echo "$(date '+%m-%d %I:%M %p') ending pass: $why; starting a fresh one" >> "$L"
      hive_kill_tree "$pid"; sleep 2; hive_kill_tree "$pid" KILL
      break
    fi
  done
  wait "$pid" 2>/dev/null; return $?
}
while true; do
  [ -f "$HOME/.claude/hive/at-headless.pause" ] && { sleep 60; continue; }
  git pull -q --ff-only 2>/dev/null
  echo "$(date '+%m-%d %I:%M %p') start" >> "$L"
  run_pass; rc=$?
  echo "$(date '+%m-%d %I:%M %p') exit $rc" >> "$L"
  [ "${HIVE_HEADLESS_ONCE:-}" = 1 ] && exit 0
  sleep "${HEADLESS_PAUSE_SECONDS:-30}"
done
