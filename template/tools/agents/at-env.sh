# Source me (bash). Resolves the account and loads autotriage.conf, accounts/_shared.conf and accounts/<handle>.conf.
# Account: env AT_ACCOUNT, else `gh api user -q .login` (cached 1 h). Exports AT_ACCOUNT, AT_DIR, AT_STATE (per repo and
# account local state dir), REPO, ROOT (main checkout), TZ and every conf setting. Defines the at_* helpers below.
# macOS (BSD date/stat) first; the at_* shims make Linux (GNU date/stat) work too.
AT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)
AT_OS=$(uname -s)

# ---- portable date/stat/sed shims -----------------------------------------------------------------------
at_fmt()       { if [ "$AT_OS" = Darwin ]; then date -r "${1%.*}" "$2"; else date -d "@${1%.*}" "$2"; fi; }   # epoch '+fmt'
at_mtime()     { if [ "$AT_OS" = Darwin ]; then stat -f %m "$1" 2>/dev/null; else stat -c %Y "$1" 2>/dev/null; fi; }
at_iso2epoch() { { if [ "$AT_OS" = Darwin ]; then date -j -u -f '%Y-%m-%dT%H:%M:%SZ' "$1" +%s; else date -u -d "$1" +%s; fi; } 2>/dev/null || echo 0; }
at_sed_i()     { if [ "$AT_OS" = Darwin ]; then sed -i '' "$@"; else sed -i "$@"; fi; }
at_desktop_notify() {  # title message; best effort
  if [ "$AT_OS" = Darwin ]; then osascript -e "display notification \"$2\" with title \"$1\"" 2>/dev/null
  else command -v notify-send >/dev/null && notify-send "$1" "$2" 2>/dev/null; fi; return 0; }

# ---- account and conf ------------------------------------------------------------------------------------
# AT_ROOT: the main checkout these scripts live in; for a private install outside any repo, the install dir (tools/agents/../..)
AT_ROOT=$(git -C "$AT_DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && AT_ROOT=$(dirname "$AT_ROOT") || AT_ROOT=$(cd "$AT_DIR/../.." && pwd)
AT_CONF=${AT_CONF:-$AT_ROOT/autotriage.conf}
if [ ! -f "$AT_CONF" ]; then echo "at-env: no autotriage.conf at $AT_CONF (copy it from the template, or set AT_CONF)" >&2; return 1 2>/dev/null || exit 1; fi
if [ -z "${AT_ACCOUNT:-}" ]; then
  _c=$HOME/.claude/at/.account-cache; _m=$(at_mtime "$_c" || echo 0)
  if [ -f "$_c" ] && [ $(( $(date +%s) - ${_m:-0} )) -lt 3600 ]; then AT_ACCOUNT=$(cat "$_c")
  else AT_ACCOUNT=$(gh api user -q .login 2>/dev/null); [ -n "$AT_ACCOUNT" ] && { mkdir -p "$HOME/.claude/at"; echo "$AT_ACCOUNT" > "$_c"; }; fi
fi
if [ ! -f "$AT_DIR/accounts/${AT_ACCOUNT:-none}.conf" ]; then
  echo "at-env: no tools/agents/accounts/${AT_ACCOUNT:-<unknown>}.conf (set AT_ACCOUNT or add the conf)" >&2; return 1 2>/dev/null || exit 1
fi
export AT_ACCOUNT AT_DIR
. "$AT_CONF"
[ -f "$AT_DIR/accounts/_shared.conf" ] && . "$AT_DIR/accounts/_shared.conf"
. "$AT_DIR/accounts/$AT_ACCOUNT.conf"
: "${HANDOFF_WEEKLY_USED:=85}" "${RESET_GRACE_HOURS:=24}" "${DAY_AGENTS:=3}" "${NIGHT_AGENTS:=2}" "${FIVE_H_SLOW_USED:=70}" "${FIVE_H_STOP_USED:=90}"
: "${PEER_QUEUE_MIN:=5}" "${BEACON_FRESH_HOURS:=6}" "${DIGEST_HOUR:=9}" "${NIGHT_START:=20}" "${NIGHT_END:=9}"
: "${MAIN_BRANCH:=main}" "${MERGE_METHOD:=merge}" "${DISCORD:=0}" "${MIN_WEEKLY_REMAINING_FOR_TICKETS:=0}" "${SUCCESSION_RANK:=9}"
: "${TRACKER:=github}" "${PRIVATE:=0}" "${SINGLE_ACCOUNT:=0}" "${SCOPE_FILTER:=}" "${WATCH_HOOKS:=}" "${CLOSEOUT_STATUS:=ready-for-human}"
[ "$PRIVATE" = 1 ] && SINGLE_ACCOUNT=1 && BEACON_ISSUE= && DECISIONS_ISSUE=   # private: nothing about AT ever lands on GitHub
if [ "$TRACKER" = local ]; then
  TRACKER_DIR=${TRACKER_DIR:-$AT_ROOT/.scratch}
  case $TRACKER_DIR in /*) ;; *) TRACKER_DIR=$AT_ROOT/$TRACKER_DIR;; esac
  [ -d "$TRACKER_DIR" ] || { echo "at-env: TRACKER_DIR $TRACKER_DIR does not exist" >&2; return 1 2>/dev/null || exit 1; }
  export TRACKER_DIR
elif [ -z "${REPO:-}" ]; then echo "at-env: REPO is not set in $AT_CONF" >&2; return 1 2>/dev/null || exit 1; fi
[ -n "${TZ:-}" ] && export TZ
export REPO
: "${TZ_LABEL:=$(date +%Z)}"
ROOT=${REPO_PATH:-$AT_ROOT}
# REPO_PATHS: every checkout AT ships to (private installs can drive several client repos); default the one ROOT
REPO_PATHS=${REPO_PATHS:-$ROOT}
_rp=""; for _p in $REPO_PATHS; do case $_p in /*) _rp+="$_p ";; *) _rp+="$AT_ROOT/$_p ";; esac; done; REPO_PATHS=${_rp% }; export REPO_PATHS
# per repo and account local state, so several accounts or repos on one machine never collide
AT_SLUG=${PROJECT:-${REPO:-$(basename "$AT_ROOT")}}; AT_SLUG=${AT_SLUG//\//__}
AT_STATE=${AT_STATE_DIR:-$HOME/.claude/at/$AT_SLUG/$AT_ACCOUNT}   # AT_STATE_DIR: scratch state for tests
mkdir -p "$AT_STATE"; export AT_STATE ROOT AT_SLUG
AT_OUTBOX=$AT_STATE/outbox.log

# ---- accounts and the triagemaster role -----------------------------------------------------------------
at_handles() { for f in "$AT_DIR"/accounts/*.conf; do [ -e "$f" ] || continue; b=$(basename "$f" .conf); case $b in _*|example-*) ;; *) echo "$b";; esac; done; }
at_rank_of() { sed -n 's/^SUCCESSION_RANK=\([0-9]*\).*/\1/p' "$AT_DIR/accounts/$1.conf" | head -1; }
at_rank1() { for h in $(at_handles); do [ "$(at_rank_of "$h")" = 1 ] && echo "$h"; done | head -1; }
at_peers() { if [ -n "${WATCH_PEERS:-}" ]; then echo $WATCH_PEERS; else for h in $(at_handles); do [ "$h" = "$AT_ACCOUNT" ] || echo "$h"; done; fi; }
at_triagemaster() { cat "$AT_STATE/triagemaster" 2>/dev/null || at_rank1; }
at_is_triagemaster() { [ "$SINGLE_ACCOUNT" = 1 ] || [ "$(at_triagemaster)" = "$AT_ACCOUNT" ]; }
[ "$SINGLE_ACCOUNT" = 1 ] && { at_peers() { :; }; at_triagemaster() { echo "$AT_ACCOUNT"; }; }

# ---- tracker (TRACKER=github: GitHub Issues; TRACKER=local: TRACKER_DIR/<feature>/issues/NN-slug.md, one "Status:" line) ----
# Local ticket ids are "<feature>/<NN>", e.g. ipad/01. SCOPE_FILTER (ERE) limits AT to tickets whose file or body matches it.
at_ticket_file() { ls "$TRACKER_DIR/${1%%/*}/issues/${1#*/}"-*.md 2>/dev/null | head -1; }
at_ticket_status() { sed -n 's/^Status: *\([A-Za-z-]*\).*/\1/p' "$(at_ticket_file "$1")" | head -1; }
at_ticket_title() { sed -n '1s/^# *//p' "$(at_ticket_file "$1")" | cut -c1-60; }
at_in_scope() { [ -z "$SCOPE_FILTER" ] || grep -qE "$SCOPE_FILTER" "$1"; }   # file
# at_tickets <status-ERE>: in-scope local ticket ids whose Status matches
at_tickets() {
  local f id; for f in "$TRACKER_DIR"/*/issues/[0-9]*-*.md; do
    [ -e "$f" ] || continue
    grep -qE "^Status: *($1)([^A-Za-z-]|$)" "$f" || continue
    at_in_scope "$f" || continue
    id=${f#$TRACKER_DIR/}; id=${id%%/issues/*}/$(basename "$f" | cut -d- -f1); echo "$id"
  done
}
# at_set_status <id> <status> ["comment"]: rewrites the Status line and appends a dated comment under ## Comments
at_set_status() {
  local f; f=$(at_ticket_file "$1") || return 1; [ -n "$f" ] || return 1
  awk -v s="$2" '!d && /^Status:/ {print "Status: " s; d=1; next} {print}' "$f" > "$f.at-tmp" && mv "$f.at-tmp" "$f"   # first Status line only
  if [ -n "${3:-}" ]; then grep -q '^## Comments' "$f" || printf '\n## Comments\n' >> "$f"; printf '\n- %s (AT) %s\n' "$(date +%F)" "$3" >> "$f"; fi
}
# active work packages: Atlas state files (removed at closeout)
at_active_packages() { ls "$ROOT"/.claude/atlas-state/*.json 2>/dev/null | wc -l | tr -d ' '; }
# PRs AT may act on: private mode only touches PRs this account opened
at_pr_author_flag() { [ "$PRIVATE" = 1 ] && echo "--author @me"; }
# review-blocked marker: a GitHub label normally; a local file in private mode (no labels on client repos)
at_review_blocked() { # <repo-slug> <pr>
  if [ "$PRIVATE" = 1 ]; then [ -f "$AT_STATE/review-blocked/${1//\//__}-$2" ]; else gh pr view "$2" -R "$1" --json labels -q '.labels[].name' 2>/dev/null | grep -qx review-blocked; fi; }
at_slug_of() { git -C "$1" remote get-url origin 2>/dev/null | sed -E 's#^.*[:/]([^/:]+/[^/]+)$#\1#; s#\.git$##'; }

# ---- budget, day/night ----------------------------------------------------------------------------------
at_weekly_used()  { jq -r '.rate_limits.seven_day.used_percentage // 0 | floor' "$AT_STATE/usage-snapshot.json" 2>/dev/null || echo 0; }
at_weekly_reset() { jq -r '.rate_limits.seven_day.resets_at // 0 | floor' "$AT_STATE/usage-snapshot.json" 2>/dev/null || echo 0; }
# 0 when dispatching is allowed: under HANDOFF_WEEKLY_USED, or inside the last RESET_GRACE_HOURS before the weekly reset
at_budget_ok() {
  [ "$(at_weekly_used)" -lt "$HANDOFF_WEEKLY_USED" ] && return 0
  r=$(at_weekly_reset); [ "$r" -gt 0 ] && [ $(( r - $(date +%s) )) -le $(( RESET_GRACE_HOURS * 3600 )) ]
}
# at_live_agents: issue numbers (one per line, deduped) of this checkout's worktrees on an issue branch (issue-N or
# <type>/N-) whose issue is still open and that something wrote to in the last 30 min. Idle leftovers don't count.
at_live_agents() {
  local open; open=" $(gh issue list -R "$REPO" --state open -L 300 --json number -q '.[].number' 2>/dev/null | tr '\n' ' ') "
  git -C "$ROOT" worktree list --porcelain | awk '/^worktree /{w=$2} /^branch /{sub("refs/heads/","",$2); print w, $2}' |
  while read -r wt b; do
    i=$(echo "$b" | sed -nE 's/.*issue-([0-9]+).*/\1/p; s#^[a-z]+/([0-9]+)-.*#\1#p' | head -1); [ -n "$i" ] || continue
    case "$open" in *" $i "*) ;; *) continue;; esac
    gd=$(git -C "$wt" rev-parse --absolute-git-dir 2>/dev/null)
    { [ -n "$(find "$gd/index" "$gd/HEAD" -mmin -30 2>/dev/null)" ] ||
      [ -n "$(find "$wt" -path "$wt/.git" -prune -o -type f -mmin -30 -print 2>/dev/null | head -1)" ]; } && echo "$i"
  done | sort -un
}
at_five_h_used() { jq -r '.rate_limits.five_hour.used_percentage // 0 | floor' "$AT_STATE/usage-snapshot.json" 2>/dev/null || echo 0; }
# worker target right now: the mode's DAY_AGENTS / NIGHT_AGENTS, 1 once the 5h window reaches FIVE_H_SLOW_USED,
# 0 at FIVE_H_STOP_USED or when the weekly budget says stop. Start workers only while running < target; never above it.
at_worker_target() {
  at_budget_ok || { echo 0; return; }
  local f; f=$(at_five_h_used)
  if [ "$f" -ge "$FIVE_H_STOP_USED" ]; then echo 0; elif [ "$f" -ge "$FIVE_H_SLOW_USED" ]; then echo 1
  elif [ "$(at_daynight)" = day ]; then echo "$DAY_AGENTS"; else echo "$NIGHT_AGENTS"; fi
}
# prints "day" or "night" (ignores MT mode)
at_daynight() {
  h=$(date +%H); h=$((10#$h)); u=$(cat "$AT_STATE/day-until" 2>/dev/null || echo 0)
  if [ "$(date +%s)" -lt "$u" ] || { [ "$h" -ge "$NIGHT_END" ] && [ "$h" -lt "$NIGHT_START" ]; }; then echo day; else echo night; fi
}

# ---- repo helpers ---------------------------------------------------------------------------------------
at_merge_flag() { case $MERGE_METHOD in squash) echo --squash;; rebase) echo --rebase;; *) echo --merge;; esac; }
# Run BOOT_CHECK_CMD in a throwaway clone of the current checkout's committed HEAD. Returns its exit status; 0 if unset.
at_fresh_clone_check() {
  [ -n "${BOOT_CHECK_CMD:-}" ] || return 0
  local d rc; d=$(mktemp -d "${TMPDIR:-/tmp}/at-fresh.XXXXXX") || return 1
  git clone -q "$PWD" "$d/clone" || { rm -rf "$d"; return 1; }
  ( cd "$d/clone" && FRESH_CLONE="$d/clone" bash -c "$BOOT_CHECK_CMD" ); rc=$?
  rm -rf "$d"; return $rc
}
at_run_tests() { [ -n "${TEST_CMD:-}" ] || return 0; bash -c "$TEST_CMD"; }
at_run_install() { [ -n "${INSTALL_CMD:-}" ] && ( cd "$ROOT" && bash -c "$INSTALL_CMD" ); return 0; }
# Append one tagged line to the outbox the main terminal watches: at_outbox FIRE "text"
at_outbox() { printf '[%s] %s\n' "$1" "$2" >> "$AT_OUTBOX"; }

# ---- usage-limit stall ------------------------------------------------------------------------------------
# A Claude session stopped on a usage/session limit stays open but does nothing, so "is it running" is not enough.
# at_limit_stalled: true when AT mode is on, no transcript for ROOT changed in STALL_MINUTES, and the newest one ends
# on a limit error. Only the main session's transcript is checked (see below).
: "${STALL_MINUTES:=15}"
at_project_dir() { echo "$HOME/.claude/projects/$(printf '%s' "$ROOT" | sed 's#[^A-Za-z0-9]#-#g')"; }
at_limit_stalled() {
  [ "$(cat "$AT_STATE/at-mode" 2>/dev/null || echo AT)" = AT ] || return 1
  local d; d=$(at_project_dir); [ -d "$d" ] || return 1
  [ -n "$(find "$d" -name '*.jsonl' -mmin -"$STALL_MINUTES" 2>/dev/null | head -1)" ] && return 1
  # Only a stuck MAIN session counts. A subagent that died on a limit under a live main session is that
  # session's job to resume; restarting it from here too runs the same work twice. Main transcripts sit
  # directly in the project dir; subagent ones live under <session>/subagents/.
  local newest; newest=$(find "$d" -maxdepth 1 -name '*.jsonl' -mtime -2 -print0 2>/dev/null | xargs -0 ls -t 2>/dev/null | head -1)
  [ -n "$newest" ] && tail -c 20000 "$newest" | grep -qE 'hit your (session|usage|weekly) limit|usage limit reached|"rate_limit"'
}
