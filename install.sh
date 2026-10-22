#!/bin/bash
# Usage: install.sh <target-repo-path>
# Installs autonomous triage (AT mode) into a git repo. Idempotent; safe to re-run to pick up script updates.
#   - tools/agents/        scripts, prompt and service templates are refreshed from this template (they are vendored);
#                          accounts/*.conf you created are never touched; missing example/shared confs are added
#   - docs/agents/*.md     copied only when missing (your team owns them after install); a differing copy is kept
#   - autotriage.conf      written from the template only when missing; never overwritten
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); T=$HERE/template
[ $# -eq 1 ] || { sed -n '2,2p' "$0"; exit 2; }
[ -d "$1" ] || { echo "install: $1 is not a directory" >&2; exit 1; }
TARGET=$(cd "$1" && pwd)
git -C "$TARGET" rev-parse --git-dir >/dev/null 2>&1 || { echo "install: $TARGET is not a git repo" >&2; exit 1; }
echo "Installing into $TARGET"

mkdir -p "$TARGET/tools/agents/accounts" "$TARGET/docs/agents"
# scripts, prompt, service templates, README: refreshed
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
# docs: only when missing
for f in "$T"/docs/agents/*.md; do
  b=$(basename "$f"); d=$TARGET/docs/agents/$b
  if [ ! -e "$d" ]; then cp "$f" "$d"; echo "  added docs/agents/$b"
  elif ! cmp -s "$f" "$d"; then echo "  kept docs/agents/$b (differs from the template; yours wins)"; fi
done
# autotriage.conf: only when missing
if [ ! -e "$TARGET/autotriage.conf" ]; then
  slug=$(git -C "$TARGET" remote get-url origin 2>/dev/null | sed -E 's#^.*[:/]([^/:]+/[^/]+)$#\1#; s#\.git$##' || true)
  sed "s#{{REPO}}#${slug:-owner/name}#" "$T/autotriage.conf.template" > "$TARGET/autotriage.conf"
  echo "  wrote autotriage.conf (REPO=${slug:-owner/name})"
else echo "  kept autotriage.conf"; fi
chmod +x "$TARGET"/tools/agents/*.sh

cat <<MSG

Done. Remaining manual steps:

1. Edit $TARGET/autotriage.conf: set BEACON_ISSUE and DECISIONS_ISSUE, and any of HOT_FILES, TEST_CMD, BOOT_CHECK_CMD,
   INSTALL_CMD, MERGE_METHOD. Empty optional values are skipped.
2. Create the labels and the two issues on GitHub (once per repo):
     gh label create conflict-risk  -R <owner/name> -c D93F0B -d "Edits a hot shared file; triagemaster only"
     gh label create review-blocked -R <owner/name> -c B60205 -d "Reviewer found a confirmed bug; do not merge"
     gh issue create -R <owner/name> -t "Usage beacons"      -b "One comment per account, kept current by statusline.sh."
     gh issue create -R <owner/name> -t "Owner decisions"    -b "Decisions that need a human; the daily digest reads this."
   Put the two issue numbers into autotriage.conf. (Also create the Atlas triage labels if you do not have them:
   needs-triage needs-info ready-for-agent ready-for-human wontfix p1 p2 p3.)
3. Copy tools/agents/accounts/example-triagemaster.conf (one account) and example-dev.conf (the others) to
   tools/agents/accounts/<github-handle>.conf. Commit them with autotriage.conf and docs/agents/*.md.
4. Status line: add to $TARGET/.claude/settings.local.json (project-scoped, so other projects keep their own; needs jq):
     "statusLine": { "type": "command", "command": "AT_ACCOUNT=<handle> bash $TARGET/tools/agents/statusline.sh" }
   Not ~/.claude/settings.json: a global status line shows (and beacons) this repo's AT state in every project.
5. Add to the repo's CLAUDE.md:
     ### Autonomous triage
     AT mode rules, scripts and per-account settings: read docs/agents/autotriage.md (team debrief: autotriage-debrief.md).
6. Keep the background session alive (installs nothing by itself):
     macOS: fill tools/agents/launchd/at-keepalive.plist.template, save to ~/Library/LaunchAgents/, launchctl load it.
     Linux: fill tools/agents/systemd/at-keepalive.service.template, save to ~/.config/systemd/user/, systemctl --user enable --now.
     Or by hand: AT_ACCOUNT=<handle> bash tools/agents/at-keepalive.sh
7. Check: AT_ACCOUNT=<handle> bash tools/agents/at-mode.sh   (prints AT·day or AT·night)
MSG
