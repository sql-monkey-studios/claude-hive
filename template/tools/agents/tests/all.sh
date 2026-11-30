#!/bin/bash
# Runs every offline test in this folder (no network). Exit 0 only when all pass.   bash tools/agents/tests/all.sh
# Leak check (issue #243): after each test, any NEW process whose command line names a hive-*-test.* fixture dir (a detached
# supervisor the test's teardown missed) fails that test and is killed. Processes already running before the test are another
# run's and are left alone.
d=$(cd "$(dirname "$0")" && pwd); bad=""
. "$d/lib.sh"
LEAK_RE='hive-[A-Za-z0-9-]*-test\.[A-Za-z0-9]{6}'
fixture_pids() { hive_pids_grep E "$LEAK_RE"; }
for t in "$d"/*.sh; do
  case ${t##*/} in all.sh|lib.sh) continue;; esac
  before=" $(fixture_pids | tr '\n' ' ') "
  if out=$(bash "$t" 2>&1); then ok=1; else ok=0; fi
  leaked=""; for p in $(fixture_pids); do case $before in *" $p "*) ;; *) leaked="$leaked $p";; esac; done
  if [ -n "$leaked" ]; then
    for p in $leaked; do hive_kill_tree "$p"; done; sleep 0.2; for p in $leaked; do kill -9 "$p" 2>/dev/null; done
    out="$out
FAIL leaked fixture processes (pids$leaked) outlived ${t##*/}"; ok=0
  fi
  if [ "$ok" = 1 ]; then echo "PASS ${t##*/}: $(printf '%s\n' "$out" | tail -n 1)"
  else echo "FAIL ${t##*/}"; printf '%s\n' "$out" | grep -E 'FAIL|failed' | sed 's/^/    /'; bad="$bad ${t##*/}"; fi
done
[ -z "$bad" ] && echo "all tests passed" || { echo "failed:$bad"; exit 1; }
