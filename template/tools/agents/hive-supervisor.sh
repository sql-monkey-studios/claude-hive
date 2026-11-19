#!/bin/bash
# The macOS boot supervisor (hive-install-macos.sh starts it in screen hive-supervisor-<account>). Every HIVE_SUPERVISOR_INTERVAL
# seconds (default 300) it makes sure this account's hive is up, and starts only what is missing:
#   - one screen per daemon: hive-<kind>-<account> running windows/hive-supervise.sh <kind>, for kind in msg automerge beacon
#     (HIVE_SUPERVISOR_KINDS overrides the list, e.g. add triage; msg and beacon are skipped in SINGLE_ACCOUNT mode, which has no channel)
#   - the AT session: when keepalive.pid is dead it runs `screen -wipe` and starts hive-keepalive.sh --headless (the always-on
#     `claude -p` loop) in screen hive-keepalive-<account>
# Account, repo checkout and state dir come from hive-env.sh (HIVE_ACCOUNT, REPO_PATH, HIVE_STATE). `--once` does one pass and exits
# (tests). Nothing here calls claude or the network: zero tokens.
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"   # appended: a caller's own PATH (tests: stubs) wins
for _v in $(env | sed -n 's/^\(CLAUDE[A-Z0-9_]*\)=.*/\1/p'); do unset "$_v"; done   # a Claude shell's env blanks a new session (#389)
. "$(dirname "$0")/hive-env.sh" || exit 1
A=$HIVE_ACCOUNT; AGENTS=$ROOT/tools/agents; [ -d "$AGENTS" ] || AGENTS=$HIVE_DIR
LOG=$HIVE_STATE/ensure-daemons.log
KINDS=${HIVE_SUPERVISOR_KINDS:-msg automerge beacon}
mkdir -p "$HIVE_STATE"
# keepalive.pid names a live process whose command line carries hive-keepalive.sh (a recycled pid does not count)
keepalive_up() {
  local p cmd; p=$(head -n 1 "$HIVE_STATE/keepalive.pid" 2>/dev/null | tr -d '\r'); p=${p%%[[:space:]]*}
  case $p in ''|*[!0-9]*) return 1;; esac
  kill -0 "$p" 2>/dev/null || return 1
  cmd=$(ps -p "$p" -o command= 2>/dev/null | head -n 1)
  case $cmd in *hive-keepalive.sh*) return 0;; *) return 1;; esac
}
screen_up() { screen -ls 2>/dev/null | grep -q "\.$1[[:space:]]"; }
ensure_once() {
  local k s
  for k in $KINDS; do
    if [ "$SINGLE_ACCOUNT" = 1 ]; then case $k in msg|beacon) continue;; esac; fi
    s=hive-$k-$A
    screen_up "$s" && continue
    echo "$(date '+%F %T') starting $s" >> "$LOG"
    screen -dmS "$s" bash -lc "cd $(printf '%q' "$ROOT") && export HIVE_ACCOUNT=$A && exec bash $(printf '%q' "$AGENTS/windows/hive-supervise.sh") $k"
  done
  if ! keepalive_up; then
    echo "$(date '+%F %T') starting keepalive (headless)" >> "$LOG"
    screen -wipe >/dev/null 2>&1
    screen_up "hive-keepalive-$A" && screen -S "hive-keepalive-$A" -X quit   # a live screen whose keepalive died
    screen -dmS "hive-keepalive-$A" bash -lc "cd $(printf '%q' "$ROOT") && export HIVE_ACCOUNT=$A && exec bash $(printf '%q' "$AGENTS/hive-keepalive.sh") --headless >> $(printf '%q' "$HIVE_STATE/keepalive.log") 2>&1"
  fi
}
while true; do
  ensure_once
  [ "${1:-}" = "--once" ] && exit 0
  sleep "${HIVE_SUPERVISOR_INTERVAL:-300}"
done
