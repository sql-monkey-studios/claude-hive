#!/bin/bash
# The watchdog keeps its machine on current hive code (2026-12-01: a machine ran 12-day-old, hand-edited hive code and nothing
# noticed). `hive-watchdog.sh --update-once` pulls an idle checkout fast-forward; when tools/agents/MANIFEST names a new claude-hive
# version it quits this account's beacon, msg, voice, automerge and channel screens (the next tick restarts them on the new code)
# and leaves the headless session (it restarts itself) and other accounts' screens alone. A checkout with a hand-edited hive file is
# never pulled, and the beacon reports it as hive=<sha>-modified. Stubs screen, gh, claude; HOME is a scratch dir; the "GitHub"
# remote is a local bare repo. Usage: bash tests/watchdog-update.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-wd-update.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HIVE_ORPHAN_PPIDS=none HIVE_HOME_GAME=1 HIVE_INSTALL_NO_WATCHDOG=1 HIVE_WATCHDOG_OS=Linux HOME="$X/home" HIVE_ACCOUNT=zoe HIVE_STATE_DIR="$X/state" HIVE_CHECKOUT_DIR="$X/checkouts"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
mkdir -p "$HOME" "$X/bin" "$X/state" "$HIVE_CHECKOUT_DIR"
touch "$X/screens" "$X/screen.log"
cat > "$X/bin/screen" <<STUB
#!/bin/bash
case \$1 in
  -ls) while read -r n; do printf '\t1234.%s\t(Detached)\n' "\$n"; done < "$X/screens"; exit 0;;
  -dmS) echo "\$*" >> "$X/screen.log"; echo "\$2" >> "$X/screens"; exit 0;;
  -S) n=\$2; case \$n in [0-9]*.*) n=\${n#*.};; esac   # "<pid>.<name>" as the real screen takes it
      echo "quit \$n" >> "$X/screen.log"; grep -vx "\$n" "$X/screens" > "$X/screens.n"; mv "$X/screens.n" "$X/screens"; exit 0;;
esac
STUB
printf '#!/bin/bash\nexit 1\n' > "$X/bin/gh"; printf '#!/bin/bash\nexit 0\n' > "$X/bin/claude"
chmod +x "$X/bin/"*
export PATH="$X/bin:$PATH"

# "GitHub": a bare repo; the game is installed, committed and pushed there, then cloned as this machine's checkout
git init -q --bare -b main "$X/origin.git"
U=$X/upstream; git init -q -b main "$U"; git -C "$U" remote add origin "$X/origin.git"
mkdir -p "$U/tools/agents/accounts"; printf 'REPO="acme/game"                 # GitHub slug\n' > "$U/hive.conf"
printf 'ROLE=triagemaster\nSUCCESSION_RANK=1\n' > "$U/tools/agents/accounts/zoe.conf"
bash "$HERE/install.sh" "$U" >/dev/null 2>&1 || bad "install.sh failed"
git -C "$U" add -A && git -C "$U" commit -qm install && git -C "$U" push -q origin main
G=$X/game; git clone -q "$X/origin.git" "$G"
WD=$G/tools/agents/hive-watchdog.sh
v1=$(sed -n 's/^# claude-hive //p' "$G/tools/agents/MANIFEST" | head -n 1)
[ -n "$v1" ] && ok "the installed MANIFEST names a claude-hive version ($v1)" || bad "no version in MANIFEST"

newversion() {  # push a re-install that names version $1
  sed -i.x "s/^# claude-hive .*/# claude-hive $1/" "$U/tools/agents/MANIFEST" && rm -f "$U/tools/agents/MANIFEST.x"
  git -C "$U" commit -qam "install $1" && git -C "$U" push -q origin main
}
printf '%s\n' hive-at-game-zoe hive-beacon-game-zoe hive-msg-game-zoe hive-voice-game-zoe hive-automerge-game-zoe hive-chan-studio-zoe hive-beacon-game-yan hive-beacon-game-ann-zoe hive-caffeinate-zoe > "$X/screens"
printf 'game\n' > "$X/state/watchdog-automergers"; printf 'studio\n' > "$X/state/watchdog-channels"

# 1. nothing new: no restart
( cd "$G" && bash "$WD" --update-once ) && bad "--update-once reported a change with nothing new" || ok "no new version: nothing restarted"
grep -q '^quit' "$X/screen.log" && bad "screens quit with nothing new" || true

# 2. a new version on main: pulled, this account's daemons quit (exact names: a handle that is another's suffix is not touched), the
# session and other accounts kept
newversion 1111111
( cd "$G" && bash "$WD" --update-once ) && ok "--update-once pulls the new version" || bad "--update-once did not see the new version"
[ "$(sed -n 's/^# claude-hive //p' "$G/tools/agents/MANIFEST" | head -n 1)" = 1111111 ] && ok "checkout fast-forwarded" || bad "checkout not updated"
for s in hive-beacon-game-zoe hive-msg-game-zoe hive-voice-game-zoe hive-automerge-game-zoe hive-chan-studio-zoe; do
  grep -qx "quit $s" "$X/screen.log" && ok "restarted $s" || bad "$s not restarted"
done
for s in hive-at-game-zoe hive-beacon-game-yan hive-beacon-game-ann-zoe hive-caffeinate-zoe; do
  grep -qx "quit $s" "$X/screen.log" && bad "$s should be left alone" || ok "left $s alone"
done
grep -q "hive code $v1 -> 1111111" "$HOME/.claude/hive/watchdog.log" && ok "the restart is logged with both versions" || bad "no restart line in watchdog.log"

# 2b. someone else pulled first (the headless session pulls every minute): the watchdog compares with the code it started on
: > "$X/screen.log"; printf '%s\n' hive-beacon-game-zoe hive-msg-game-zoe > "$X/screens"
newversion 1212121; git -C "$G" pull -q --ff-only
( cd "$G" && HIVE_WATCHDOG_V0=1111111 bash "$WD" --update-once ) && ok "a version someone else pulled still restarts the daemons" || bad "missed a version pulled by someone else"
grep -qx "quit hive-beacon-game-zoe" "$X/screen.log" && ok "beacon restarted after someone else's pull" || bad "beacon not restarted after someone else's pull"
# 2c. an untracked file (editor swap, sed backup) is not a hand edit
touch "$G/tools/agents/hive-env.sh.x"
hv=$( cd "$G" && . tools/agents/hive-env.sh >/dev/null 2>&1 && hive_code_version && echo "$hv_v" )
[ "$hv" = 1212121 ] && ok "an untracked file is not reported as modified" || bad "untracked file gave '$hv'"
rm -f "$G/tools/agents/hive-env.sh.x"

# 3. a hand-edited hive file: never pulled, and reported as modified
echo '# hand edit' >> "$G/tools/agents/hive-env.sh"
newversion 2222222
( cd "$G" && HIVE_WATCHDOG_V0=1212121 bash "$WD" --update-once ) && bad "a hand-edited checkout was updated" || ok "a hand-edited checkout is not pulled"
[ "$(sed -n 's/^# claude-hive //p' "$G/tools/agents/MANIFEST" | head -n 1)" = 1212121 ] && ok "it stays on its version" || bad "the edited checkout moved"
hv=$( cd "$G" && . tools/agents/hive-env.sh >/dev/null 2>&1 && hive_code_version && echo "$hv_v" )
[ "$hv" = 1212121-modified ] && ok "the beacon's version says modified ($hv)" || bad "hive_code_version gave '$hv', want 1212121-modified"
git -C "$G" checkout -q -- tools/agents/hive-env.sh
hv=$( cd "$G" && . tools/agents/hive-env.sh >/dev/null 2>&1 && hive_code_version && echo "$hv_v" )
[ "$hv" = 1212121 ] && ok "a clean checkout reports its plain version" || bad "hive_code_version gave '$hv', want 1212121"

[ "$fail" = 0 ] && echo "all watchdog update tests passed" || echo "watchdog update tests FAILED"
exit "$fail"
