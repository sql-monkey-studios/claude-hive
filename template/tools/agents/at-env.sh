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
AT_ROOT=$(dirname "$(git -C "$AT_DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)")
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
: "${HANDOFF_WEEKLY_USED:=85}" "${RESET_GRACE_HOURS:=24}" "${DAY_MIN_AGENTS:=3}" "${NIGHT_PREFERRED_AGENTS:=1-2}"
: "${PEER_QUEUE_MIN:=5}" "${BEACON_FRESH_HOURS:=6}" "${DIGEST_HOUR:=9}" "${NIGHT_START:=20}" "${NIGHT_END:=9}"
: "${MAIN_BRANCH:=main}" "${MERGE_METHOD:=merge}" "${DISCORD:=0}" "${MIN_WEEKLY_REMAINING_FOR_TICKETS:=0}" "${SUCCESSION_RANK:=9}"
if [ -z "${REPO:-}" ]; then echo "at-env: REPO is not set in $AT_CONF" >&2; return 1 2>/dev/null || exit 1; fi
[ -n "${TZ:-}" ] && export TZ
export REPO
: "${TZ_LABEL:=$(date +%Z)}"
ROOT=${REPO_PATH:-$AT_ROOT}
# per repo and account local state, so several accounts or repos on one machine never collide
AT_SLUG=${REPO//\//__}
AT_STATE=$HOME/.claude/at/$AT_SLUG/$AT_ACCOUNT
mkdir -p "$AT_STATE"; export AT_STATE ROOT AT_SLUG
AT_OUTBOX=$AT_STATE/outbox.log

# ---- accounts and the triagemaster role -----------------------------------------------------------------
at_handles() { for f in "$AT_DIR"/accounts/*.conf; do [ -e "$f" ] || continue; b=$(basename "$f" .conf); case $b in _*|example-*) ;; *) echo "$b";; esac; done; }
at_rank_of() { sed -n 's/^SUCCESSION_RANK=\([0-9]*\).*/\1/p' "$AT_DIR/accounts/$1.conf" | head -1; }
at_rank1() { for h in $(at_handles); do [ "$(at_rank_of "$h")" = 1 ] && echo "$h"; done | head -1; }
at_peers() { if [ -n "${WATCH_PEERS:-}" ]; then echo $WATCH_PEERS; else for h in $(at_handles); do [ "$h" = "$AT_ACCOUNT" ] || echo "$h"; done; fi; }
at_triagemaster() { cat "$AT_STATE/triagemaster" 2>/dev/null || at_rank1; }
at_is_triagemaster() { [ "$(at_triagemaster)" = "$AT_ACCOUNT" ]; }

# ---- budget, day/night ----------------------------------------------------------------------------------
at_weekly_used()  { jq -r '.rate_limits.seven_day.used_percentage // 0 | floor' "$AT_STATE/usage-snapshot.json" 2>/dev/null || echo 0; }
at_weekly_reset() { jq -r '.rate_limits.seven_day.resets_at // 0 | floor' "$AT_STATE/usage-snapshot.json" 2>/dev/null || echo 0; }
# 0 when dispatching is allowed: under HANDOFF_WEEKLY_USED, or inside the last RESET_GRACE_HOURS before the weekly reset
at_budget_ok() {
  [ "$(at_weekly_used)" -lt "$HANDOFF_WEEKLY_USED" ] && return 0
  r=$(at_weekly_reset); [ "$r" -gt 0 ] && [ $(( r - $(date +%s) )) -le $(( RESET_GRACE_HOURS * 3600 )) ]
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
