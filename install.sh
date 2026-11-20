#!/bin/bash
# Usage: install.sh <target-repo-path>
#        install.sh --private <workspace-dir> <client-checkout>...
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
# --private: private client mode. Installs into a workspace dir that is NOT inside any git repo (refuses otherwise) and
# drives the listed client checkouts from there: local markdown tracker, single account, nothing about AT on GitHub.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); T=$HERE/template
PRIV=0; [ "${1:-}" = --private ] && { PRIV=1; shift; }
if [ $PRIV = 1 ]; then [ $# -ge 2 ] || { sed -n '3,3p' "$0"; exit 2; }; else [ $# -eq 1 ] || { sed -n '2,3p' "$0"; exit 2; }; fi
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

# hive.conf: only when missing; from autotriage.conf when upgrading
if [ ! -e "$TARGET/hive.conf" ]; then
  if [ $PRIV = 1 ]; then
    sed -e "s#{{REPO}}##" -e "s#{{TRACKER}}#local#" -e "s#{{TRACKER_DIR}}#.scratch#" -e "s#{{PRIVATE}}#1#g" -e "s#{{REPO_PATHS}}#$RP#" "$T/hive.conf.template" > "$TARGET/hive.conf"
    mkdir -p "$TARGET/.scratch"; msg="private, TRACKER=local, REPO_PATHS=$RP"
  else
    slug=$(git -C "$TARGET" remote get-url origin 2>/dev/null | sed -E 's#^.*[:/]([^/:]+/[^/]+)$#\1#; s#\.git$##' || true)
    sed -e "s#{{REPO}}#${slug:-owner/name}#" -e "s#{{TRACKER}}#github#" -e "s#{{TRACKER_DIR}}##" -e "s#{{PRIVATE}}#0#g" -e "s#{{REPO_PATHS}}##" "$T/hive.conf.template" > "$TARGET/hive.conf"
    msg="REPO=${slug:-owner/name}"
  fi
  old=$TARGET/autotriage.conf
  if [ -f "$old" ]; then
    # Carry every KEY=value line over: a key the template has replaces its line in place; any other key is appended.
    # Two keys change meaning: DISCORD (was the Discord channel plugin, now the project bot) and the retired
    # BEACON_ISSUE / DISCORD_STATE_DIR (the usage beacon is on the private channel now).
    tmp=$TARGET/hive.conf.tmp.$$; extra=""
    cp "$TARGET/hive.conf" "$tmp"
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
      line=$(printf '%s' "$line" | sed -E 's/(^|[^A-Za-z0-9_])at-([a-z-]+)\.sh/\1hive-\2.sh/g; s/autotriage\.conf/hive.conf/g; s/(^|[^A-Za-z0-9_])AT_([A-Z_]+)/\1HIVE_\2/g')
      if grep -q "^$k=" "$tmp"; then
        K=$k L=$line awk 'index($0, ENVIRON["K"] "=") == 1 && !d { print ENVIRON["L"]; d = 1; next } { print }' "$tmp" > "$tmp.n" && mv "$tmp.n" "$tmp"
      else extra+="$line"$'\n'; fi
    done < "$old"
    [ -n "$extra" ] && printf '\n# --- Carried over from autotriage.conf (not in the hive template) ---\n%s' "$extra" >> "$tmp"
    mv "$tmp" "$TARGET/hive.conf"
    echo "  wrote hive.conf from autotriage.conf ($msg; autotriage.conf kept)"
    note "hive.conf was written from autotriage.conf. Review it (new keys: PROJECT_NAME, OWNER, HIVE_TZ, REQUIRE_REVIEW_PASS, TRUSTED_TICKET_AUTHORS, DISCORD_*), commit it, and git rm autotriage.conf. REQUIRE_REVIEW_PASS=1 is new and on: PRs merge only once they carry the review-passed label (create it, step 2); set 0 to keep the old behaviour."
  else echo "  wrote hive.conf ($msg)"; fi
else
  echo "  kept hive.conf"
  [ -f "$TARGET/autotriage.conf" ] && note "autotriage.conf is no longer read (hive.conf is); git rm it once hive.conf has its values."
fi
chmod +x "$TARGET"/tools/agents/*.sh "$TARGET"/tools/agents/tests/*.sh "$TARGET"/tools/agents/windows/*.sh 2>/dev/null || true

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
     gh issue create -R <owner/name> -t "Owner decisions" -b "Decisions that need a human; the daily digest reads this."
   Put the issue number into hive.conf. (Also create the Atlas triage labels if you do not have them:
   needs-triage needs-info ready-for-agent ready-for-human wontfix enhancement p1 p2 p3.)
3. Copy tools/agents/accounts/example-triagemaster.conf (one account), example-dev.conf (the others) and, for a spare
   subscription, example-reserve.conf to tools/agents/accounts/<github-handle>.conf. Commit them with hive.conf,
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
7. Keep the background session alive (installs nothing by itself):
     macOS: fill tools/agents/launchd/hive-keepalive.plist.template, save to ~/Library/LaunchAgents/, launchctl load it.
     Linux: fill tools/agents/systemd/hive-keepalive.service.template, save to ~/.config/systemd/user/, systemctl --user enable --now.
     Windows (Git Bash): tools/agents/windows/README.md.
     Or by hand: HIVE_ACCOUNT=<handle> bash tools/agents/hive-keepalive.sh
   A session parked on a usage limit is nudged to carry on once the limit resets (STALL_MINUTES, default 15).
   Watcher guard, on the machine whose session runs AT (Claude Code Stop hook; blocks going idle while AT is on and the
   triage watcher isn't running; not for a control-panel terminal):
     .claude/settings.local.json: "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "HIVE_ACCOUNT=<handle> bash $TARGET/tools/agents/hive-watch-guard.sh"}]}]}
   Restart after usage limits (needed if AT ever runs outside the keepalive, e.g. in your own terminal):
     macOS: fill tools/agents/launchd/hive-resume.plist.template the same way, save, launchctl load it (every 10 min, zero tokens).
   Reserve account: HIVE_ACCOUNT=<handle> bash tools/agents/hive-reserve.sh --install on its machine.
8. Windows teammates: add to .gitattributes so Git Bash never sees CRLF scripts:
     tools/agents/** text eol=lf
     hive.conf text eol=lf
9. Check: HIVE_ACCOUNT=<handle> bash tools/agents/hive-at-mode.sh   (prints AT·on pace or AT·ahead)
          bash tools/agents/hive.sh status                           (the whole hive)
          bash tools/agents/tests/all.sh                             (offline tests)
MSG
