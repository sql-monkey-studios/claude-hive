#!/bin/bash
# Rule 6 merge gate: hive_pr_conflict_risk sees the label on the PR, on an issue it closes, on the ticket its branch
# names and on the ticket passed in (Pickfight #1287), and reports 2 when GitHub can't be read. Stubbed `gh`.
# Usage: bash tests/conflict-risk.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-crisk.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
# the helpers under test, lifted from hive-env.sh
eval "$(sed -n '/^hive_branch_issue() {/,/^hive_merge_gated() {.*}$/p' "$HERE/template/tools/agents/hive-env.sh")"
type hive_merge_gated >/dev/null 2>&1 || { echo "conflict-risk: helpers not found in hive-env.sh"; exit 1; }
# stub gh: GQL_OUT is the GraphQL --jq result ("" = the call fails); ISSUE_<n> the labels of issue n (unset = fails)
mkdir -p "$X/bin"; cat > "$X/bin/gh" <<'GH'
#!/bin/bash
case "$1 $2" in
  "api graphql") [ -n "${GQL_OUT:-}" ] || exit 1; echo "$GQL_OUT";;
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
[ $fail = 0 ] && echo "conflict-risk: all passed" || { echo "conflict-risk: FAILED"; exit 1; }
