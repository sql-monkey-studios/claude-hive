#!/bin/bash
# install.sh generates the per-machine watchdog, and the watchdog runs the studio stack (claude-hive #121): a 3-repo
# stack gets the always-on session, msg, voice and one automerger per repo (own-hive repos run hive-automerge.sh, the
# others the gh-only hive-automerge-stack.sh); a repo added to projects.conf gets its automerger on the next tick and
# nothing else is restarted; a non-triagemaster runs no automerger; no handle or repo is hard-coded; no claude call.
# Stubs screen, gh, claude and caffeinate; HOME is a scratch dir. Usage: bash tests/watchdog-stack.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-watchdog.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HIVE_ORPHAN_PPIDS=none HIVE_HOME_GAME=1 HIVE_INSTALL_FORCE_WATCHDOG=1 HIVE_WATCHDOG_OS=Linux HOME="$X/home" HIVE_ACCOUNT=zoe HIVE_STATE_DIR="$X/state" HIVE_CHECKOUT_DIR="$X/checkouts"
mkdir -p "$HOME" "$X/bin" "$X/state" "$HOME/.claude/hive/studio" "$HIVE_CHECKOUT_DIR"
touch "$X/screens" "$X/screen.log" "$X/claude.calls"
cat > "$X/bin/screen" <<STUB
#!/bin/bash
case \$1 in
  -ls) while read -r n; do printf '\t1234.%s\t(Detached)\n' "\$n"; done < "$X/screens"; exit 0;;
  -dmS) echo "\$*" >> "$X/screen.log"; echo "\$2" >> "$X/screens"; exit 0;;
  -S) n=\$2; case \$n in [0-9]*.*) n=\${n#*.};; esac   # "<pid>.<name>" as the real screen takes it
      echo "quit \$n" >> "$X/screen.log"; grep -vx "\$n" "$X/screens" > "$X/screens.n"; mv "$X/screens.n" "$X/screens"; exit 0;;
esac
STUB
printf '#!/bin/bash\necho "$*" >> "%s/claude.calls"\n' "$X" > "$X/bin/claude"
printf '#!/bin/bash\nexit 1\n' > "$X/bin/gh"; printf '#!/bin/bash\nexit 0\n' > "$X/bin/caffeinate"
chmod +x "$X/bin/"*
export PATH="$X/bin:$PATH"
# the game: a git repo with its own hive.conf and an account conf, then installed
G=$X/work/game; git init -q -b main "$G"; git -C "$G" remote add origin https://github.com/acme/game.git
mkdir -p "$G/tools/agents/accounts"; printf 'REPO=acme/game\nSTUDIO_REPO=acme/studio\n' > "$G/hive.conf"
printf 'ROLE=triagemaster\nSUCCESSION_RANK=1\n' > "$G/tools/agents/accounts/zoe.conf"; printf 'ROLE=dev\nSUCCESSION_RANK=2\n' > "$G/tools/agents/accounts/yan.conf"
out=$(bash "$HERE/install.sh" "$G" 2>&1) || { echo "$out"; bad "install.sh failed"; }
W=$HOME/.claude/hive/hive-watchdog-game-zoe.sh; S=$HOME/.claude/hive/hive-start-game-zoe.command
[ -x "$W" ] && [ -x "$S" ] && ok "install generates the watchdog wrapper and the login starter for the account" || bad "no generated watchdog ($W)"
echo "$out" | grep -q 'hive-start-game-zoe.command' && ok "install prints how to start it" || bad "start command not printed"
# the stack: this repo (REPO), the hive's repo and the studio's, as the studio's projects.conf lists them
printf '# the stack\nacme/hivetool\nacme/studio\nacme/game\n' > "$HOME/.claude/hive/studio/projects.conf"; touch "$HOME/.claude/hive/studio/.synced-at"
echo zoe > "$X/state/triagemaster"
tick() { bash "$W" --once; }
tick
has() { grep -qx "$1" "$X/screens"; }
for s in hive-at-game-zoe hive-beacon-game-zoe hive-msg-game-zoe hive-voice-game-zoe hive-automerge-game-zoe hive-automerge-hivetool-zoe hive-automerge-studio-zoe; do
  has "$s" && ok "started $s" || bad "$s not started: $(tr '\n' ' ' < "$X/screens")"
done
grep -q 'hive-automerge-hivetool-zoe .*hive-automerge-stack.sh acme/hivetool' "$X/screen.log" && ok "repo without a hive runs the gh-only merger" || bad "no gh-only merger for acme/hivetool"
grep -q 'hive-automerge-game-zoe .*hive-supervise.sh automerge' "$X/screen.log" && ok "repo with its own hive runs its hive-automerge.sh supervisor" || bad "own-hive automerger wrong"
lines() { echo $(( $(wc -l < "$X/screen.log") )); }; n1=$(lines)
tick; [ "$(lines)" = "$n1" ] && ok "a second tick with everything up starts nothing" || bad "second tick restarted something"
# a repo added to the stack: its automerger on the next tick, nothing else restarted
echo acme/newgame >> "$HOME/.claude/hive/studio/projects.conf"
tick
has hive-automerge-newgame-zoe && [ "$(lines)" = $((n1 + 1)) ] && ok "added repo gets its automerger on the next tick, nothing else restarts" || bad "added repo not picked up cleanly"
# the role moves: automergers stop, the rest stays
echo yan > "$X/state/triagemaster"
tick
if has hive-automerge-studio-zoe || has hive-automerge-game-zoe; then bad "automergers kept after the role moved"; else ok "automergers stop when the role moves"; fi
has hive-msg-game-zoe && has hive-at-game-zoe && ok "msg and the session stay on a non-triagemaster" || bad "non-triagemaster lost msg or the session"
echo zoe > "$X/state/triagemaster"; tick
has hive-automerge-newgame-zoe && has hive-automerge-hivetool-zoe && ok "automergers return when the role does" || bad "automergers not restarted on taking the role"
# the hive channel (#126): a stacked repo with no hive of its own gets a listener, once it has a topic, only while this account is
# the triagemaster; its wake lines go to this install's msg-wake.txt; the topic never reaches the logs or the screen command line
CD=$HOME/.claude/hive/acme__hivetool/zoe; mkdir -p "$CD"
has hive-chan-hivetool-zoe && bad "channel listener started without a topic" || ok "no channel listener while the repo has no topic"
echo 'HIVE_MSG_TOPIC=hive-secret0topic0value' > "$CD/msg.conf"; tick
has hive-chan-hivetool-zoe && ok "channel listener started for a stacked repo with a topic" || bad "channel listener not started"
grep -q 'hive-chan-hivetool-zoe env HIVE_STATE_DIR=.*acme__hivetool/zoe HIVE_MSG_LISTEN_ONLY=1 HIVE_MSG_WAKE=.*/msg-wake.txt' "$X/screen.log" \
  && ok "listener runs on that repo's state dir, listen-only, waking this install's TM watcher" || bad "channel listener command wrong: $(grep hive-chan "$X/screen.log")"
has hive-chan-game-zoe && bad "listener started for a repo with its own hive" || ok "a repo with its own hive gets no extra listener"
if grep -rq 'hive-secret0topic0value' "$X/screen.log" "$HOME/.claude/hive/watchdog.log"; then bad "the topic leaked into a log"; else ok "the topic is in no log or command line"; fi
n2=$(lines); tick; [ "$(lines)" = "$n2" ] && ok "a second tick restarts nothing" || bad "channel listener restarted"
echo yan > "$X/state/triagemaster"; tick
has hive-chan-hivetool-zoe && bad "channel listener kept after the role moved" || ok "channel listener stops when the role moves"
echo zoe > "$X/state/triagemaster"; tick
has hive-chan-hivetool-zoe && ok "channel listener returns with the role" || bad "channel listener not restarted"
# a repo removed from projects.conf: its automerger stops, the others stay; the legacy stopgap screen is quit
echo hive-automerge-extra-zoe >> "$X/screens"
grep -v '^acme/newgame$' "$HOME/.claude/hive/studio/projects.conf" > "$X/pc" && cp "$X/pc" "$HOME/.claude/hive/studio/projects.conf"
tick
if has hive-automerge-newgame-zoe; then bad "automerger of a removed repo kept"; else ok "automerger of a repo removed from the stack stops"; fi
has hive-automerge-hivetool-zoe && has hive-automerge-studio-zoe && ok "the other automergers stay" || bad "removal stopped the wrong automergers"
has hive-automerge-extra-zoe && bad "legacy hive-automerge-extra screen kept" || ok "legacy hive-automerge-extra screen is quit"
grep -v '^acme/hivetool$' "$HOME/.claude/hive/studio/projects.conf" > "$X/pc" && cp "$X/pc" "$HOME/.claude/hive/studio/projects.conf"; tick
has hive-chan-hivetool-zoe && bad "channel listener of a removed repo kept" || ok "channel listener of a repo removed from the stack stops"
# Windows: Git Bash generation registers the scheduled tasks; the PowerShell files carry no game or handle
printf '#!/bin/bash\necho "$*" >> "%s/ps.log"\n' "$X" > "$X/bin/powershell.exe"; chmod +x "$X/bin/powershell.exe"
( cd "$G" && HIVE_WATCHDOG_OS=MINGW64_NT bash "$G/tools/agents/hive-install-watchdog.sh" zoe >/dev/null )
grep -q 'hive-install-task.ps1.* -Account zoe' "$X/ps.log" 2>/dev/null && ok "Windows: generation runs hive-install-task.ps1 for the account" || bad "Windows generation did not register tasks"
grep -q 'hive-watchdog.ps1' "$G/tools/agents/windows/hive-install-task.ps1" && grep -q 'hive-stack.sh' "$G/tools/agents/windows/hive-watchdog.ps1" \
  && grep -qi 'SYSTEM' "$G/tools/agents/windows/hive-install-task.ps1" && ok "Windows: task runs the stack watchdog, with keep-awake" || bad "Windows watchdog files incomplete"
if grep -il 'derelict\|tkneeland' "$G"/tools/agents/windows/hive-watchdog.ps1 "$G"/tools/agents/windows/hive-install-task.ps1 >/dev/null; then bad "hard-coded game or handle in the Windows files"; else ok "no hard-coded game or handle in the Windows files"; fi
if command -v pwsh >/dev/null 2>&1; then
  # pwsh -Command does not bind trailing args to $args (they are appended to the command text), so pass the path via env
  PS1_FILE="$G/tools/agents/windows/hive-watchdog.ps1" pwsh -NoProfile -Command '$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:PS1_FILE,[ref]$null,[ref]$e); if($e){$e|Out-String|Write-Host; exit 1}' \
    && ok "hive-watchdog.ps1 parses" || bad "hive-watchdog.ps1 has parse errors"
else echo "  skip hive-watchdog.ps1 parse check (no pwsh)"; fi
# zero tokens, nothing hard-coded
[ ! -s "$X/claude.calls" ] && ok "the watchdog never calls claude" || bad "claude was called"
if grep -il 'derelict\|tkneeland' "$G"/tools/agents/hive-watchdog.sh "$G"/tools/agents/hive-automerge-stack.sh "$G"/tools/agents/hive-at-headless.sh \
     "$G"/tools/agents/hive-install-watchdog.sh "$W" "$S" >/dev/null; then bad "a hard-coded game or handle in the watchdog files"; else ok "no hard-coded derelict or handle in the watchdog files"; fi
# gh-only merger: merges a green review-passed PR, leaves a conflict-risk one to the triagemaster
cat > "$X/bin/gh" <<'STUB'
#!/bin/bash
# the full gate reads (tests/automerge-gates.sh covers every refusal): PR 7 clean, PR 8 conflict-risk, both reviewed, green, ordinary files
case "$1 $2" in
  "pr list") echo 7; echo 8;;
  "pr merge") echo "merge $3" >> "$GHLOG";;
  "pr view") case "$*" in *author*) echo alice;; *) echo '{"state":"OPEN","isDraft":false,"headRefOid":"abc","mergeable":"MERGEABLE","labels":[{"name":"review-passed"}],"statusCheckRollup":[{"conclusion":"SUCCESS"}]}';; esac;;
  "api graphql") case "$*" in *n=8*) echo "true main";; *) echo "false main";; esac;;
  "api repos/acme/hivetool/commits/abc") echo 2026-01-01T00:00:00Z;;
  "api repos/acme/hivetool/issues/7/events"|"api repos/acme/hivetool/issues/8/events") case "$*" in *created_at*) echo 2026-01-02T00:00:00Z;; *) echo bob;; esac;;
  "api repos/acme/hivetool/pulls/7/files"|"api repos/acme/hivetool/pulls/8/files") echo src/a.c;;
esac
STUB
export GHLOG=$X/gh.log; : > "$GHLOG"
echo yan > "$X/state/triagemaster"
( cd "$G" && HIVE_AUTOMERGE_ONCE=1 HIVE_AUTOMERGE_LOG="$X/am.log" bash "$G/tools/agents/hive-automerge-stack.sh" acme/hivetool )
[ "$(cat "$GHLOG")" = "merge 7" ] && ok "non-TM merger skips conflict-risk PRs" || bad "non-TM merged: $(cat "$GHLOG")"
: > "$GHLOG"; echo zoe > "$X/state/triagemaster"
( cd "$G" && HIVE_AUTOMERGE_ONCE=1 HIVE_AUTOMERGE_LOG="$X/am.log" bash "$G/tools/agents/hive-automerge-stack.sh" acme/hivetool )
[ "$(cat "$GHLOG")" = "merge 7
merge 8" ] && ok "triagemaster merger takes conflict-risk PRs too" || bad "TM merger: $(cat "$GHLOG")"
[ $fail = 0 ] && echo "all watchdog tests passed" || { echo "watchdog tests failed"; exit 1; }
