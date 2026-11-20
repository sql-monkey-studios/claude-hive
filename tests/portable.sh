#!/bin/bash
# Every template shell script runs on macOS, Linux and Git Bash: LF only, a shebang, and no BSD- or GNU-only idioms
# outside hive-env.sh (which holds the portable helpers). Games lint their copies too (Pickfight #1135), so a slip here
# turns a game's CI red. Usage: bash tests/portable.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
while IFS= read -r f; do
  rel=${f#$HERE/}
  grep -q $'\r' "$f" && { echo "  FAIL $rel: CR byte (write '\\r' instead)"; fail=1; }
  head -n 1 "$f" | grep -qE '^(#!|# Source me)' || { echo "  FAIL $rel: no shebang (or '# Source me' for a sourced helper)"; fail=1; }
  [ "${f##*/}" = hive-env.sh ] && continue
  perl -ne '
    next if /^\s*#/;
    print "  FAIL '"$rel"':$.: stat -f (use hive_mtime)\n" if /(?<![\w-])stat\s+-f/;
    print "  FAIL '"$rel"':$.: date -j/-r (use hive_iso_to_epoch/hive_fmt)\n" if /(?<![\w-])date\s+(?:-\S+\s+)*-[A-Za-z]*[jr]/;
    print "  FAIL '"$rel"':$.: sed -i \x27\x27 (use hive_sed_i)\n" if /(?<![\w-])sed\s+(?:-\S+\s+)*-i\s*(?:\x27\x27|"")/;
    print "  FAIL '"$rel"':$.: readlink -f\n" if /(?<![\w-])readlink\s+(?:-\S+\s+)*-[A-Za-z]*f/;
  ' "$f" | grep . && fail=1
done < <(find "$HERE/template" -name '*.sh' -type f)
[ $fail = 0 ] && echo "portable: all passed" || { echo "portable: FAILED"; exit 1; }
