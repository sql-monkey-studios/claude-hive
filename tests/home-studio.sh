#!/bin/bash
# The machine's hive moves from a game checkout to the studio checkout (claude-hive #290): hive-home-studio.sh waits (exit 3, nothing
# touched) while the studio has no hive install; then it carries the channel and bot config into the studio state without
# overwriting, generates and starts the studio watchdog, and retires the game's launchers and screens and this account's
# automergers and channel listeners, leaving other accounts' alone. Re-running changes nothing. hive-install-watchdog.sh run in
# the game hands over to it. Stubs screen and gh; HOME is a scratch dir. Usage: bash tests/home-studio.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-home.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HIVE_ORPHAN_PPIDS=none HIVE_WATCHDOG_OS=Linux HIVE_INSTALL_OS=Linux HOME="$X/home" HIVE_ACCOUNT=zoe HIVE_CHECKOUT_DIR="$X/work" HIVE_SCREEN_STOP_SECS=1
unset HIVE_STATE_DIR HIVE_HOME_GAME
mkdir -p "$HOME" "$X/bin" "$HIVE_CHECKOUT_DIR"
touch "$X/screens" "$X/screen.log"
cat > "$X/bin/screen" <<STUB
#!/bin/bash
case \$1 in
  -ls) while read -r n; do printf '\t1234.%s\t(Detached)\n' "\$n"; done < "$X/screens"; exit 0;;
  -dmS) echo "\$*" >> "$X/screen.log"; echo "\$2" >> "$X/screens"; exit 0;;
  -S) n=\$2; case \$n in [0-9]*.*) n=\${n#*.};; esac
      echo "quit \$n" >> "$X/screen.log"; grep -vx "\$n" "$X/screens" > "$X/screens.n"; mv "$X/screens.n" "$X/screens"; exit 0;;
esac
STUB
printf '#!/bin/bash\nexit 1\n' > "$X/bin/gh"
chmod +x "$X/bin/"*
export PATH="$X/bin:$PATH"
repo() {  # repo <dir> <owner/name>: a git repo with a hive.conf naming the studio
  git init -q -b main "$1"; git -C "$1" remote add origin "https://github.com/$2.git"
  mkdir -p "$1/tools/agents/accounts"; printf 'REPO=%s\nSTUDIO_REPO=acme/studio\n' "$2" > "$1/hive.conf"
  printf 'ROLE=dev\nSUCCESSION_RANK=1\n' > "$1/tools/agents/accounts/zoe.conf"
}
commit() { git -C "$1" add -A >/dev/null; git -C "$1" -c user.name=t -c user.email=t@example.invalid commit -qm x; }
G=$X/work/game; repo "$G" acme/game
HIVE_HOME_GAME=1 HIVE_INSTALL_FORCE_WATCHDOG=1 bash "$HERE/install.sh" "$G" >/dev/null 2>&1; commit "$G"
D=$HOME/.claude/hive; GS=$D/acme__game/zoe; SS=$D/acme__studio/zoe
[ -f "$D/hive-watchdog-game-zoe.sh" ] && ok "the game's watchdog is generated (as machines have it today)" || bad "fixture: no game watchdog"
mkdir -p "$GS"; printf 'HIVE_MSG_TOPIC=sekrit\n' > "$GS/msg.conf"; echo bot > "$GS/discord.conf"; echo zoe > "$GS/triagemaster"
printf -- '--allowedTools
Bash(git:*)
--add-dir
%s
' "$GS" > "$GS/keepalive-args.txt"
printf '%s\n' 'C:\Users\zoe\.claude\hive\acme__game\zoe' >> "$GS/keepalive-args.txt"   # the Windows form of the same dir
printf '%s\n' hive-watchdog-game-zoe hive-at-game-zoe hive-beacon-game-zoe hive-msg-game-zoe hive-voice-game-zoe \
  hive-automerge-pickfight-zoe hive-chan-hivetool-zoe hive-automerge-game-yan hive-watchdog-game-yan > "$X/screens"
home() { bash "$G/tools/agents/hive-home-studio.sh" zoe >/dev/null 2>&1; }

# the studio is checked out but has no hive install yet: nothing changes
St=$X/work/studio; git init -q -b main "$St"; echo "# studio" > "$St/README.md"; commit "$St"
home; rc=$?
[ "$rc" = 3 ] && ok "studio without a hive install: exit 3" || bad "studio not ready: rc $rc"
grep -qx hive-watchdog-game-zoe "$X/screens" && [ -f "$D/hive-watchdog-game-zoe.sh" ] && ok "...and the game's watchdog and launchers are untouched" || bad "game touched while the studio was not ready"

# the studio gets its hive install: the move
repo "$St" acme/studio; HIVE_INSTALL_NO_WATCHDOG=1 bash "$HERE/install.sh" "$St" >/dev/null 2>&1; commit "$St"
mkdir -p "$SS"; echo own > "$SS/discord.conf"
home; rc=$?
[ "$rc" = 0 ] && ok "studio with a hive install: moved (exit 0)" || bad "move failed: rc $rc"
grep -q sekrit "$SS/msg.conf" 2>/dev/null && ok "the channel topic is carried into the studio state" || bad "msg.conf not carried"
[ "$(cat "$SS/discord.conf")" = own ] && ok "a studio file that exists is never overwritten" || bad "studio discord.conf overwritten"
[ "$(cat "$SS/triagemaster" 2>/dev/null)" = zoe ] && ok "the last triagemaster is carried" || bad "triagemaster not carried"
grep -Fqx 'Bash(git:*)' "$SS/keepalive-args.txt" 2>/dev/null && ok "the unattended session's allowlist (keepalive-args.txt) is carried" || bad "keepalive-args.txt not carried"
grep -qx "$SS" "$SS/keepalive-args.txt" 2>/dev/null && ! grep -q "$GS" "$SS/keepalive-args.txt" 2>/dev/null && ok "its --add-dir now names the studio state" || bad "--add-dir still names the game state"
grep -Fqx 'C:\Users\zoe\.claude\hive\acme__studio\zoe' "$SS/keepalive-args.txt" 2>/dev/null && ! grep -Fq 'acme__game' "$SS/keepalive-args.txt" && ok "...in the Windows backslash form too" || bad "backslash --add-dir not rewritten: $(grep -F 'C:' "$SS/keepalive-args.txt")"
[ -f "$D/hive-watchdog-studio-zoe.sh" ] && grep -q "cd .*work/studio" "$D/hive-watchdog-studio-zoe.sh" && ok "the studio watchdog wrapper runs the studio checkout" || bad "no studio wrapper"
grep -qx hive-watchdog-studio-zoe "$X/screens" && ok "the studio watchdog is started" || bad "studio watchdog not started: $(tr '\n' ' ' < "$X/screens")"
gone=1; for s in hive-watchdog-game-zoe hive-at-game-zoe hive-beacon-game-zoe hive-msg-game-zoe hive-voice-game-zoe hive-automerge-pickfight-zoe hive-chan-hivetool-zoe; do
  grep -qx "$s" "$X/screens" && { gone=0; bad "$s still running"; }; done
[ "$gone" = 1 ] && ok "the game's screens and this account's automergers and listeners are stopped" || true
grep -qx hive-automerge-game-yan "$X/screens" && grep -qx hive-watchdog-game-yan "$X/screens" && ok "another account's screens are left alone" || bad "another account's screens stopped"
[ ! -f "$D/hive-watchdog-game-zoe.sh" ] && [ ! -f "$D/hive-start-game-zoe.command" ] && ok "the game's launchers are removed" || bad "game launchers left"
grep -q 'moved zoe' "$D/watchdog.log" && ok "the move is logged" || bad "not logged"

# again: nothing new
n=$(wc -l < "$X/screen.log"); home; rc=$?
[ "$rc" = 0 ] && [ "$(wc -l < "$X/screen.log")" = "$n" ] && ok "re-running starts and stops nothing" || bad "re-run changed something (rc $rc)"

# the old instruction, hive-install-watchdog.sh in the game, hands over instead of bringing the game's watchdog back
bash "$G/tools/agents/hive-install-watchdog.sh" zoe >/dev/null 2>&1
[ ! -f "$D/hive-watchdog-game-zoe.sh" ] && ok "installing the watchdog in a game leads to the studio, not back to the game" || bad "game watchdog regenerated"
HIVE_HOME_GAME=1 bash "$G/tools/agents/hive-install-watchdog.sh" zoe >/dev/null 2>&1
[ -f "$D/hive-watchdog-game-zoe.sh" ] && ok "HIVE_HOME_GAME=1 keeps a machine on its game" || bad "HIVE_HOME_GAME=1 ignored"
[ "$fail" = 0 ] && echo "all home-studio tests passed"; exit "$fail"
