#!/bin/bash
# Merge gates (#217, #218): one gate, hive_pr_gate, serves hive-automerge.sh and hive-automerge-stack.sh, and every merge is
# bound to the head that gate judged. A push after review-passed blocks the merge; the same head merges; any failed read
# fails closed (head commit, label events, file list, PR itself); the stack merger runs the real script and refuses every
# case the gate refuses (ticket-only conflict-risk, TM's own pass without findings, zero checks, hive-file edits, ...).
# Stubbed `gh`, no network. Usage: bash tests/automerge-gates.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0; T=$HERE/template/tools/agents
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-gates.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
# a minimal hive-env.sh around the real helpers lifted from the real one
{ echo '#!/bin/bash'
  echo 'PRIVATE=${PRIVATE:-0}; REQUIRE_REVIEW_PASS=${REQUIRE_REVIEW_PASS:-1}; MERGE_METHOD=${MERGE_METHOD:-merge}; HIVE_STATE=$X_STATE'
  echo 'hive_is_triagemaster() { [ "${IS_TM:-0}" = 1 ]; }'
  sed -n '/^hive_review_blocked() {/,/fi; }$/p; /^hive_review_passed() {/,/fi; }$/p' "$T/hive-env.sh"
  sed -n '/^hive_branch_issue() {/,/^hive_merge_gated() {.*}$/p; /^hive_merge_flag() /p; /^hive_review_fresh() {/,/^}$/p; /^hive_pr_gate() {/,/^}$/p; /^hive_merge_pr() {/,/^}$/p; /^hive_review_pass_ok() {/,/^}$/p; /^hive_review_findings_posted() {/,/^}$/p; /^HIVE_REVIEW_MARKER=/p' "$T/hive-env.sh"
} > "$X/hive-env.sh"
mkdir -p "$X/s" "$X/bin"; export X_STATE="$X/s"
cp "$T/hive-automerge-stack.sh" "$X/"
. "$X/hive-env.sh"
type hive_pr_gate >/dev/null 2>&1 && type hive_merge_pr >/dev/null 2>&1 && type hive_review_fresh >/dev/null 2>&1 || { echo "automerge-gates: helpers not found in hive-env.sh"; exit 1; }
cat > "$X/bin/gh" <<'GH'
#!/bin/bash
a="$*"
case "$1 $2" in
  "pr list") [ -n "${LIST_FAIL:-}" ] && exit 1; echo 7;;
  "pr merge") echo "merge $a" >> "$X_MERGES"; exit 0;;
  "pr view") case "$a" in *author*) echo "${PR_AUTHOR:-alice}";; *) [ -n "${PR_FAIL:-}" ] && exit 1; printf '%s' "$PR_JSON";; esac;;
  "api graphql") [ -n "${GQL_OUT-x}" ] && [ "${GQL_OUT-x}" != x ] || { [ "${GQL_OUT-x}" = x ] && echo "false main"; [ -z "${GQL_OUT-x}" ] && exit 1; }; [ "${GQL_OUT-x}" = x ] || echo "$GQL_OUT";;
  "api repos/acme/app/commits/abc123def") [ -n "${COMMIT_FAIL:-}" ] && exit 1; printf '%s\n' "${HEAD_DATE:-2026-01-01T00:00:00Z}";;
  "api repos/acme/app/issues/7/events") [ -n "${EV_FAIL:-}" ] && exit 1
     case "$a" in *created_at*) printf '%s' "${LABEL_AT-2026-01-02T00:00:00Z}"; [ -n "${LABEL_AT-x}" ] && echo;; *) echo "${LABEL_BY:-bob}";; esac;;
  "api repos/acme/app/issues/7/comments") printf '%s' "${FINDINGS:-}";;
  "api repos/acme/app/pulls/7/files") [ -n "${FILES_FAIL:-}" ] && exit 1; printf '%s' "${FILES-src/a.c}";;
  "issue view") v="ISSUE_$3"; [ -n "${!v+x}" ] || exit 1; printf '%s\n' "${!v}";;
esac
GH
chmod +x "$X/bin/gh"; export PATH="$X/bin:$PATH" X_MERGES="$X/merges"
good='{"state":"OPEN","isDraft":false,"headRefOid":"abc123def","mergeable":"MERGEABLE","labels":[{"name":"review-passed"}],"statusCheckRollup":[{"conclusion":"SUCCESS"}]}'
# run <name> <want merge|none> [VAR=val ...]: the gate + merge helper, and the real stack script, under the same stub state
unset PR_FAIL LIST_FAIL COMMIT_FAIL EV_FAIL FILES_FAIL LABEL_AT LABEL_BY HEAD_DATE FILES FINDINGS GQL_OUT IS_TM REQUIRE_CI
run() {
  local name=$1 want=$2 got; shift 2
  ( export PR_JSON="$good"; for kv in "$@"; do export "${kv%%=*}=${kv#*=}"; done
    : > "$X/merges"; hive_pr_gate acme/app 7 && hive_merge_pr acme/app 7; ) 
  g=$(grep -c . "$X/merges")
  ( export PR_JSON="$good" HIVE_AUTOMERGE_ONCE=1 HIVE_AUTOMERGE_LOG="$X/stack.log"; for kv in "$@"; do export "${kv%%=*}=${kv#*=}"; done
    : > "$X/merges"; bash "$X/hive-automerge-stack.sh" acme/app >/dev/null 2>&1 )
  s=$(grep -c . "$X/merges")
  if [ "$want" = merge ]; then
    [ "$g" = 1 ] && ok "gate merges: $name" || bad "gate should merge: $name"
    [ "$s" = 1 ] && ok "stack merges: $name" || bad "stack should merge: $name"
    grep -q -- '--match-head-commit abc123def' "$X/merges" && ok "  bound to the judged head" || bad "  merge not bound to the head: $name"
  else
    [ "$g" = 0 ] && ok "gate refuses: $name" || bad "gate should refuse: $name"
    [ "$s" = 0 ] && ok "stack refuses: $name" || bad "stack should refuse: $name"
  fi
}
J() { jq -c "$1" <<<"$good"; }
run "all gates satisfied" merge
run "same head: label at the commit's second" merge LABEL_AT=2026-01-01T00:00:00Z
run "no hive-install needed for ordinary files" merge FILES=$'src/a.c\ndocs/x.md'
run "push after review-passed (head newer than the label)" none HEAD_DATE=2026-01-03T00:00:00Z
run "head commit unreadable: fails closed" none COMMIT_FAIL=1
run "label events unreadable: fails closed" none EV_FAIL=1
run "no review-passed event found: fails closed" none LABEL_AT=
run "PR unreadable: fails closed" none PR_FAIL=1
run "hive-file list unreadable: fails closed" none FILES_FAIL=1
run "hive-file list empty: fails closed" none FILES=
run "edits tools/agents/ without hive-install" none FILES=$'src/a.c\ntools/agents/hive-env.sh'
run "edits docs/agents/hive.md without hive-install" none FILES=docs/agents/hive.md
run "edits tools/agents/ with hive-install" merge FILES=tools/agents/hive-env.sh "PR_JSON=$(J '.labels += [{"name":"hive-install"}]')"
run "tools/agents/accounts/ is not a hive file" merge FILES=tools/agents/accounts/bob.conf
run "no review-passed" none "PR_JSON=$(J '.labels=[]')"
run "review-blocked" none "PR_JSON=$(J '.labels += [{"name":"review-blocked"}]')"
run "zero checks (REQUIRE_CI default)" none "PR_JSON=$(J '.statusCheckRollup=[]')"
run "zero checks with REQUIRE_CI=0" merge REQUIRE_CI=0 "PR_JSON=$(J '.statusCheckRollup=[]')"
run "failing check" none "PR_JSON=$(J '.statusCheckRollup += [{"conclusion":"FAILURE"}]')"
run "pending check" none "PR_JSON=$(J '.statusCheckRollup += [{"conclusion":"","status":"IN_PROGRESS"}]')"
# #432: only the newest run of a check counts
run "older failed run of a check, newer run green" merge "PR_JSON=$(J '.statusCheckRollup=[{"__typename":"CheckRun","name":"review-passed","workflowName":"gate","conclusion":"SUCCESS","startedAt":"2026-12-08T16:58:18Z"},{"__typename":"CheckRun","name":"review-passed","workflowName":"gate","conclusion":"FAILURE","startedAt":"2026-12-08T16:40:42Z"}]')"
run "newer failed run of a check after an older green" none "PR_JSON=$(J '.statusCheckRollup=[{"__typename":"CheckRun","name":"review-passed","workflowName":"gate","conclusion":"SUCCESS","startedAt":"2026-12-08T16:40:42Z"},{"__typename":"CheckRun","name":"review-passed","workflowName":"gate","conclusion":"FAILURE","startedAt":"2026-12-08T16:58:18Z"}]')"
run "newer queued run of a check after an older green" none "PR_JSON=$(J '.statusCheckRollup=[{"__typename":"CheckRun","name":"review-passed","workflowName":"gate","conclusion":"SUCCESS","startedAt":"2026-12-08T16:40:42Z"},{"__typename":"CheckRun","name":"review-passed","workflowName":"gate","conclusion":"","status":"QUEUED","startedAt":"0001-01-01T00:00:00Z"}]')"
run "stale failure of one check does not hide a failure of another" none "PR_JSON=$(J '.statusCheckRollup=[{"__typename":"CheckRun","name":"a","workflowName":"w","conclusion":"SUCCESS","startedAt":"2026-12-08T16:58:18Z"},{"__typename":"CheckRun","name":"a","workflowName":"w","conclusion":"FAILURE","startedAt":"2026-12-08T16:40:42Z"},{"name":"b","conclusion":"FAILURE","startedAt":"2026-12-08T16:00:00Z"}]')"
run "same-second tie: the failed run wins" none "PR_JSON=$(J '.statusCheckRollup=[{"__typename":"CheckRun","name":"g","workflowName":"w","conclusion":"FAILURE","startedAt":"2026-12-08T16:58:18Z"},{"__typename":"CheckRun","name":"g","workflowName":"w","conclusion":"SUCCESS","startedAt":"2026-12-08T16:58:18Z"}]')"
run "a failed commit status is not hidden by a green check run of its name" none "PR_JSON=$(J '.statusCheckRollup=[{"__typename":"StatusContext","context":"build","state":"FAILURE"},{"__typename":"CheckRun","name":"build","workflowName":"w","conclusion":"SUCCESS","startedAt":"2026-12-08T16:58:18Z"}]')"
run "draft" none "PR_JSON=$(J '.isDraft=true')"
run "conflicting" none "PR_JSON=$(J '.mergeable="CONFLICTING"')"
run "ticket-only conflict-risk, non-TM account" none "GQL_OUT=false issue-3-x" ISSUE_3=conflict-risk
run "conflict-risk unknown (GraphQL fails), non-TM" none GQL_OUT=
run "TM-authored conflict-risk, own review-passed, no findings comment" none IS_TM=1 "GQL_OUT=true main" HIVE_ACCOUNT=alice PR_AUTHOR=alice LABEL_BY=alice
run "TM-authored conflict-risk, own pass, findings comment posted" merge IS_TM=1 "GQL_OUT=true main" HIVE_ACCOUNT=alice PR_AUTHOR=alice LABEL_BY=alice FINDINGS=55
run "TM, conflict-risk, another account reviewed" merge IS_TM=1 "GQL_OUT=true main" PR_AUTHOR=alice LABEL_BY=bob
run "TM, conflict-risk, stale review" none IS_TM=1 "GQL_OUT=true main" PR_AUTHOR=alice LABEL_BY=bob HEAD_DATE=2026-01-03T00:00:00Z
# hive-file edit leaves a held marker, never a merge
HIVE_GATE_KIND=; ( export PR_JSON="$good" FILES=tools/agents/x.sh; hive_pr_gate acme/app 7; echo "$HIVE_GATE_KIND" > "$X/kind" ); [ "$(cat "$X/kind")" = held ] && ok "hive-file edit is HELD" || bad "hive-file edit kind ($(cat "$X/kind"))"
# every merge path carries --match-head-commit; both daemons call the shared gate, the ship checks freshness
grep -q 'hive_pr_gate' "$T/hive-automerge.sh" && grep -q 'hive_merge_pr' "$T/hive-automerge.sh" && ok "automerge uses the shared gate and merge helper" || bad "automerge does not use hive_pr_gate/hive_merge_pr"
grep -q 'hive_pr_gate' "$T/hive-automerge-stack.sh" && grep -q 'hive_merge_pr' "$T/hive-automerge-stack.sh" && ok "stack merger uses the shared gate and merge helper" || bad "stack merger does not use hive_pr_gate/hive_merge_pr"
grep -q 'gh pr merge' "$T/hive-automerge.sh" "$T/hive-automerge-stack.sh" && bad "a daemon merges outside hive_merge_pr" || ok "no daemon calls gh pr merge itself"
grep 'gh pr merge' "$T/hive-env.sh" "$T/hive-ship.sh" "$T/hive-tm-state.sh" | grep -vq -- '--match-head-commit' && bad "a gh pr merge call lacks --match-head-commit" || ok "every gh pr merge carries --match-head-commit"
grep -q 'hive_review_fresh' "$T/hive-ship.sh" && ok "ship checks the review covers the head" || bad "ship does not call hive_review_fresh"
[ $fail = 0 ] && echo "automerge-gates: all passed" || { echo "automerge-gates: FAILED"; exit 1; }
