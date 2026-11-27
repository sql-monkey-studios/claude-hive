#!/bin/bash
# Rule 6 merge gate: hive_pr_conflict_risk sees the label on the PR, on an issue it closes, on the ticket its branch
# names and on the ticket passed in (Pickfight #1287), and reports 2 when GitHub can't be read. Stubbed `gh`.
# Usage: bash tests/conflict-risk.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-crisk.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
# the helpers under test, lifted from hive-env.sh
eval "$(sed -n '/^hive_branch_issue() {/,/^hive_merge_gated() {.*}$/p; /^hive_review_pass_ok() {/,/^}$/p; /^hive_review_findings_posted() {/,/^}$/p' "$HERE/template/tools/agents/hive-env.sh")"
type hive_review_pass_ok >/dev/null 2>&1 && type hive_merge_gated >/dev/null 2>&1 || { echo "conflict-risk: helpers not found in hive-env.sh"; exit 1; }
# stub gh: GQL_OUT is the GraphQL --jq result ("" = the call fails); ISSUE_<n> the labels of issue n (unset = fails)
mkdir -p "$X/bin"; cat > "$X/bin/gh" <<'GH'
#!/bin/bash
case "$1 $2" in
  "api graphql") [ -n "${GQL_OUT:-}" ] || exit 1; echo "$GQL_OUT";;
  "pr view") echo "${PR_AUTHOR:-alice}";;
  "api repos/acme/app/issues/7/events") echo x >> "$EV_LOG"; printf '%s' "${EVENTS_OUT:-}";;   # stands in for the --jq result: label adders, oldest first
  "api repos/acme/app/issues/7/comments") echo "${COMMENTS_OUT:-}";;   # stands in for the --jq result: ids of marker comments
  "issue view") v="ISSUE_$3"; [ -n "${!v+x}" ] || exit 1; printf '%s\n' "${!v}";;
esac
GH
chmod +x "$X/bin/gh"; export PATH="$X/bin:$PATH"
risk() { ( export GQL_OUT="$1"; shift; for kv in "${ISSUES[@]:-}"; do [ -n "$kv" ] && export "ISSUE_${kv%%=*}=${kv#*=}"; done
  hive_pr_conflict_risk acme/app 7 "$@" ); echo $?; }
expect() { [ "$2" = "$3" ] && ok "$1" || bad "$1 (want $3, got $2)"; }

for c in "issue-12-fix:12" "fix/issue-12-from-issue-9:12" "feat/34-thing:34" "chore/tissue-5-x:" "main:" "issue-x-y:"; do
  expect "branch ${c%%:*} names '${c#*:}'" "$(hive_branch_issue "${c%%:*}")" "${c#*:}"
done
ISSUES=();                         expect "PR or closing issue labelled" "$(risk 'true issue-3-x')" 0
ISSUES=("3=bug");                  expect "nothing labelled"           "$(risk 'false issue-3-x')" 1
ISSUES=("3=bug
conflict-risk");                   expect "branch ticket labelled"     "$(risk 'false issue-3-x')" 0
ISSUES=("9=conflict-risk");        expect "passed ticket labelled"     "$(risk 'false main' 9)" 0
ISSUES=();                         expect "no ticket at all"           "$(risk 'false main')" 1
ISSUES=();                         expect "GraphQL fails -> unknown"   "$(risk '')" 2
ISSUES=();                         expect "ticket read fails -> unknown" "$(risk 'false issue-3-x')" 2
# the gate: triagemaster and private mode are never gated; unknown gates everyone else
hive_is_triagemaster() { return 1; }
gate() { ( export GQL_OUT="$1" PRIVATE="$2"; hive_merge_gated acme/app 7 ); echo $?; }
expect "gated: conflict-risk, not TM"  "$(gate 'true main' 0)" 0
expect "gated: unknown, not TM"        "$(gate '' 0)" 0
expect "not gated: clean"              "$(gate 'false main' 0)" 1
expect "not gated: private mode"       "$(gate 'true main' 1)" 1
hive_is_triagemaster() { return 0; }
expect "not gated: triagemaster"       "$(gate 'true main' 0)" 1
# closing issue carries the label (the GraphQL closingIssuesReferences read): a non-TM skips the PR, the TM goes on
hive_is_triagemaster() { return 1; }
expect "unlabelled PR closing a conflict-risk issue: non-TM skips" "$(gate 'true issue-3-x' 0)" 0
hive_is_triagemaster() { return 0; }
expect "unlabelled PR closing a conflict-risk issue: TM considers" "$(gate 'true issue-3-x' 0)" 1
# review-passed provenance (TM path): the label's latest adder must differ from the PR author
prov() { ( export GQL_OUT="$1" EVENTS_OUT="$2" PR_AUTHOR=alice PRIVATE="${3:-0}" REQUIRE_REVIEW_PASS=1 EV_LOG="$X/ev"; hive_review_pass_ok acme/app 7 ); echo $?; }
: > "$X/ev"
expect "conflict-risk: pass added by the author is ignored" "$(prov 'true main' $'alice\n')" 1
expect "conflict-risk: pass added by another account counts" "$(prov 'true main' $'bob\n')" 0
expect "conflict-risk: author re-added after another's pass is ignored" "$(prov 'true main' $'bob\nalice\n')" 1
expect "conflict-risk: no adder found is ignored" "$(prov 'true main' '')" 1
expect "non-conflict-risk: author's own pass still counts" "$(prov 'false main' $'alice\n')" 0
# TM-authored conflict-risk PR (#118): own pass counts only with a [HIVE-REVIEW] findings comment
tm() { ( export GQL_OUT='true main' EVENTS_OUT="$1"$'\n' PR_AUTHOR="$1" HIVE_ACCOUNT=alice COMMENTS_OUT="$2" PRIVATE=0 REQUIRE_REVIEW_PASS=1 EV_LOG="$X/ev"; hive_review_pass_ok acme/app 7 ); echo $?; }
expect "TM-authored conflict-risk, own pass + findings comment: counts" "$(tm alice 55)" 0
expect "TM-authored conflict-risk, own pass, no findings comment: refused" "$(tm alice '')" 1
expect "non-TM author's self-pass refused even with a findings comment" "$(tm carol 55)" 1
expect "private mode: no events lookup, counts" "$(prov 'true main' $'alice\n' 1)" 0
: > "$X/ev"; prov 'false main' $'alice\n' >/dev/null; expect "non-conflict-risk makes no events call" "$(wc -l < "$X/ev" | tr -d ' ')" 0
hive_is_triagemaster() { return 1; }
: > "$X/ev"; expect "non-TM returns at once (gate already excluded conflict-risk)" "$(prov 'true main' $'alice\n')" 0
expect "non-TM makes no events call" "$(wc -l < "$X/ev" | tr -d ' ')" 0
grep -q 'hive_review_pass_ok' "$HERE/template/tools/agents/hive-automerge.sh" && ok "automerge calls the provenance check" || bad "automerge does not call hive_review_pass_ok"
grep -q 'hive_review_pass_ok' "$HERE/template/tools/agents/hive-ship.sh" && ok "ship calls the provenance check" || bad "ship does not call hive_review_pass_ok"
[ $fail = 0 ] && echo "conflict-risk: all passed" || { echo "conflict-risk: FAILED"; exit 1; }
