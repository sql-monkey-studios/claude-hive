#!/bin/bash
# install.sh upgrades a game still on the old pf-* hive (Pickfight, Match3) with no lost state: hive.conf gets the repo-wide
# values, the account confs' retired keys are renamed, game-specific pf-* helpers move to tools/game/, the pf scripts go,
# and hive-env.sh copies each account's old state dir into the hive layout once. Usage: bash tests/install-pf-upgrade.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-pf.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home"; mkdir -p "$HOME"; unset HIVE_STATE_DIR HIVE_ACCOUNT HIVE_CONF HIVE_ROOT_CACHE
G=$X/game; git init -q -b main "$G"; git -C "$G" remote add origin https://github.com/acme/game.git
A=$G/tools/agents; mkdir -p "$A/accounts" "$A/tests" "$G/.claude"
# the old hive, as Pickfight has it (the lines install.sh reads, verbatim)
cat > "$A/pf-env.sh" <<'EOF'
# Source me (bash).
pf_notify() { command -v osascript >/dev/null 2>&1 && osascript -e "display notification \"$1\" with title \"Gamey\"" 2>/dev/null; return 0; }
if [ -n "${PF_STATE_DIR:-}" ]; then PF_STATE=$PF_STATE_DIR
elif [ "$PF_ACCOUNT" = tkneeland ]; then PF_STATE=$HOME/.claude; else PF_STATE=$HOME/.claude/pf/$PF_ACCOUNT; fi
EOF
printf 'PF_DISCORD_DEFAULT_GUILD=111      # the server\nPF_DISCORD_DEFAULT_BUGS=222\nPF_DISCORD_DEFAULT_DEV=333\n' > "$A/pf-discord-env.sh"
for f in pf-msg.sh pf-hive.sh pf-hive-join.sh pf-ship.sh statusline-usage.sh tests/conflict-risk.sh; do echo "old $f" > "$A/$f"; done
printf '#!/bin/bash\necho game helper\n' > "$A/pf-cjk-refresh.sh"
cat > "$A/accounts/_shared.conf" <<'EOF'
# Thresholds shared by every account. Sourced first; an account conf may override any of them.
HANDOFF_WEEKLY_USED=80        # at or above this weekly % used
DAY_AGENTS=4                  # day mode worker target: run exactly this many while tickets are ready, never more
NIGHT_AGENTS=2                # night mode worker target, same rule
REPO=acme/game
# GitHub logins whose tickets an unattended session (pf-reserve.sh) may work.
TRUSTED_TICKET_AUTHORS="tkneeland bob"
EOF
cat > "$A/accounts/tkneeland.conf" <<'EOF'
ROLE=triagemaster
AUTO_FILE=1                   # always via pf-dupe-check.sh
NIGHT_START=21                # night mode begins at this hour (24h, in TZ)
NIGHT_END=8                   # night mode ends at this hour
SUCCESSION_RANK=1             # see docs/agents/autotriage.md
INSTALL_SCRIPT=$HOME/.claude/game-install.sh        # optional: rebuild the local app after a merge
EOF
for h in bob carol dave; do printf 'ROLE=dev\nNIGHT_START=20\nNIGHT_END=9\nSUCCESSION_RANK=2\n' > "$A/accounts/$h.conf"; done
echo '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"f=\"$CLAUDE_PROJECT_DIR/tools/agents/pf-hive-join.sh\"; bash \"$f\""}]}]}}' > "$G/.claude/settings.json"

bash "$HERE/install.sh" "$G" > "$X/out" 2>&1 || { cat "$X/out"; bad "install.sh failed"; }
C=$G/hive.conf
grep -q '^REPO=acme/game ' "$C" && ok "REPO carried into hive.conf" || bad "REPO: $(grep '^REPO=' "$C")"
grep -q '^TRUSTED_TICKET_AUTHORS="tkneeland bob"' "$C" && ok "TRUSTED_TICKET_AUTHORS carried" || bad "TRUSTED_TICKET_AUTHORS not carried"
grep -q '^PROJECT_NAME="Gamey"' "$C" && ok "PROJECT_NAME from pf_notify's title" || bad "PROJECT_NAME: $(grep '^PROJECT_NAME=' "$C")"
grep -q '^DISCORD=1' "$C" && grep -q '^DISCORD_GUILD=111 ' "$C" && grep -q '^DISCORD_BUGS_CHANNEL=222 ' "$C" && grep -q '^DISCORD_DEV_CHANNEL=333 ' "$C" &&
  ok "Discord ids from pf-discord-env.sh" || bad "Discord keys: $(grep '^DISCORD' "$C")"
grep -qx 'LEGACY_STATE="tkneeland=.claude .claude/pf/{handle}"' "$C" && ok "LEGACY_STATE from pf-env.sh" || bad "LEGACY_STATE: $(grep LEGACY "$C")"
S=$A/accounts/_shared.conf
grep -q '^WORKER_TARGET=4 ' "$S" && ! grep -q 'DAY_AGENTS\|NIGHT_AGENTS' "$S" && ok "_shared.conf: DAY_AGENTS -> WORKER_TARGET, NIGHT_AGENTS gone" || bad "_shared.conf: $(cat "$S")"
! grep -q '^REPO=\|^TRUSTED_TICKET_AUTHORS=\|pf-reserve' "$S" && grep -q '^HANDOFF_WEEKLY_USED=80' "$S" &&
  ok "_shared.conf: repo-wide keys (and their comment) moved out, thresholds kept" || bad "_shared.conf: $(cat "$S")"
T=$A/accounts/tkneeland.conf
grep -q '^QUIET_START=21 ' "$T" && grep -q '^QUIET_END=8 ' "$T" && ! grep -q NIGHT_ "$T" && ok "NIGHT_START/END -> QUIET_START/END" || bad "tkneeland.conf: $(cat "$T")"
grep -q 'via hive-dupe-check.sh' "$T" && grep -q 'docs/agents/hive.md' "$T" && ! grep -q 'pf-' "$T" && ok "comments name the hive scripts and rules" || bad "comments: $(cat "$T")"
grep -q '^INSTALL_CMD="bash \$HOME/.claude/game-install.sh"' "$T" && ok "INSTALL_SCRIPT -> INSTALL_CMD" || bad "INSTALL: $(grep INSTALL "$T")"
grep -q '^QUIET_START=20' "$A/accounts/bob.conf" && ok "every account conf renamed" || bad "bob.conf not renamed"
[ -f "$G/tools/game/pf-cjk-refresh.sh" ] && [ "$(sed -n 2p "$G/tools/game/pf-cjk-refresh.sh")" = "echo game helper" ] && [ ! -e "$A/pf-cjk-refresh.sh" ] &&
  ok "game-specific helper moved to tools/game/" || bad "pf-cjk-refresh.sh not moved"
grep -q 'tools/game/pf-cjk-refresh.sh' "$X/out" && ok "the move is printed and noted" || bad "move not reported"
gone=1; for f in pf-env.sh pf-discord-env.sh pf-msg.sh pf-hive.sh pf-hive-join.sh pf-ship.sh statusline-usage.sh tests/conflict-risk.sh; do [ -e "$A/$f" ] && gone=0; done
[ $gone = 1 ] && [ -f "$A/hive-env.sh" ] && [ -f "$A/hive.sh" ] && [ -f "$A/statusline.sh" ] && ok "pf scripts replaced by the hive's" || bad "pf scripts left: $(ls "$A")"
grep -q 'tools/agents/hive-join.sh' "$G/.claude/settings.json" && ! grep -q pf-hive-join "$G/.claude/settings.json" && ok "SessionStart hook points at hive-join.sh" || bad "settings.json: $(cat "$G/.claude/settings.json")"
bash "$A/hive-drift.sh" "$G" >/dev/null; [ $? = 0 ] && ok "hive-drift clean after the upgrade" || { bash "$A/hive-drift.sh" "$G"; bad "drift after the upgrade"; }
bash "$HERE/install.sh" "$G" > "$X/out2" 2>&1; bash "$A/hive-drift.sh" "$G" >/dev/null; [ $? = 0 ] && [ "$(grep -c '^LEGACY_STATE=' "$C")" = 1 ] &&
  ok "re-install is a no-op" || bad "re-install: $(cat "$X/out2")"

# state import (hive-env.sh): tkneeland's old state is ~/.claude itself, flat and shared with other things
L=$HOME/.claude; mkdir -p "$L/pf-stuck" "$L/pf/bob" "$L/pf/carol" "$L/pf/dave"
echo "PF_MSG_TOPIC=pf-sekrit-topic-123" > "$L/pf-msg.conf"; echo bob > "$L/pf-triagemaster"; echo MT > "$L/pf-at-mode"
echo '{"rate_limits":{}}' > "$L/usage-snapshot.json"; echo 42 > "$L/.discord-bugs-last"; touch "$L/pf-stuck/17"
echo '{"theme":"dark"}' > "$L/settings.json"; echo x > "$L/history.jsonl"
env() { HIVE_ACCOUNT=$1 bash -c '. "$1/hive-env.sh" >/dev/null && echo "$HIVE_STATE"' _ "$A" 2>"$X/err"; }
st=$(env tkneeland); H=$HOME/.claude/hive/acme__game/tkneeland
[ "$st" = "$H" ] && ok "state dir is the hive layout" || bad "HIVE_STATE=$st"
grep -qx 'HIVE_MSG_TOPIC=pf-sekrit-topic-123' "$H/msg.conf" 2>/dev/null && ok "pf-msg.conf -> msg.conf, PF_MSG_ -> HIVE_MSG_" || bad "msg.conf: $(cat "$H/msg.conf" 2>&1)"
[ "$(ls -l "$H/msg.conf" | cut -c1-10)" = "-rw-------" ] && ok "msg.conf is 600" || bad "msg.conf mode $(ls -l "$H/msg.conf")"
[ "$(cat "$H/triagemaster")" = bob ] && [ "$(cat "$H/at-mode")" = MT ] && [ -f "$H/usage-snapshot.json" ] && [ "$(cat "$H/.discord-bugs-last")" = 42 ] && [ -f "$H/stuck/17" ] &&
  ok "triagemaster, mode, snapshot, Discord cursor and stuck dir imported" || bad "import: $(ls -A "$H")"
[ ! -e "$H/settings.json" ] && [ ! -e "$H/history.jsonl" ] && ok "only hive files copied from ~/.claude" || bad "unrelated files copied"
[ -f "$L/pf-msg.conf" ] && [ -f "$L/pf-triagemaster" ] && ok "old files kept (copied, not moved)" || bad "old files moved"
grep -q 'hive-env: imported 6 state files from ~/.claude ' "$X/err" && ok "one stderr line" || bad "stderr: $(cat "$X/err")"
grep -q sekrit "$X/err" && bad "secret printed" || ok "secret not printed"
echo MT2 > "$L/pf-at-mode"; env tkneeland >/dev/null; [ "$(cat "$H/at-mode")" = MT ] && [ ! -s "$X/err" ] && ok "imports once only" || bad "re-imported: $(cat "$X/err")"
# any other account: ~/.claude/pf/<handle>
echo "PF_DISCORD_TOKEN=tok-sekrit" > "$L/pf/bob/pf-discord.conf"; echo "PF_DISCORD_ID_bob=55" >> "$L/pf/bob/pf-discord.conf"; echo on > "$L/pf/bob/pf-ticketmaker"
env bob >/dev/null; B=$HOME/.claude/hive/acme__game/bob
grep -qx 'HIVE_DISCORD_TOKEN=tok-sekrit' "$B/discord.conf" 2>/dev/null && grep -qx 'HIVE_DISCORD_ID_bob=55' "$B/discord.conf" && [ "$(cat "$B/ticketmaker")" = on ] &&
  ok "~/.claude/pf/<handle> imported, PF_DISCORD_ -> HIVE_DISCORD_" || bad "bob: $(ls -A "$B" 2>&1)"
[ ! -e "$B/msg.conf" ] && ok "never takes another account's files" || bad "bob got tkneeland's msg.conf"
# no import when the hive state dir already exists, or with HIVE_STATE_DIR
echo MT > "$L/pf/carol/pf-at-mode"; mkdir -p "$HOME/.claude/hive/acme__game/carol"
env carol >/dev/null; [ ! -e "$HOME/.claude/hive/acme__game/carol/at-mode" ] && ok "no import over an existing state dir" || bad "imported over existing state"
echo MT > "$L/pf/dave/pf-at-mode"
HIVE_STATE_DIR=$X/scratch HIVE_ACCOUNT=dave bash -c '. "$1/hive-env.sh" >/dev/null' _ "$A" 2>/dev/null
[ ! -e "$X/scratch/at-mode" ] && [ ! -e "$HOME/.claude/hive/acme__game/dave" ] && ok "no import with HIVE_STATE_DIR" || bad "imported under HIVE_STATE_DIR"
[ $fail = 0 ] && echo "install-pf-upgrade: all passed" || { echo "install-pf-upgrade: FAILED"; exit 1; }
