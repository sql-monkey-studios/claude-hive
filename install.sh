#!/bin/bash
# Usage: install.sh <target-repo-path>
#        install.sh --private <workspace-dir> <client-checkout>...
#        install.sh --check <target-repo-path>
# Installs claude-hive (AT mode) into a git repo. Idempotent; safe to re-run to pick up script updates.
#   - tools/agents/        scripts, prompts, tests and service templates are refreshed from this template (they are
#                          vendored); accounts/*.conf you created are never touched; missing example/shared confs are added
#   - docs/agents/         hive.md, hive-debrief.md and discord.md are the hive's rules and are refreshed like the scripts;
#                          team-memory.md is your team's (copied only when missing)
#   - tools/agents/MANIFEST  the claude-hive version and a sha256 per hive-owned file; hive-drift.sh checks a repo against
#                          it, and files in tools/agents that the template no longer has are removed (accounts/ excepted).
#                          Hive files are never edited in a game: change claude-hive and re-run this.
#   - hive.conf            written from the template only when missing; never overwritten
#   - .claude/settings.json  the SessionStart hook (tools/agents/hive-join.sh) is merged in with jq when missing; your
#                          other settings are kept. Without jq the JSON is printed for you to add.
# Upgrading from claude-autotriage: autotriage.conf values are carried into a new hive.conf (the old file is kept), the
# old vendored at-*.sh scripts and at-* templates are removed, and the per-machine state dir ~/.claude/at/<repo>/<handle>
# moves to ~/.claude/hive/<repo>/<handle> by itself the first time a hive script runs on each machine.
# Upgrading from the old pf-* hive (tools/agents/pf-env.sh; Pickfight, Match3): accounts/_shared.conf's repo-wide keys
# (REPO, TRUSTED_TICKET_AUTHORS) and pf-discord-env.sh's server and channel ids go into a new hive.conf; the account confs'
# retired keys are renamed in place (NIGHT_START/END -> QUIET_START/END, DAY_AGENTS and NIGHT_AGENTS dropped,
# INSTALL_SCRIPT -> INSTALL_CMD, pf-*.sh -> hive-*.sh); a game-specific pf-* helper with no hive counterpart moves to
# tools/game/ instead of being pruned; hive.conf LEGACY_STATE records where each account's pf state lived, and hive-env.sh
# copies it into ~/.claude/hive/<repo>/<handle> the first time a hive script runs on each machine.
# --private: private client mode. Installs into a workspace dir that is NOT inside any git repo (refuses otherwise) and
# drives the listed client checkouts from there: local markdown tracker, single account, nothing about AT on GitHub.
# --check: read-only. Lists every template file the target's tools/agents/ (and docs/agents/ hive rules) lacks, so a
# hand-ported or partial copy cannot silently drop a piece, the background session (hive-keepalive.sh and friends) above
# all (issue #8). Exit 0 when nothing is missing, 1 when something is (re-run install.sh to add it), 2 on bad usage.
# Hand edits to files that are there are hive-drift.sh's job.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); T=$HERE/template
if [ "${1:-}" = --check ]; then
  [ $# -eq 2 ] && [ -d "$2" ] || { sed -n '4,4p' "$0"; exit 2; }
  C=$(cd "$2" && pwd); miss=0; bg=0
  while read -r f; do
    [ -f "$C/$f" ] && continue
    case ${f#tools/agents/} in
      hive-keepalive.sh|hive-session-prompt.md|hive-at-headless.sh|hive-watchdog.sh|hive-install-watchdog.sh|hive-install-macos.sh|launchd/hive-keepalive.plist.template|systemd/hive-keepalive.service.template|windows/hive-keepalive.ps1|windows/hive-install-task.ps1)
        echo "missing  $f   (background session: without it AT work dies with the terminal)"; bg=1;;
      *) echo "missing  $f";;
    esac; miss=$((miss+1))
  done < <( { ( cd "$T" && find tools/agents -type f ! -path 'tools/agents/accounts/*' ); for b in hive.md hive-debrief.md discord.md; do echo "docs/agents/$b"; done; } | sort)
  if [ $miss = 0 ]; then echo "install --check: $C has every claude-hive file (hand edits: tools/agents/hive-drift.sh)"; exit 0; fi
  [ $bg = 1 ] && echo "install --check: the background session is incomplete; closing the terminal would stop AT work"
  echo "install --check: $miss file(s) missing from $C; run: bash $HERE/install.sh $C"; exit 1
fi
. "$T/tools/agents/hive-label.sh"
PRIV=0; [ "${1:-}" = --private ] && { PRIV=1; shift; }
if [ $PRIV = 1 ]; then [ $# -ge 2 ] || { sed -n '3,3p' "$0"; exit 2; }; else [ $# -eq 1 ] || { sed -n '2,4p' "$0"; exit 2; }; fi
[ -d "$1" ] || { echo "install: $1 is not a directory" >&2; exit 1; }
TARGET=$(cd "$1" && pwd); shift
if [ $PRIV = 1 ]; then
  git -C "$TARGET" rev-parse --git-dir >/dev/null 2>&1 && { echo "install: --private target $TARGET is inside a git repo; AT would be committable there. Use a plain workspace dir." >&2; exit 1; }
  RP=""; for r in "$@"; do
    [ -d "$r" ] && git -C "$r" rev-parse --git-dir >/dev/null 2>&1 || { echo "install: $r is not a git checkout" >&2; exit 1; }
    a=$(cd "$r" && pwd); case $a in "$TARGET"/*) RP+="${a#$TARGET/} ";; *) RP+="$a ";; esac
  done; RP=${RP% }
else
  git -C "$TARGET" rev-parse --git-dir >/dev/null 2>&1 || { echo "install: $TARGET is not a git repo" >&2; exit 1; }
fi
echo "Installing claude-hive into $TARGET$([ $PRIV = 1 ] && echo " (private client mode: $RP)")"
NOTES=""; note() { NOTES+="  - $*"$'\n'; }

mkdir -p "$TARGET/tools/agents/accounts" "$TARGET/docs/agents"
# Git for Windows checks out CRLF by default and a CRLF hive-env.sh breaks every daemon (#226): pin LF. Idempotent; merges
# into an existing .gitattributes by appending only the lines it lacks. Not for --private (the workspace is no git repo).
if [ $PRIV = 0 ]; then
  GA=$TARGET/.gitattributes
  for l in "tools/agents/** text eol=lf" "hive.conf text eol=lf"; do
    grep -qxF "$l" "$GA" 2>/dev/null && continue
    [ -s "$GA" ] && [ -n "$(tail -c 1 "$GA")" ] && echo >> "$GA"
    echo "$l" >> "$GA"; note "Wrote '$l' to .gitattributes: commit it, then on Windows clones run: git add --renormalize . (CRLF scripts break the daemons)."
  done
fi
A=$TARGET/tools/agents; X=$(mktemp -d "${TMPDIR:-/tmp}/hive-install.XXXXXX"); trap 'rm -rf "$X"' EXIT
# The old pf-* hive (Pickfight, Match3): tools/agents/pf-env.sh marks it. What install needs from its scripts is read here,
# before the prune below removes them: the per-account state layout (LEGACY_STATE in hive.conf; hive-env.sh imports that
# state once per machine), the Discord ids and project name it hard-coded, and the name map for the renames.
PF=0; [ -f "$A/pf-env.sh" ] && PF=1; MOVED=""; LEGACY=""; PFSED=$X/pf.sed; : > "$PFSED"
pfmap() { case $1 in pf-hive.sh) echo hive.sh;; pf-hive-*) echo "hive-${1#pf-hive-}";; pf-*) echo "hive-${1#pf-}";; statusline-usage.sh) echo statusline.sh;; *) echo "$1";; esac; }
if [ $PF = 1 ]; then
  pfe=$(tr -d '\r' < "$A/pf-env.sh")
  LEGACY=$(printf '%s\n' "$pfe" | sed -nE 's/.*"\$PF_ACCOUNT" = "?([A-Za-z0-9_-]+)"? \]; then PF_STATE=\$HOME\/([^;]*);.*/\1=\2/p')
  LEGACY=$(echo $LEGACY $(printf '%s\n' "$pfe" | sed -nE 's/.*else PF_STATE=\$HOME\/([^;]*); fi.*/\1/p' | head -n 1) | sed 's/\$PF_ACCOUNT/{handle}/g; s/\${PF_ACCOUNT}/{handle}/g')
  PF_NAME=$(printf '%s\n' "$pfe" | sed -n 's/.*with title \\"\([^\\]*\)\\".*/\1/p' | head -n 1)
  pfd() { [ -f "$A/pf-discord-env.sh" ] && tr -d '\r' < "$A/pf-discord-env.sh" | sed -n "s/^PF_DISCORD_DEFAULT_$1=\([0-9]*\).*/\1/p" | head -n 1; }
  PF_GUILD=$(pfd GUILD || true); PF_BUGS=$(pfd BUGS || true); PF_DEV=$(pfd DEV || true)
  # renames for the team's confs and carried values: script names that have a hive counterpart, then the retired keys
  for f in "$T"/tools/agents/hive-* pf-hive.sh pf-hive-join.sh pf-hive-failover.sh statusline-usage.sh; do
    b=${f##*/}; case $b in hive-*) b=pf-${b#hive-};; esac; h=$(pfmap "$b")
    [ -f "$T/tools/agents/$h" ] && printf 's/(^|[^A-Za-z0-9_.-])%s/\\1%s/g\n' "$(printf '%s' "$b" | sed 's/\./\\./g')" "$h" >> "$PFSED"
  done
  cat >> "$PFSED" <<'SED'
s/(^|[^A-Za-z0-9_])PF_([A-Z][A-Z0-9_]*)/\1HIVE_\2/g
s#docs/agents/autotriage(-debrief)?\.md#docs/agents/hive\1.md#g
/^DAY_AGENTS=/d
/^NIGHT_AGENTS=/d
s/^NIGHT_START=/QUIET_START=/
s/^NIGHT_END=/QUIET_END=/
s/^INSTALL_SCRIPT=([^[:space:]#]+)/INSTALL_CMD="bash \1"/
s/^#[[:space:]]*INSTALL_SCRIPT=/# INSTALL_CMD=/
s/day mode worker target/worker target/
s/night mode begins at this hour/quiet hours begin: pings only for critical and high/
s/night mode ends at this hour/quiet hours end/
s#timezone for day/night#timezone for quiet hours#
s/Sourced first;/Sourced after hive.conf;/
SED
  # game-specific helpers (no hive counterpart) are the game's: they move to tools/game/ instead of being pruned
  for f in "$A"/*; do
    [ -f "$f" ] || continue; b=${f##*/}
    case $b in MANIFEST|.DS_Store) continue;; esac
    [ -f "$T/tools/agents/$(pfmap "$b")" ] && continue
    mkdir -p "$TARGET/tools/game"; d=$TARGET/tools/game/$b
    if [ ! -e "$d" ]; then mv "$f" "$d"; elif cmp -s "$f" "$d"; then rm -f "$f"; else d=$d.from-agents; mv "$f" "$d"; fi
    echo "  moved tools/agents/$b -> ${d#$TARGET/} (game-specific: no hive counterpart)"; MOVED+="${d#$TARGET/} "
  done
  [ -n "$MOVED" ] && note "Game-specific helpers moved out of tools/agents (the hive owns that dir): ${MOVED% }. Update every reference to their old tools/agents/ path (CLAUDE.md, docs, tests, other scripts). The hive scripts never call them: whatever pf-ship.sh or another pf-* script ran (version bump, font refresh, merge fixers) must be wired back in through hive.conf (TEST_CMD, INSTALL_CMD, WATCH_HOOKS) or the game's own docs. A helper that read PF_STATE or PF_ACCOUNT reads HIVE_STATE / HIVE_ACCOUNT now."
  # the team's account confs: retired keys and script names (examples are refreshed from the template below)
  for f in "$A"/accounts/*.conf; do
    [ -f "$f" ] || continue; b=${f##*/}; case $b in example-*) continue;; esac
    sed -E -f "$PFSED" "$f" > "$X/conf"
    if cmp -s "$X/conf" "$f"; then :; else cat "$X/conf" > "$f"; echo "  renamed retired keys in tools/agents/accounts/$b"; fi
  done
  S=$TARGET/.claude/settings.json
  if [ -f "$S" ] && grep -qE 'tools/agents/(pf-hive-join|statusline-usage)\.sh' "$S"; then
    sed -e 's#tools/agents/pf-hive-join\.sh#tools/agents/hive-join.sh#g; s#tools/agents/statusline-usage\.sh#tools/agents/statusline.sh#g' "$S" > "$X/settings" && cat "$X/settings" > "$S"
    echo "  pointed .claude/settings.json at hive-join.sh / statusline.sh"
  fi
fi
# claude-autotriage leftovers: the vendored scripts and templates it installed (never accounts/ or docs, which are yours)
OLD="at-atlas.sh at-automerge.sh at-dupe-check.sh at-env.sh at-keepalive.sh at-mode.sh at-msg-leakcheck.sh at-msg.sh
  at-notify.sh at-outbox-wait.sh at-rate.sh at-session-prompt.md at-ship.sh at-status-refresh.sh at-succession.sh
  at-triage-watch.sh at-watch-peers.sh at-resume.sh at-watch-guard.sh launchd/at-keepalive.plist.template
  launchd/at-resume.plist.template systemd/at-keepalive.service.template"
removed=0; for f in $OLD; do
  [ -f "$TARGET/tools/agents/$f" ] && { rm -f "$TARGET/tools/agents/$f"; echo "  removed tools/agents/$f (renamed hive-*)"; removed=1; }
done
# scripts, prompts, tests, service templates, README: refreshed
( cd "$T/tools/agents" && find . -type f ! -path './accounts/*' | sed 's|^\./||' ) | while read -r f; do
  mkdir -p "$TARGET/tools/agents/$(dirname "$f")"
  if [ -f "$TARGET/tools/agents/$f" ] && cmp -s "$T/tools/agents/$f" "$TARGET/tools/agents/$f"; then continue; fi
  cp -p "$T/tools/agents/$f" "$TARGET/tools/agents/$f"; echo "  updated tools/agents/$f"
done
# account confs: only add what is missing
for f in "$T"/tools/agents/accounts/*.conf; do
  b=$(basename "$f")
  if [ -e "$TARGET/tools/agents/accounts/$b" ]; then
    case $b in example-*) cp -p "$f" "$TARGET/tools/agents/accounts/$b";; esac   # examples track the template
  else cp -p "$f" "$TARGET/tools/agents/accounts/$b"; echo "  added tools/agents/accounts/$b"; fi
done
# the team's account confs: keys the hive no longer reads are dropped (the hub's per-account limits and pace governor
# replaced them), so no stale threshold sits next to the one the hub app shows; with a studio, MAX_WORKERS is the hub's too
RETIRED='HANDOFF_[A-Z_]*|FIVE_H_SLOW_USED|WORKER_TARGET|PACE_SLACK|DAY_AGENTS|NIGHT_AGENTS'
grep -qE '^STUDIO_REPO=[^[:space:]#]' "$TARGET/hive.conf" 2>/dev/null && RETIRED="$RETIRED|MAX_WORKERS"
for f in "$TARGET"/tools/agents/accounts/*.conf; do
  [ -f "$f" ] || continue; b=${f##*/}; case $b in example-*) continue;; esac
  sed -E "/^[[:space:]]*($RETIRED)=/d" "$f" > "$X/conf"
  cmp -s "$X/conf" "$f" || { cat "$X/conf" > "$f"; echo "  dropped retired keys from tools/agents/accounts/$b"; }
done
# docs: the hive's rules track the template; the team's own docs only when missing
HIVE_DOCS="hive.md hive-debrief.md discord.md"
for f in "$T"/docs/agents/*.md; do
  b=$(basename "$f"); d=$TARGET/docs/agents/$b
  if [ ! -e "$d" ]; then cp "$f" "$d"; echo "  added docs/agents/$b"
  elif cmp -s "$f" "$d"; then :
  elif case " $HIVE_DOCS " in *" $b "*) true;; *) false;; esac; then cp "$f" "$d"; echo "  updated docs/agents/$b"
  else echo "  kept docs/agents/$b (your team's; differs from the template)"; fi
done
# files the template no longer ships (renamed or retired scripts); accounts/ is the team's
( cd "$TARGET" && find tools/agents -type f ! -path 'tools/agents/accounts/*' ! -name MANIFEST ! -name .DS_Store ) | while read -r f; do
  [ -f "$T/$f" ] || { rm -f "$TARGET/$f"; echo "  removed $f (not in the template)"; }
done
find "$TARGET/tools/agents" -mindepth 1 -type d -empty -delete 2>/dev/null || true
# MANIFEST: what hive-drift.sh checks (sums ignore CRs, as hive-drift.sh does)
hsum() { tr -d '\r' < "$1" | if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1; }
{
  echo "# Installed by claude-hive's install.sh. Do not edit hive files in this repo: change claude-hive and re-install."
  echo "# claude-hive $(git -C "$HERE" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  ( cd "$TARGET" && { find tools/agents -type f ! -path 'tools/agents/accounts/*' ! -name MANIFEST ! -name .DS_Store; for b in $HIVE_DOCS; do [ -f "docs/agents/$b" ] && echo "docs/agents/$b"; done; } | sort ) |
    while read -r f; do echo "$(hsum "$TARGET/$f") $f"; done
} > "$TARGET/tools/agents/MANIFEST"
echo "  wrote tools/agents/MANIFEST"
for b in autotriage.md autotriage-debrief.md; do
  [ -e "$TARGET/docs/agents/$b" ] && note "docs/agents/$b is kept. The current rules are in docs/agents/$([ $b = autotriage.md ] && echo hive.md || echo hive-debrief.md): carry your team's edits over, then git rm the old file and fix links to it (CLAUDE.md)."
done

# hive.conf: only when missing; from autotriage.conf, or from the pf-* hive's accounts/_shared.conf, when upgrading
cat > "$X/at.sed" <<'SED'
s/(^|[^A-Za-z0-9_])at-([a-z-]+)\.sh/\1hive-\2.sh/g
s/autotriage\.conf/hive.conf/g
s/(^|[^A-Za-z0-9_])AT_([A-Z_]+)/\1HIVE_\2/g
SED
# carry <conf> <all> <sed-file>: each KEY=value line of <conf>, renamed by <sed-file>, goes into $tmp (the hive.conf being
# written): a key the template has replaces its line in place; any other key is appended (all=1) or left out (all=0).
# Two autotriage keys change meaning: DISCORD (was the Discord channel plugin, now the project bot) and the retired
# BEACON_ISSUE / DISCORD_STATE_DIR (the usage beacon is on the private channel now).
carry() {
  local line k v
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    case $line in [A-Za-z_]*=*) ;; *) continue;; esac
    k=${line%%=*}; case $k in *[!A-Za-z0-9_]*) continue;; esac
    v=${line#*=}; v=${v%%#*}; v=$(printf '%s' "$v" | sed 's/[[:space:]]*$//; s/^"//; s/"$//')
    case $k in
      BEACON_ISSUE) [ -n "$v" ] && note "BEACON_ISSUE=$v was dropped: the usage beacon is a USAGE message on the private channel now (hive-beacon.sh). Issue #$v can be closed."; continue;;
      DISCORD_STATE_DIR) [ -n "$v" ] && note "DISCORD_STATE_DIR was dropped: the Discord channel plugin is no longer used."; continue;;
      DISCORD) if [ "$v" = 1 ]; then
          note "DISCORD=1 meant the Discord channel plugin; in claude-hive DISCORD=1 is the project bot (hive.md rules 18-21), which needs DISCORD_GUILD, the channel ids and a bot token in each machine's discord.conf. It is set to DISCORD=0 until you set those up."
        fi; continue;;
    esac
    line=$(printf '%s' "$line" | sed -E -f "$3"); [ -n "$line" ] || continue
    k=${line%%=*}
    if grep -q "^$k=" "$tmp"; then
      putline "$k" "$line"
    elif [ "$2" = 1 ]; then extra+="$line"$'\n'; fi
  done < "$1"
}
# putline <KEY> <line>: <line> replaces the template's KEY= line in $tmp; a <line> without a comment keeps the template's
putline() {
  K=$1 L=$2 awk 'index($0, ENVIRON["K"] "=") == 1 && !d { s = ENVIRON["L"]; c = index($0, " #")
      if (c && !index(s, " #")) { while (length(s) < c - 1) s = s " "; s = s substr($0, c) }
      print s; d = 1; next } { print }' "$tmp" > "$tmp.n" && mv "$tmp.n" "$tmp"
}
# setkey <KEY> <value>: sets a template key in $tmp (quoted unless a number), keeping the line's comment
setkey() { local q='"'; case $2 in ''|*[!0-9]*) ;; *) q="";; esac; putline "$1" "$1=$q$2$q"; }
if [ ! -e "$TARGET/hive.conf" ]; then
  if [ $PRIV = 1 ]; then
    sed -e "s#{{REPO}}##" -e "s#{{TRACKER}}#local#" -e "s#{{TRACKER_DIR}}#.scratch#" -e "s#{{PRIVATE}}#1#g" -e "s#{{REPO_PATHS}}#$RP#" "$T/hive.conf.template" > "$TARGET/hive.conf"
    mkdir -p "$TARGET/.scratch"; msg="private, TRACKER=local, REPO_PATHS=$RP"
  else
    slug=$(git -C "$TARGET" remote get-url origin 2>/dev/null | sed -E 's#^.*[:/]([^/:]+/[^/]+)$#\1#; s#\.git$##' || true)
    sed -e "s#{{REPO}}#${slug:-owner/name}#" -e "s#{{TRACKER}}#github#" -e "s#{{TRACKER_DIR}}##" -e "s#{{PRIVATE}}#0#g" -e "s#{{REPO_PATHS}}##" "$T/hive.conf.template" > "$TARGET/hive.conf"
    msg="REPO=${slug:-owner/name}"
  fi
  old=$TARGET/autotriage.conf; shared=$A/accounts/_shared.conf
  tmp=$TARGET/hive.conf.tmp.$$; extra=""
  if [ -f "$old" ]; then
    cp "$TARGET/hive.conf" "$tmp"; carry "$old" 1 "$X/at.sed"
    [ -n "$extra" ] && printf '\n# --- Carried over from autotriage.conf (not in the hive template) ---\n%s' "$extra" >> "$tmp"
    mv "$tmp" "$TARGET/hive.conf"
    echo "  wrote hive.conf from autotriage.conf ($msg; autotriage.conf kept)"
    note "hive.conf was written from autotriage.conf. Review it (new keys: PROJECT_NAME, OWNER, HIVE_TZ, REQUIRE_REVIEW_PASS, TRUSTED_TICKET_AUTHORS, DISCORD_*), commit it, and git rm autotriage.conf. REQUIRE_REVIEW_PASS=1 is new and on: PRs merge only once they carry the review-passed label (create it, step 2); set 0 to keep the old behaviour."
  elif [ $PF = 1 ]; then
    # the pf-* hive kept its repo-wide values (REPO, TRUSTED_TICKET_AUTHORS) in accounts/_shared.conf: they move to hive.conf
    cp "$TARGET/hive.conf" "$tmp"; [ -f "$shared" ] && carry "$shared" 0 "$PFSED"
    [ -n "$PF_NAME" ] && setkey PROJECT_NAME "$PF_NAME"
    if [ -n "$PF_GUILD" ]; then
      setkey DISCORD 1; setkey DISCORD_GUILD "$PF_GUILD"
      [ -n "$PF_BUGS" ] && setkey DISCORD_BUGS_CHANNEL "$PF_BUGS"; [ -n "$PF_DEV" ] && setkey DISCORD_DEV_CHANNEL "$PF_DEV"
      note "DISCORD=1, with the server and channel ids pf-discord-env.sh had built in. Each machine's bot token comes along with its state (pf-discord.conf -> discord.conf)."
    fi
    mv "$tmp" "$TARGET/hive.conf"
    if [ -f "$shared" ]; then   # drop the moved keys (and the comment block right above each) from _shared.conf
      keys=" $(sed -n 's/^\([A-Z_][A-Z0-9_]*\)=.*/\1/p' "$T/hive.conf.template" | tr '\n' ' ') "
      K=$keys awk '/^[[:space:]]*#/ { buf = buf $0 "\n"; next }
        /^[[:space:]]*\r?$/ { printf "%s", buf; buf = ""; print; next }
        { k = $0; sub(/=.*/, "", k); if (index(ENVIRON["K"], " " k " ")) { buf = ""; next }; printf "%s", buf; buf = ""; print }
        END { printf "%s", buf }' "$shared" > "$X/shared"
      cmp -s "$X/shared" "$shared" || { cat "$X/shared" > "$shared"; echo "  moved the repo-wide keys of tools/agents/accounts/_shared.conf into hive.conf"; }
    fi
    echo "  wrote hive.conf from the pf-* hive ($msg)"
    note "hive.conf was written from the pf-* hive (the repo-wide keys of accounts/_shared.conf, such as REPO and TRUSTED_TICKET_AUTHORS$([ -n "$PF_NAME" ] && echo ", PROJECT_NAME from pf-env.sh")). Review and commit it. The pf scripts hard-coded what hive.conf now holds: fill in DECISIONS_ISSUE, OWNER, HIVE_TZ, HOT_FILES, TEST_CMD, BOOT_CHECK_CMD, INSTALL_CMD, FEATURE_DOC/FEATURE_PATHS and REQUIRE_CI from the old pf-ship.sh / pf-automerge.sh (git show HEAD:tools/agents/pf-ship.sh). REQUIRE_REVIEW_PASS=1 is on: PRs merge only once they carry the review-passed label (create it, step 2); set 0 to keep the old behaviour."
  else echo "  wrote hive.conf ($msg)"; fi
else
  echo "  kept hive.conf"
  [ -f "$TARGET/autotriage.conf" ] && note "autotriage.conf is no longer read (hive.conf is); git rm it once hive.conf has its values."
fi
if [ -n "$LEGACY" ] && ! grep -q '^LEGACY_STATE=' "$TARGET/hive.conf"; then
  { echo; echo '# --- The old pf-* hive ---'
    echo '# Its per-account state dirs, relative to $HOME: "<handle>=<dir>" rules, then the dir of every other handle. On each'
    echo '# machine, the first hive script run copies the known files from there into ~/.claude/hive/<repo>/<handle>/ (hive-env.sh).'
    echo '# Delete this block once every machine has run the hive.'
    echo "LEGACY_STATE=\"$LEGACY\""; } >> "$TARGET/hive.conf"
  echo "  added LEGACY_STATE=\"$LEGACY\" to hive.conf (one-time state import on each machine)"
fi
chmod +x "$TARGET"/tools/agents/*.sh "$TARGET"/tools/agents/tests/*.sh "$TARGET"/tools/agents/windows/*.sh 2>/dev/null || true

# This machine's watchdog (claude-hive #121): launchers generated under ~/.claude/hive/, started by you (step 7). The stack
# decides what it runs, so a repo added to projects.conf later needs no re-install. On Windows that registers the account's
# real scheduled tasks pointed at TARGET, so (#262) it only happens for a main checkout outside the temp dir: a linked
# worktree or a test fixture would re-point the live tasks at a path that is later deleted. HIVE_INSTALL_NO_WATCHDOG=1
# always skips it; HIVE_INSTALL_FORCE_WATCHDOG=1 always runs it.
wd_skip=""
if [ $PRIV != 0 ]; then wd_skip=private
elif [ "${HIVE_INSTALL_NO_WATCHDOG:-0}" = 1 ]; then
  wd_skip=HIVE_INSTALL_NO_WATCHDOG=1
elif [ "${HIVE_INSTALL_FORCE_WATCHDOG:-0}" != 1 ]; then
  gd=$(git -C "$TARGET" rev-parse --absolute-git-dir 2>/dev/null) && gc=$(git -C "$TARGET" rev-parse --git-common-dir 2>/dev/null)
  if [ -n "${gd:-}" ] && [ -n "${gc:-}" ]; then
    gc=$(cd "$TARGET" && cd "$gc" 2>/dev/null && pwd -P); gd=$(cd "$gd" 2>/dev/null && pwd -P)
    [ -n "$gc" ] && [ "$gd" != "$gc" ] && wd_skip="the target is a linked git worktree"
  fi
  if [ -z "$wd_skip" ]; then
    real=$(cd "$TARGET" && pwd -P)
    for tmpd in "${TMPDIR:-}" "${TEMP:-}" "${TMP:-}" /tmp /var/tmp; do
      [ -n "$tmpd" ] || continue
      tmpd=$(cd "$(cygpath -u "$tmpd" 2>/dev/null || echo "$tmpd")" 2>/dev/null && pwd -P) || continue
      [ "$tmpd" = / ] && continue
      case $real/ in "$tmpd"/*) wd_skip="the target is under the temp dir ($tmpd)"; break;; esac
    done
  fi
fi
if [ -z "$wd_skip" ]; then
  bash "$A/hive-install-watchdog.sh" || note "The watchdog launchers were not generated (no account: set HIVE_ACCOUNT or log in with gh, then run: bash tools/agents/hive-install-watchdog.sh)."
elif [ "$wd_skip" != private ]; then
  echo "  skipped the watchdog launchers/tasks: $wd_skip. To register them for this checkout: bash $TARGET/tools/agents/hive-install-watchdog.sh (or re-run with HIVE_INSTALL_FORCE_WATCHDOG=1)"
fi

# SessionStart hook: every session on every machine joins the hive (hive-join.sh)
HOOK=$(sed -n '3s/^#[[:space:]]*//p' "$T/tools/agents/hive-join.sh")
S=$TARGET/.claude/settings.json
if [ -f "$S" ] && grep -q 'hive-join\.sh' "$S"; then echo "  kept .claude/settings.json (SessionStart hook present)"
elif command -v jq >/dev/null 2>&1 && { [ ! -f "$S" ] || jq -e . "$S" >/dev/null 2>&1; }; then
  mkdir -p "$TARGET/.claude"; [ -f "$S" ] || echo '{}' > "$S"
  jq --argjson h "$HOOK" '.hooks.SessionStart = ((.hooks.SessionStart // []) + $h.hooks.SessionStart)' "$S" > "$S.tmp.$$" && mv "$S.tmp.$$" "$S"
  echo "  merged the SessionStart hook (hive-join.sh) into .claude/settings.json"
else
  note "Add the SessionStart hook to $S (jq missing or the file is not valid JSON):"$'\n'"      $HOOK"
fi

# Old claude-autotriage runtime pieces on this machine
if [ $removed = 1 ] || [ -f "$TARGET/autotriage.conf" ]; then
  note "State: ~/.claude/at/<repo>/<handle>/ moves to ~/.claude/hive/<repo>/<handle>/ by itself the first time a hive script runs on each machine (mode, outbox, inbox, msg.conf, usage snapshot carry over). Stop the old at-* screen sessions first (screen -ls | grep at-), then start the hive ones."
  note "Status line: in .claude/settings.local.json (each machine) change AT_ACCOUNT= to HIVE_ACCOUNT= in the statusLine command."
  for p in "$HOME"/Library/LaunchAgents/*at-keepalive*.plist "$HOME"/.config/systemd/user/*at-keepalive*.service; do
    [ -e "$p" ] && note "Old keepalive job $p still runs tools/agents/at-keepalive.sh: unload and delete it, then install the hive-keepalive template (step 7)."
  done
  for p in "$HOME"/Library/LaunchAgents/*at-resume*.plist; do
    [ -e "$p" ] && note "Old resume job $p still runs tools/agents/at-resume.sh: unload and delete it, then install launchd/hive-resume.plist.template (step 7)."
  done
  note "Watcher guard: if a machine's .claude/settings.local.json has a Stop hook running at-watch-guard.sh, change it to HIVE_ACCOUNT=<handle> bash <repo>/tools/agents/hive-watch-guard.sh."
fi
# Old pf-* hive runtime pieces on this machine
if [ $PF = 1 ]; then
  note "State: each machine imports its pf-* state (msg.conf, discord.conf, triagemaster, mode, inbox, Discord cursors, usage snapshot) into ~/.claude/hive/<repo>/<handle>/ the first time a hive script runs there (LEGACY_STATE in hive.conf; the old files are copied, never moved). Stop the old pf-* screen sessions and supervisors first (screen -ls | grep pf), then start the hive ones."
  note "Account confs: NIGHT_START/NIGHT_END are QUIET_START/QUIET_END, DAY_AGENTS and NIGHT_AGENTS are retired (the pace governor sets the worker count; quiet hours only limit pings), INSTALL_SCRIPT is INSTALL_CMD. Commit the renamed confs."
  note "Status line: in .claude/settings.local.json (each machine) change PF_ACCOUNT= to HIVE_ACCOUNT= and statusline-usage.sh to statusline.sh. Any Stop hook running pf-*.sh moves to its hive-*.sh name."
  for p in "$HOME"/Library/LaunchAgents/*pf-*.plist "$HOME"/.config/systemd/user/*pf-*.service; do
    [ -e "$p" ] && note "Old job $p still runs a pf-* script: unload and delete it, then install the hive-keepalive / hive-resume template (step 7)."
  done
  note "Windows: re-register the scheduled task with windows/hive-install-task.ps1 (the pf-* task runs scripts that are gone)."
fi
[ -n "$NOTES" ] && printf '\nUpgrade notes:\n%s' "$NOTES"

if [ $PRIV = 1 ]; then cat <<MSG

Done (private client mode). Nothing was written inside the client checkouts. Remaining manual steps:

1. Edit $TARGET/hive.conf: MAIN_BRANCH (the branch AT merges into), SCOPE_FILTER, WATCH_HOOKS, STATUS_HOOK, TEST_CMD,
   REQUIRE_CI. Tickets go in $TARGET/.scratch/<feature>/issues/NN-slug.md with a "Status: needs-triage" line.
2. Copy tools/agents/accounts/example-triagemaster.conf to tools/agents/accounts/<your-github-handle>.conf.
3. Status line: add to $TARGET/.claude/settings.local.json (needs jq):
     "statusLine": { "type": "command", "command": "HIVE_ACCOUNT=<handle> bash $TARGET/tools/agents/statusline.sh" }
4. Add to $TARGET/CLAUDE.md (the workspace one, never a client repo's):
     ### Autonomous triage (private)
     AT mode rules: docs/agents/hive.md. Confidential: never mention AT or tools/agents in client repos, PRs or client-facing text.
5. Keep $TARGET out of any repo and any client-shared folder. Check: HIVE_ACCOUNT=<handle> bash tools/agents/hive-at-mode.sh
   Private mode never uses the private channel, Discord, beacons or reserve sessions.
6. Optional: the watcher guard (Stop hook in $TARGET/.claude/settings.local.json running
   HIVE_ACCOUNT=<handle> bash $TARGET/tools/agents/hive-watch-guard.sh) and, on macOS, launchd/hive-resume.plist.template
   to restart work stalled on a usage limit (every 10 min, zero tokens).
MSG
exit 0; fi

cat <<MSG

Done. Remaining manual steps:

1. Edit $TARGET/hive.conf: set DECISIONS_ISSUE, PROJECT_NAME, OWNER, HIVE_TZ, and any of HOT_FILES, TEST_CMD,
   BOOT_CHECK_CMD, INSTALL_CMD, MERGE_METHOD, TRUSTED_TICKET_AUTHORS. Empty optional values are skipped. Never put a
   secret in it: the channel topic and Discord token live in each machine's ~/.claude/hive/<repo>/<handle>/.
2. Create the labels and the decisions issue on GitHub (once per repo):
     gh label create conflict-risk  -R <owner/name> -c D93F0B -d "Edits a hot shared file; triagemaster only"
     gh label create review-blocked -R <owner/name> -c B60205 -d "Reviewer found a confirmed bug; do not merge"
     gh label create review-passed  -R <owner/name> -c 0E8A16 -d "Reviewer pass done; mergeable"
     gh label create $HIVE_INSTALL_LABEL   -R <owner/name> -c $HIVE_INSTALL_LABEL_COLOR -d "$HIVE_INSTALL_LABEL_DESC"
     gh issue create -R <owner/name> -t "Owner decisions" -b "Decisions that need a human; the daily digest reads this."
   Put the issue number into hive.conf. (Also create the Atlas triage labels if you do not have them:
   needs-triage needs-info ready-for-agent ready-for-human wontfix enhancement critical high medium low;
   hive-priority-migrate.sh creates them and retires p1 p2 p3.)
3. Copy tools/agents/accounts/example-triagemaster.conf (one account), example-dev.conf (the others) and, for a spare
   subscription, example-reserve.conf to <github-handle>.conf: in the studio repo's accounts/ folder when hive.conf sets STUDIO_REPO (one roster
   for every project), else in tools/agents/accounts/. Commit them with hive.conf,
   .claude/settings.json and docs/agents/*.md (fill in team-memory.md's per-dev lines).
4. Private channel: HIVE_ACCOUNT=<handle> bash tools/agents/hive-msg.sh init on one machine; give the HIVE_MSG_TOPIC line
   to each teammate out of band for their own msg.conf. Optional Discord bot: hive.conf DISCORD_* keys plus
   HIVE_DISCORD_TOKEN=<bot token> in each machine's discord.conf (docs/agents/hive.md rules 18-21).
5. Status line: add to $TARGET/.claude/settings.local.json (project-scoped, so other projects keep their own; needs jq):
     "statusLine": { "type": "command", "command": "HIVE_ACCOUNT=<handle> bash $TARGET/tools/agents/statusline.sh" }
   Not ~/.claude/settings.json: a global status line shows (and beacons) this repo's AT state in every project.
6. Add to the repo's CLAUDE.md:
     ### The hive (autonomous triage)
     AT mode rules, scripts and per-account settings: read docs/agents/hive.md (team debrief: hive-debrief.md;
     team preferences: team-memory.md).
7. Keep the background session alive. Required: without it, AT work stops when the terminal closes (installs nothing by itself):
     macOS: fill tools/agents/launchd/hive-keepalive.plist.template, save to ~/Library/LaunchAgents/, launchctl load it.
     Linux: fill tools/agents/systemd/hive-keepalive.service.template, save to ~/.config/systemd/user/, systemctl --user enable --now.
     Windows (Git Bash): tools/agents/windows/README.md.
     Or by hand: HIVE_ACCOUNT=<handle> bash tools/agents/hive-keepalive.sh
   Or the watchdog (macOS, Linux; zero tokens), generated above under ~/.claude/hive/: run the printed hive-start-*.command
   once (and at login). It starts the always-on session, msg, voice and, on the triagemaster's machine, one automerger per
   repo in the studio stack; a repo added to hive/projects.conf gets its daemons on the next tick. A later install.sh run
   refreshes it; a running watchdog picks up the new logic when its screen restarts (screen -S hive-watchdog-<repo>-<handle> -X quit,
   then the starter again).
   A session parked on a usage limit is nudged to carry on once the limit resets (STALL_MINUTES, default 15).
   Watcher guard, on the machine whose session runs AT (Claude Code Stop hook; blocks going idle while AT is on and the
   triage watcher isn't running; not for a control-panel terminal):
     .claude/settings.local.json: "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "HIVE_ACCOUNT=<handle> bash $TARGET/tools/agents/hive-watch-guard.sh"}]}]}
   Restart after usage limits (needed if AT ever runs outside the keepalive, e.g. in your own terminal):
     macOS: fill tools/agents/launchd/hive-resume.plist.template the same way, save, launchctl load it (every 10 min, zero tokens).
   Reserve account: HIVE_ACCOUNT=<handle> bash tools/agents/hive-reserve.sh --install on its machine.
8. Windows teammates: install wrote these to .gitattributes (commit it) so Git Bash never sees CRLF scripts:
     tools/agents/** text eol=lf
     hive.conf text eol=lf
   A Windows clone made before that: git add --renormalize . && git checkout -- tools/agents hive.conf
9. Check: HIVE_ACCOUNT=<handle> bash tools/agents/hive-at-mode.sh   (prints AT·on pace or AT·ahead)
          bash tools/agents/hive.sh status                           (the whole hive)
          bash tools/agents/tests/all.sh                             (offline tests)
          bash $HERE/install.sh --check $TARGET                      (no hive file missing)

   Installing or upgrading in a game goes in a PR that carries the $HIVE_INSTALL_LABEL label (hive-ship.sh adds it when MANIFEST
   changes and the hive files match it; by hand: gh pr create --label $HIVE_INSTALL_LABEL, or gh pr edit <n> --add-label $HIVE_INSTALL_LABEL), else the automerger holds it.
MSG
