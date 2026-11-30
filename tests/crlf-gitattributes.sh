#!/bin/bash
# #226: install.sh writes the eol=lf lines to .gitattributes itself (idempotent, merging), and hive-join.sh refuses
# a CRLF hive-env.sh loudly; the .ps1 scripts carry the same CR check. Usage: bash tests/crlf-gitattributes.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-crlf.XXXXXX"); trap 'rm -rf "$X"' EXIT
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home" HIVE_INSTALL_NO_WATCHDOG=1; mkdir -p "$HOME"
I=$HERE/install.sh
G=$X/game; git init -q -b main "$G"; git -C "$G" remote add origin https://github.com/acme/game.git
printf '*.png binary' > "$G/.gitattributes"   # existing file, no trailing newline
bash "$I" "$G" > "$X/out" 2>&1 || { cat "$X/out"; bad "install.sh failed"; }
GA=$G/.gitattributes
grep -qx 'tools/agents/\*\* text eol=lf' "$GA" && grep -qx 'hive.conf text eol=lf' "$GA" && ok "install wrote both eol=lf lines" || bad "lines missing: $(cat "$GA")"
grep -qx '\*.png binary' "$GA" && ok "existing rules kept, merged on their own line" || bad "existing rule damaged: $(cat "$GA")"
cp "$GA" "$X/ga1"; bash "$I" "$G" > "$X/out2" 2>&1
cmp -s "$GA" "$X/ga1" && ok "re-install is idempotent" || bad "re-install changed .gitattributes: $(cat "$GA")"
[ "$(grep -c 'eol=lf' "$GA")" = 2 ] && ok "no duplicate lines" || bad "duplicates"

# hive-join.sh on a CRLF hive-env.sh
J=$X/j/tools/agents; mkdir -p "$J"; cp "$HERE/template/tools/agents/hive-join.sh" "$J/"
printf 'echo hi\r\n' > "$J/hive-env.sh"
out=$(HIVE_ACCOUNT=tester HIVE_JOIN_INNER=1 bash "$J/hive-join.sh" 2>&1); rc=$?
[ $rc = 0 ] && echo "$out" | grep -q 'CRLF' && echo "$out" | grep -q 'renormalize' && ok "hive-join names the CRLF and the fix, exit 0" || bad "hive-join silent on CRLF (rc=$rc): $out"
for f in hive-start hive-install-task; do
  grep -q 'Contains("`r")' "$HERE/template/tools/agents/windows/$f.ps1" && ok "$f.ps1 has the CR guard" || bad "$f.ps1 lacks the CR guard"
done
[ $fail = 0 ] && echo "crlf-gitattributes: all passed" || { echo "crlf-gitattributes: FAILED"; exit 1; }
