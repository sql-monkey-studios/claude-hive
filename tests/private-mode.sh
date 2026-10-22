#!/bin/bash
# Private client mode: install into a plain workspace that drives two client checkouts, run every script against a
# stubbed `gh`, and fail if anything wrote to GitHub other than opening/merging this account's own PR, if a PR body
# carries AT/usage text, or if the installer touched a client checkout. Usage: bash tests/private-mode.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/at-private.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
# stub gh: logs every call; answers the few reads the scripts need
mkdir -p "$X/bin"; cat > "$X/bin/gh" <<'GH'
#!/bin/bash
printf '%s\n' "gh $*" >> "$GH_LOG"
case "$1 $2" in
  "api user") echo tester;;
  "pr create") while [ $# -gt 0 ]; do [ "$1" = --body ] && printf '%s' "$2" > "$GH_LOG.body"; shift; done; echo "https://github.com/acme/app/pull/7";;
  "pr checks") echo "no checks reported on the 'x' branch";;
  "pr view") case "$*" in *state*) echo MERGED;; *mergeable*) echo MERGEABLE;; esac;;
  "pr list") case "$*" in *length*) echo 0;; *) echo 7;; esac;;
esac; exit 0
GH
chmod +x "$X/bin/gh"; export PATH="$X/bin:$PATH" GH_LOG="$X/gh.log"; : > "$GH_LOG"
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
cat >> "$W/autotriage.conf" <<'C'
MAIN_BRANCH=main
SCOPE_FILTER='^Contract: 2'
REQUIRE_CI=0
WATCH_INTERVAL=1
C
grep -q '^PRIVATE=1' "$W/autotriage.conf" && grep -q '^TRACKER=local' "$W/autotriage.conf" && ok "conf is private + local" || bad "conf is private + local"
mkdir -p "$W/.scratch/feat/issues" "$W/.scratch/later/issues"
printf '# Feature one\n\nStatus: needs-triage\nContract: 2\n' > "$W/.scratch/feat/issues/01-one.md"
printf '# Feature two\n\nStatus: ready-for-agent\nContract: 2\n' > "$W/.scratch/feat/issues/02-two.md"
printf '# Out of scope\n\nStatus: needs-triage\nContract: 3\n' > "$W/.scratch/later/issues/01-three.md"
export AT_ACCOUNT=tester; A="$W/tools/agents"
[ "$(bash "$A/at-mode.sh")" != "" ] && ok "at-mode prints a mode" || bad "at-mode"
out=$(bash "$A/at-triage-watch.sh"); [ "$out" = "UNTRIAGED feat/01 " ] && ok "watcher: UNTRIAGED, scope filter applied" || bad "watcher UNTRIAGED (got '$out')"
( . "$A/at-env.sh"; at_set_status feat/01 ready-for-agent "triaged" ); grep -q '^Status: ready-for-agent' "$W/.scratch/feat/issues/01-one.md" && grep -q '(AT) triaged' "$W/.scratch/feat/issues/01-one.md" && ok "at_set_status rewrites Status + comments" || bad "at_set_status"
out=$(bash "$A/at-triage-watch.sh"); [ "$out" = "MYTICKET feat/01" ] && ok "watcher: MYTICKET" || bad "watcher MYTICKET (got '$out')"
sed -i.bak 's/^WATCH_HOOKS=""/WATCH_HOOKS="echo CLIENT_MSG 2"/' "$W/autotriage.conf"
out=$(bash "$A/at-triage-watch.sh"); [ "$out" = "CLIENT_MSG 2" ] && ok "watcher: WATCH_HOOKS line" || bad "watcher hook (got '$out')"
bash "$A/at-mode.sh" MT >/dev/null; out=$(bash "$A/at-triage-watch.sh"); [ "$out" = MODE_MT ] && ok "watcher: MODE_MT" || bad "watcher MT (got '$out')"; bash "$A/at-mode.sh" AT >/dev/null
echo '{"model":{"display_name":"M"},"rate_limits":{"five_hour":{"used_percentage":5,"resets_at":2000000000},"seven_day":{"used_percentage":90,"resets_at":2000000000}}}' | bash "$A/statusline.sh" >/dev/null
bash "$A/at-status-refresh.sh"; grep -q 'ready 2' "$HOME/.claude/at/ws/tester/status-cache.txt" 2>/dev/null && ok "status line: local counts" || bad "status line ($(cat "$HOME"/.claude/at/*/tester/status-cache.txt 2>/dev/null))"
[ "$(bash "$A/at-succession.sh")" = tester ] && ok "succession: single account" || bad "succession"
bash "$A/at-watch-peers.sh" | grep -q single-account && ok "watch-peers: no peers" || bad "watch-peers"
bash "$A/at-dupe-check.sh" "feature two" > "$X/dupe.out"; grep -q "feat/issues/02-two.md" "$X/dupe.out" && ok "dupe-check searches the local tracker" || bad "dupe-check ($(cat "$X/dupe.out"))"
mkdir -p "$W/.claude/atlas-state"; bash "$A/at-atlas.sh" closeout wp1 7 abc "tests pass" feat/02 >/dev/null; grep -q '^Status: ready-for-human' "$W/.scratch/feat/issues/02-two.md" && ok "closeout moves a local ticket" || bad "closeout"
( bash "$A/at-automerge.sh" >/dev/null 2>&1 & p=$!; sleep 4; kill $p 2>/dev/null; pkill -P $p 2>/dev/null ); true
grep -q -- '--author @me' "$GH_LOG" && ok "automerge only lists own PRs" || bad "automerge author filter"
# ship from a worktree
git -C "$W/app" worktree add -q -b at/feat-02 "$W/.claude/worktrees/feat-02/app" main
( cd "$W/.claude/worktrees/feat-02/app" && echo y > g && git add g && git -c user.email=t@t -c user.name=t commit -qm feat )
bash "$A/at-ship.sh" feat/02 "Feature two" "Adds feature two." app >/dev/null 2>&1
[ -f "$GH_LOG.body" ] && ! grep -qiE 'resource usage|closes #|autotriage|AT mode|usage' "$GH_LOG.body" && ok "PR body is plain" || bad "PR body ($(cat "$GH_LOG.body" 2>/dev/null))"
w=$(grep -E 'issue (create|comment|edit|close)|label (create|add)|--add-label|--remove-label|pr comment|pr edit|-X (POST|PATCH|PUT|DELETE)|api repos/[^ ]*/(issues|comments)|graphql' "$GH_LOG")
[ -z "$w" ] && ok "zero GitHub writes besides own PR create/merge" || { bad "GitHub writes:"; echo "$w" | sed 's/^/       /'; }
echo; [ $fail = 0 ] && echo "PASS" || echo "FAILED"; exit $fail
