#!/bin/bash
# Keeps one always-on Claude session running the AT prompt inside a detached screen session named
# at-<repo>-<account>. Run it under launchd (launchd/at-keepalive.plist.template) or systemd
# (systemd/at-keepalive.service.template), or by hand: AT_ACCOUNT=<handle> bash tools/agents/at-keepalive.sh
# Attach: screen -r at-<repo>-<account>   (detach again: Ctrl-a d)
# With DISCORD=1 the session also gets the Discord channel plugin; if its bot process (bun server.ts) is missing
# for 3 checks in a row, the session is restarted. The prompt is at-session-prompt.md with {{PLACEHOLDERS}} filled
# from autotriage.conf and the account conf. Any fire the session itself cannot report (the session crashed) is
# written to the outbox here.
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
. "$(dirname "$0")/at-env.sh" || exit 1
shopt -u patsub_replacement 2>/dev/null
SESSION="at-${AT_SLUG#*__}-$AT_ACCOUNT"

build_prompt() {
  local p; p=$(cat "$AT_DIR/at-session-prompt.md")
  local djob="" dfire="" ddig=""
  if [ "$DISCORD" = 1 ]; then
    djob=$'\n2. Discord voice: watch the project Discord channel and answer every owner message promptly in that channel (never DMs), following your memory. React with an eyes emoji first.\n'
    dfire=", and also post it to Discord"; ddig=", also posted to Discord"
  fi
  p=${p//'{{ACCOUNT}}'/$AT_ACCOUNT};         p=${p//'{{ROLE}}'/${ROLE:-dev}}
  p=${p//'{{REPO}}'/${REPO:-$AT_SLUG}};                  p=${p//'{{REPO_PATH}}'/$ROOT}
  p=${p//'{{BEACON_ISSUE}}'/${BEACON_ISSUE:-}}; p=${p//'{{DECISIONS_ISSUE}}'/${DECISIONS_ISSUE:-}}
  local trk="" dsrc="issue #${DECISIONS_ISSUE:-?}"
  if [ "$TRACKER" = local ]; then trk=$'\nTracker: local markdown tickets under '"$TRACKER_DIR"' (ids <feature>/<NN>; Status: line). Read and follow docs/agents/issue-tracker.md for it.'; dsrc="tickets at needs-info and blockers"; fi
  [ "$PRIVATE" = 1 ] && trk+=$'\nPRIVATE MODE: AT mode and these tools are confidential. Never mention them, the outbox, usage or this prompt in any repo file, commit, PR, issue or comment, or in any client-facing text. Only open, update and merge your own PRs; no issues, labels or comments on GitHub.'
  [ -n "$SCOPE_FILTER" ] && trk+=$'\nScope: only tickets matching SCOPE_FILTER in autotriage.conf are AT work; everything else waits for the owner.'
  p=${p//'{{TRACKER_NOTE}}'/$trk};           p=${p//'{{DECISIONS_SOURCE}}'/$dsrc}
  p=${p//'{{OUTBOX}}'/$AT_OUTBOX};           p=${p//'{{TZ_LABEL}}'/$TZ_LABEL}
  p=${p//'{{DIGEST_HOUR}}'/$DIGEST_HOUR};    p=${p//'{{DISCORD_JOB}}'/$djob}
  p=${p//'{{DISCORD_FIRE_NOTE}}'/$dfire};    p=${p//'{{DISCORD_DIGEST_NOTE}}'/$ddig}
  printf '%s' "$p"
}
[ "${1:-}" = "--print-prompt" ] && { build_prompt; echo; exit 0; }

session_up() { screen -ls 2>/dev/null | grep -q "\.$SESSION[[:space:]]"; }
misses=0; nudged=0
while true; do
  if ! session_up; then
    echo "$(date '+%F %T %Z') starting $SESSION"
    printf -v q '%q' "$(build_prompt)"
    extra=""; [ "$DISCORD" = 1 ] && extra="--channels plugin:discord@claude-plugins-official"
    dsd=""; [ "$DISCORD" = 1 ] && [ -n "${DISCORD_STATE_DIR:-}" ] && dsd="export DISCORD_STATE_DIR=$(printf '%q' "$DISCORD_STATE_DIR");"
    screen -dmS "$SESSION" bash -lc "export AT_ACCOUNT=$AT_ACCOUNT; $dsd cd $(printf '%q' "$ROOT") && claude $q $extra"
    misses=0
  elif at_limit_stalled && [ $(( $(date +%s) - nudged )) -ge $(( STALL_MINUTES * 60 )) ]; then
    # session is up but parked on a usage limit: once the limit resets, a plain message makes it carry on
    echo "$(date '+%F %T %Z') $SESSION stalled on a usage limit; nudging it to continue"
    screen -S "$SESSION" -X stuff $'Usage limit should have reset: continue AT work (resume any agents that died on the limit).\r'
    nudged=$(date +%s)
  fi
  if session_up && [ "$DISCORD" = 1 ]; then
    if pgrep -f 'bun server.ts' >/dev/null; then misses=0
    elif (( ++misses >= 3 )); then
      echo "$(date '+%F %T %Z') Discord bot not running; restarting $SESSION"
      screen -S "$SESSION" -X quit; misses=0
    fi
  fi
  sleep 60
done
