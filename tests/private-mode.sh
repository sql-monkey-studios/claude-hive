#!/bin/bash
# Private client mode: install into a plain workspace that drives two client checkouts, run every script against a
# stubbed `gh`, and fail if anything wrote to GitHub other than opening/merging this account's own PR, if a PR body
# carries AT/usage text, or if the installer touched a client checkout. Usage: bash tests/private-mode.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-private.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
# stub gh: logs every call; answers the few reads the scripts need
mkdir -p "$X/bin"; cat > "$X/bin/gh" <<'GH'
#!/bin/bash
printf '%s\n' "gh $*" >> "$GH_LOG"
case "$1 $2" in
  "api user") echo tester;;
  "pr create") while [ $# -gt 0 ]; do [ "$1" = --body ] && printf '%s' "$2" > "$GH_LOG.body"; shift; done; echo "https://github.com/acme/app/pull/7";;
  "pr checks") echo "no checks reported on the 'x' branch";;
  "pr view") case "$*" in *state*) echo MERGED;; *headRefOid*) echo abc123;; *mergeable*) echo MERGEABLE;; esac;;
  "pr list") case "$*" in *--head*) ;; *length*) echo 0;; *) echo 7;; esac;;   # --head: no open PR for the branch yet
esac; exit 0
GH
# stub curl: the channel (ntfy) and Discord are reached only through curl; private mode must never call it
printf '#!/bin/bash\nprintf "%%s\\n" "curl $*" >> "$CURL_LOG"; cat >/dev/null; exit 0\n' > "$X/bin/curl"
chmod +x "$X/bin/gh" "$X/bin/curl"; export PATH="$X/bin:$PATH" GH_LOG="$X/gh.log" CURL_LOG="$X/curl.log"; : > "$GH_LOG"; : > "$CURL_LOG"
export HOME="$X/home"; mkdir -p "$HOME"
# two client repos with a bare origin each, inside the workspace
W="$X/ws"; mkdir -p "$W"
for r in app functions; do
  git init -q --bare "$X/$r.git"; git init -q -b main "$W/$r"
  ( cd "$W/$r" && git config user.email t@t && git config user.name t && echo x > f && git add f && git commit -qm init \
    && git remote add origin "$X/$r.git" && git push -q origin main )
done
before=$(cd "$W/app" && git status --porcelain; cd "$W/functions" && git status --porcelain)
# refuses a target inside a repo
bash "$HERE/install.sh" --private "$W/app" "$W/functions" >/dev/null 2>&1 && bad "install refuses a target inside a git repo" || ok "install refuses a target inside a git repo"
bash "$HERE/install.sh" --private "$W" "$W/app" "$W/functions" >/dev/null || bad "install --private"
after=$(cd "$W/app" && git status --porcelain; cd "$W/functions" && git status --porcelain)
[ "$before" = "$after" ] && [ ! -e "$W/app/tools" ] && ok "installer wrote nothing in client checkouts" || bad "installer touched a client checkout"
cp "$W/tools/agents/accounts/example-triagemaster.conf" "$W/tools/agents/accounts/tester.conf"
cat >> "$W/hive.conf" <<'C'
MAIN_BRANCH=main
SCOPE_FILTER='^Contract: 2'
REQUIRE_CI=0
WATCH_INTERVAL=1
C
grep -q '^PRIVATE=1' "$W/hive.conf" && grep -q '^TRACKER=local' "$W/hive.conf" && ok "conf is private + local" || bad "conf is private + local"
mkdir -p "$W/.scratch/feat/issues" "$W/.scratch/later/issues"
printf '# Feature one\n\nStatus: needs-triage\nContract: 2\n' > "$W/.scratch/feat/issues/01-one.md"
printf '# Feature two\n\nStatus: ready-for-agent\nContract: 2\n' > "$W/.scratch/feat/issues/02-two.md"
printf '# Out of scope\n\nStatus: needs-triage\nContract: 3\n' > "$W/.scratch/later/issues/01-three.md"
export HIVE_ACCOUNT=tester; A="$W/tools/agents"
[ "$(bash "$A/hive-at-mode.sh")" != "" ] && ok "at-mode prints a mode" || bad "at-mode"
out=$(bash "$A/hive-triage-watch.sh"); [ "$out" = "UNTRIAGED feat/01 " ] && ok "watcher: UNTRIAGED, scope filter applied" || bad "watcher UNTRIAGED (got '$out')"
( . "$A/hive-env.sh"; hive_set_status feat/01 ready-for-agent "triaged" ); grep -q '^Status: ready-for-agent' "$W/.scratch/feat/issues/01-one.md" && grep -q '(AT) triaged' "$W/.scratch/feat/issues/01-one.md" && ok "hive_set_status rewrites Status + comments" || bad "hive_set_status"
out=$(bash "$A/hive-triage-watch.sh"); [ "$out" = "MYTICKET feat/01" ] && ok "watcher: MYTICKET" || bad "watcher MYTICKET (got '$out')"
sed -i.bak 's/^WATCH_HOOKS=""/WATCH_HOOKS="echo CLIENT_MSG 2"/' "$W/hive.conf"
out=$(bash "$A/hive-triage-watch.sh"); [ "$out" = "CLIENT_MSG 2" ] && ok "watcher: WATCH_HOOKS line" || bad "watcher hook (got '$out')"
bash "$A/hive-at-mode.sh" MT >/dev/null; out=$(bash "$A/hive-triage-watch.sh"); [ "$out" = MODE_MT ] && ok "watcher: MODE_MT" || bad "watcher MT (got '$out')"; bash "$A/hive-at-mode.sh" AT >/dev/null
echo '{"model":{"display_name":"M"},"rate_limits":{"five_hour":{"used_percentage":5,"resets_at":2000000000},"seven_day":{"used_percentage":90,"resets_at":2000000000}}}' | bash "$A/statusline.sh" >/dev/null
bash "$A/hive-status-refresh.sh"; grep -q 'ready 2' "$HOME/.claude/hive/ws/tester/status-cache.txt" 2>/dev/null && ok "status line: local counts" || bad "status line ($(cat "$HOME"/.claude/hive/*/tester/status-cache.txt 2>/dev/null))"
[ "$(bash "$A/hive-succession.sh")" = tester ] && ok "succession: single account" || bad "succession"
bash "$A/hive-watch-peers.sh" | grep -q single-account && ok "watch-peers: no peers" || bad "watch-peers"
bash "$A/hive-dupe-check.sh" "feature two" > "$X/dupe.out"; grep -q "feat/issues/02-two.md" "$X/dupe.out" && ok "dupe-check searches the local tracker" || bad "dupe-check ($(cat "$X/dupe.out"))"
mkdir -p "$W/.claude/atlas-state"; bash "$A/hive-atlas.sh" closeout wp1 7 abc "tests pass" feat/02 >/dev/null; grep -q '^Status: ready-for-human' "$W/.scratch/feat/issues/02-two.md" && ok "closeout moves a local ticket" || bad "closeout"
( bash "$A/hive-automerge.sh" >/dev/null 2>&1 & p=$!; sleep 4; kill $p 2>/dev/null; pkill -P $p 2>/dev/null ); true
grep -q -- '--author @me' "$GH_LOG" && ok "automerge only lists own PRs" || bad "automerge author filter"
# ship from a worktree
git -C "$W/app" worktree add -q -b at/feat-02 "$W/.claude/worktrees/feat-02/app" main
( cd "$W/.claude/worktrees/feat-02/app" && echo y > g && git add g && git -c user.email=t@t -c user.name=t commit -qm feat )
printf '%s\n' 'PRE_PUSH_CMD="echo pre > pre.txt"' 'POST_PR_CMD="echo \$HIVE_PR > ver.txt"' >> "$W/hive.conf"
bash "$A/hive-ship.sh" feat/02 "Feature two" "Adds feature two." app >/dev/null 2>&1
WT="$W/.claude/worktrees/feat-02/app"; wlog=$(git -C "$WT" log --format=%s)
echo "$wlog" | grep -q 'PRE_PUSH_CMD' && [ -f "$WT/pre.txt" ] && ok "PRE_PUSH_CMD runs and its change is committed" || bad "PRE_PUSH_CMD ($wlog)"
[ "$(cat "$WT/ver.txt" 2>/dev/null)" = 7 ] && echo "$wlog" | grep -q 'post-PR hook for #7' && [ -z "$(git -C "$WT" status --porcelain)" ] && ok "POST_PR_CMD gets the PR number; its change is committed" || bad "POST_PR_CMD ($(cat "$WT/ver.txt" 2>/dev/null))"
[ "$(git -C "$WT" rev-parse HEAD)" = "$(git -C "$X/app.git" rev-parse at/feat-02 2>/dev/null)" ] && ok "POST_PR_CMD commit is pushed" || bad "POST_PR_CMD commit not pushed"
[ -f "$GH_LOG.body" ] && ! grep -qiE 'resource usage|closes #|autotriage|AT mode|usage' "$GH_LOG.body" && ok "PR body is plain" || bad "PR body ($(cat "$GH_LOG.body" 2>/dev/null))"
# the hive layer stays invisible: no channel, beacon, Discord, failover or reserve side effects
mkdir -p "$HOME/.claude/hive/ws/tester"; echo "HIVE_MSG_TOPIC=hive-x" > "$HOME/.claude/hive/ws/tester/msg.conf"
echo "HIVE_DISCORD_TOKEN=x" > "$HOME/.claude/hive/ws/tester/discord.conf"
bash "$A/hive-beacon.sh" >/dev/null 2>&1; bash "$A/hive-msg.sh" send INFO hi >/dev/null 2>&1
bash "$A/hive-msg.sh" backfill >/dev/null 2>&1; bash "$A/hive-ask.sh" bob "hi?" >/dev/null 2>&1
bash "$A/hive.sh" status >/dev/null 2>&1; bash "$A/hive-failover.sh" check >/dev/null 2>&1
bash "$A/hive-discord-bugs.sh" check >/dev/null 2>&1; bash "$A/hive-discord.sh" channels >/dev/null 2>&1
bash "$A/hive-dev-idle-alert.sh" bob 50 "#1" --post >/dev/null 2>&1; bash "$A/hive-reserve.sh" --dry >/dev/null 2>&1
bash "$A/hive-succession.sh" --post >/dev/null 2>&1; HIVE_JOIN_TIMEOUT=8 bash "$A/hive-join.sh" > "$X/join.out" 2>&1
( WATCH_INTERVAL=1 HIVE_TICK=1 bash "$A/hive-triage-watch.sh" >/dev/null 2>&1 & p=$!; sleep 3; kill $p 2>/dev/null; pkill -P $p 2>/dev/null ); true
[ ! -s "$CURL_LOG" ] && ok "no channel, beacon or Discord traffic (curl never called)" || { bad "curl calls in private mode:"; sed 's/^/       /' "$CURL_LOG"; }
grep -q team-memory "$X/join.out" && ! grep -qi 'restarted' "$X/join.out" && ok "SessionStart hook: reminder only, no supervisor restarts" || bad "hive-join in private mode ($(cat "$X/join.out"))"
[ -z "$(ls "$HOME"/Library/LaunchAgents 2>/dev/null)" ] && ok "no launchd jobs written" || bad "launchd job written"
w=$(grep -E 'issue (create|comment|edit|close)|label (create|add)|--add-label|--remove-label|pr comment|pr edit|-X (POST|PATCH|PUT|DELETE)|api repos/[^ ]*/(issues|comments)|graphql' "$GH_LOG")
[ -z "$w" ] && ok "zero GitHub writes besides own PR create/merge" || { bad "GitHub writes:"; echo "$w" | sed 's/^/       /'; }
echo; [ $fail = 0 ] && echo "PASS" || echo "FAILED"; exit $fail
