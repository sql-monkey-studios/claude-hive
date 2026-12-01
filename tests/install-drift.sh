#!/bin/bash
# install.sh keeps a game identical to the template: hive rule docs are refreshed, retired files are removed, and
# tools/agents/MANIFEST lets hive-drift.sh catch any hand edit. Usage: bash tests/install-drift.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-drift.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home" HIVE_INSTALL_NO_WATCHDOG=1; mkdir -p "$HOME"
G=$X/game; git init -q -b main "$G"; git -C "$G" remote add origin https://github.com/acme/game.git
mkdir -p "$G/tools/agents/accounts" "$G/docs/agents"
echo "old rules" > "$G/docs/agents/hive.md"; echo "our team" > "$G/docs/agents/team-memory.md"
echo "retired" > "$G/tools/agents/pf-old.sh"; echo "HANDLE=sam" > "$G/tools/agents/accounts/sam.conf"
bash "$HERE/install.sh" "$G" > "$X/out" 2>&1 || { cat "$X/out"; bad "install.sh failed"; }
D=$G/tools/agents/hive-drift.sh
cmp -s "$HERE/template/docs/agents/hive.md" "$G/docs/agents/hive.md" && ok "hive.md tracks the template" || bad "hive.md not refreshed"
[ "$(cat "$G/docs/agents/team-memory.md")" = "our team" ] && ok "team-memory.md stays the team's" || bad "team-memory.md overwritten"
[ ! -e "$G/tools/agents/pf-old.sh" ] && ok "retired script removed" || bad "pf-old.sh kept"
[ -f "$G/tools/agents/accounts/sam.conf" ] && ok "account conf kept" || bad "account conf removed"
grep -q '^# claude-hive ' "$G/tools/agents/MANIFEST" && ok "MANIFEST names the claude-hive version" || bad "no version in MANIFEST"
bash "$D" "$G" >/dev/null; [ $? = 0 ] && ok "fresh install matches" || bad "fresh install reports drift"
echo "MAX_WORKERS=2" >> "$G/tools/agents/accounts/sam.conf"
bash "$D" "$G" >/dev/null; [ $? = 0 ] && ok "account conf edits are not drift" || bad "account conf edit flagged"
printf '\r\n' >> "$G/tools/agents/hive-env.sh"; echo "# local hack" >> "$G/tools/agents/hive-msg.sh"; echo x > "$G/tools/agents/mine.sh"
echo "edited" >> "$G/docs/agents/hive.md"
out=$(bash "$D" "$G"); rc=$?
[ $rc = 1 ] && ok "hand edits are drift (exit 1)" || bad "drift exit $rc"
echo "$out" | grep -q 'changed  tools/agents/hive-msg.sh' && ok "names the changed script" || bad "changed script not listed: $out"
echo "$out" | grep -q 'extra    tools/agents/mine.sh' && ok "names the extra file" || bad "extra file not listed"
echo "$out" | grep -q 'changed  docs/agents/hive.md' && ok "names the edited rule doc" || bad "rule doc edit not listed"
bash "$HERE/install.sh" "$G" > "$X/out" 2>&1
bash "$D" "$G" >/dev/null; [ $? = 0 ] && ok "re-install clears the drift" || { bash "$D" "$G"; bad "drift after re-install"; }
rm "$G/tools/agents/MANIFEST"; bash "$D" "$G" >/dev/null; [ $? = 2 ] && ok "no MANIFEST is exit 2" || bad "no MANIFEST exit"
[ $fail = 0 ] && echo "install-drift: all passed" || { echo "install-drift: FAILED"; exit 1; }
