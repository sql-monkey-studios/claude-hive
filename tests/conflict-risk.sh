#!/bin/bash
# Rule 6 merge gate: hive_pr_conflict_risk sees the label on the PR, on an issue it closes, on the ticket its branch
# names and on the ticket passed in (Pickfight #1287), and reports 2 when GitHub can't be read. Stubbed `gh`.
# Usage: bash tests/conflict-risk.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-crisk.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
# the helpers under test, lifted from hive-env.sh
eval "$(sed -n '/^hive_branch_issue() {/,/^hive_merge_gated() {.*}$/p; /^hive_review_pass_ok() {/,/^}$/p; /^hive_review_findings_posted() {/,/^}$/p; /^hive_review_findings_missing() {/,/^}$/p; /^hive_mark_review() {/,/^}$/p; /^HIVE_REVIEW_MARKER=/p' "$HERE/template/tools/agents/hive-env.sh")"
type hive_review_pass_ok >/dev/null 2>&1 && type hive_merge_gated >/dev/null 2>&1 || { echo "conflict-risk: helpers not found in hive-env.sh"; exit 1; }
# stub gh: GQL_OUT is the GraphQL --jq result ("" = the call fails); ISSUE_<n> the labels of issue n (unset = fails)
mkdir -p "$X/bin"; cat > "$X/bin/gh" <<'GH'
#!/bin/bash
case "$1 $2" in
  "api graphql") [ -n "${GQL_OUT:-}" ] || exit 1; echo "$GQL_OUT";;
  "pr view") echo "${PR_AUTHOR:-alice}";;
  "api repos/acme/app/issues/7/events") echo x >> "$EV_LOG"; printf '%s' "${EVENTS_OUT:-}";;   # stands in for the --jq result: label adders, oldest first
  "api repos/acme/app/issues/7/comments")   # COMMENTS_JSON: raw comments run through the caller's --arg m / --jq; else COMMENTS_OUT stands in for the result
    if [ -n "${COMMENTS_JSON:-}" ]; then m=; q=; while [ $# -gt 0 ]; do case $1 in --arg) m=$3; shift 2;; --jq) q=$2;; esac; shift; done; printf '%s' "$COMMENTS_JSON" | jq -r --arg m "$m" "$q"; else echo "${COMMENTS_OUT:-}"; fi;;
  "pr comment") shift 2; while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cat "$2" > "$X_COMMENT"; shift; done; echo comment >> "$X_CALLS";;
  "pr edit") echo "edit $*" >> "$X_CALLS";;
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
# findings comment: first line must equal the marker exactly
cj() { ( export GQL_OUT='true main' EVENTS_OUT=$'alice\n' PR_AUTHOR=alice HIVE_ACCOUNT=alice COMMENTS_JSON="$1" PRIVATE=0 REQUIRE_REVIEW_PASS=1 EV_LOG="$X/ev"; hive_review_pass_ok acme/app 7 ); echo $?; }
expect "marker comment (exact first line) counts" "$(cj '[{"id":1,"body":"[HIVE-REVIEW]\nfindings"}]')" 0
expect "[HIVE-REVIEW]foo is not the marker" "$(cj '[{"id":1,"body":"[HIVE-REVIEW]foo\nx"}]')" 1
expect "marker on a later line is not the marker" "$(cj '[{"id":1,"body":"hi\n[HIVE-REVIEW]"}]')" 1
# hive_mark_review passed: posts the findings, or refuses without them on the TM's own conflict-risk PR
export X_COMMENT="$X/comment" X_CALLS="$X/calls"
hive_guard() { return 0; }; hive_grill_pr() { return 1; }
mk() { : > "$X/calls"; : > "$X/comment"; ( export GQL_OUT="${GQL:-true main}" PR_AUTHOR=alice HIVE_ACCOUNT=alice COMMENTS_OUT="${CO:-}" PRIVATE=0; hive_mark_review acme/app 7 passed "$@" 2>/dev/null ); echo $?; }
printf 'all good\n' > "$X/f1"; printf '[HIVE-REVIEW]\nall good\n' > "$X/f2"
expect "mark passed with file: ok" "$(mk "$X/f1")" 0
expect "  comment first line is the marker" "$(head -1 "$X/comment")" "[HIVE-REVIEW]"; expect "  body kept" "$(sed -n 2p "$X/comment")" "all good"
expect "  comment posted before label" "$(tr '\n' ' ' < "$X/calls" | cut -c1-12 | sed 's/ *$//')" "comment edit"
mk "$X/f2" >/dev/null; expect "  marker not doubled" "$(grep -c HIVE-REVIEW "$X/comment")" 1
expect "mark passed, no file, no comment, TM's conflict-risk PR: refused" "$(mk)" 1
expect "  no label added on refusal" "$(grep -c edit "$X/calls")" 0
expect "mark passed, no file, comment exists: ok" "$(CO=55 mk)" 0
expect "mark passed, no file, not conflict-risk: ok" "$(GQL='false main' mk)" 0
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
sed -n '/^hive_pr_gate() {/,/^}$/p' "$HERE/template/tools/agents/hive-env.sh" | grep -q 'hive_review_pass_ok' && grep -q 'hive_pr_gate' "$HERE/template/tools/agents/hive-automerge.sh" && ok "automerge calls the provenance check (via hive_pr_gate)" || bad "automerge does not reach hive_review_pass_ok"
grep -q 'hive_review_pass_ok' "$HERE/template/tools/agents/hive-ship.sh" && ok "ship calls the provenance check" || bad "ship does not call hive_review_pass_ok"
[ $fail = 0 ] && echo "conflict-risk: all passed" || { echo "conflict-risk: FAILED"; exit 1; }
