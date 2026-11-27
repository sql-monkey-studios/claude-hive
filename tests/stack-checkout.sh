#!/bin/bash
# hive-stack.sh checkout: clones outside ~/.claude (beside the game checkout, or HIVE_CHECKOUT_DIR), migrates a clean old clone and
# leaves a dirty one alone; the keepalive launch adds the checkout dir with --add-dir.
# Usage: bash tests/stack-checkout.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd); fail=0
X=$(mktemp -d "${TMPDIR:-/tmp}/hive-ck.XXXXXX"); trap 'rm -rf "$X"' EXIT; X=$(cd "$X" && pwd -P)
ok() { echo "  ok   $1"; }; bad() { echo "  FAIL $1"; fail=1; }
export HOME="$X/home" HIVE_ACCOUNT=tester HIVE_STATE_DIR="$X/state"; mkdir -p "$HOME" "$X/games/ws/tools" "$X/bin" "$X/state"
unset HIVE_CHECKOUT_DIR
cp -R "$HERE/template/tools/agents" "$X/games/ws/tools/agents"; cp "$X/games/ws/tools/agents/accounts/example-dev.conf" "$X/games/ws/tools/agents/accounts/tester.conf"
printf 'TRACKER=local\nTRACKER_DIR=.scratch\nPRIVATE=1\n' > "$X/games/ws/hive.conf"; mkdir -p "$X/games/ws/.scratch"
# a local "remote" and a gh stub whose "repo clone" is git clone of it
git init -q -b main "$X/remote" && git -C "$X/remote" -c user.email=a@b -c user.name=t commit -q --allow-empty -m init
cat > "$X/bin/gh" <<STUB
#!/bin/bash
[ "\$1 \$2" = "repo clone" ] && { shift 2; r=\$1; d=\$2; shift 2; git clone -q "$X/remote" "\$d"; git -C "\$d" remote set-head origin main >/dev/null; exit 0; }
exit 1
STUB
chmod +x "$X/bin/gh"
S="$X/games/ws/tools/agents/hive-stack.sh"
co() { PATH="$X/bin:$PATH" bash "$S" checkout acme/widget 2>"$X/err"; }
mkold() { mkdir -p "$HOME/.claude/hive/checkouts"; git clone -q "$X/remote" "$HOME/.claude/hive/checkouts/acme__widget"; }

got=$(co); [ "$got" = "$X/games/widget" ] && [ -d "$got/.git" ] && ok "default: beside the game checkout" || bad "default path: $got"
case $got in "$HOME/.claude"/*) bad "path under ~/.claude";; *) ok "path outside ~/.claude";; esac
rm -rf "$X/games/widget"
got=$(HIVE_CHECKOUT_DIR="$X/elsewhere" co); [ "$got" = "$X/elsewhere/widget" ] && [ -d "$got/.git" ] && ok "HIVE_CHECKOUT_DIR overrides" || bad "override: $got"
# migration: clean old clone is moved
mkold; got=$(co)
[ "$got" = "$X/games/widget" ] && [ -d "$got/.git" ] && [ ! -e "$HOME/.claude/hive/checkouts/acme__widget" ] && ok "clean old clone moved" || bad "old clone not moved"
# dirty old clone is left alone; a fresh clone is used
rm -rf "$X/games/widget"; mkold; echo wip > "$HOME/.claude/hive/checkouts/acme__widget/wip.txt"
got=$(co)
[ -f "$HOME/.claude/hive/checkouts/acme__widget/wip.txt" ] && [ -d "$got/.git" ] && [ ! -e "$got/wip.txt" ] && grep -q 'left in place' "$X/err" && ok "dirty old clone untouched, note printed" || bad "dirty old clone mishandled"
# unpushed commit is left alone
rm -rf "$X/games/widget" "$HOME/.claude/hive"; mkold
git -C "$HOME/.claude/hive/checkouts/acme__widget" -c user.email=a@b -c user.name=t commit -q --allow-empty -m local
co >/dev/null; [ -d "$HOME/.claude/hive/checkouts/acme__widget/.git" ] && ok "clone with unpushed commit untouched" || bad "unpushed clone moved"
# keepalive launch passes --add-dir
printf '#!/bin/bash\nprintf "%%s\\n" "$@" > "%s/claude.args"\n' "$X" > "$X/bin/claude"
cat > "$X/bin/screen" <<STUB
#!/bin/bash
case \$1 in -ls) exit 0;; -dmS) shift 2; "\$@" >/dev/null 2>&1; exit 0;; esac
exit 0
STUB
printf '#!/bin/bash\necho x >> "%s/sl"; [ $(wc -l < "%s/sl") -ge 2 ] && kill -TERM $PPID; exit 0\n' "$X" "$X" > "$X/bin/sleep"
chmod +x "$X/bin/"*
PATH="$X/bin:$PATH" bash "$X/games/ws/tools/agents/hive-keepalive.sh" >/dev/null 2>&1
grep -qx -- '--add-dir' "$X/claude.args" && grep -qx "$X/games" "$X/claude.args" && ok "keepalive passes --add-dir <checkout dir>" || bad "no --add-dir"
rm -f "$X/claude.args" "$X/sl"
HIVE_CHECKOUT_DIR="$X/elsewhere" PATH="$X/bin:$PATH" bash "$X/games/ws/tools/agents/hive-keepalive.sh" >/dev/null 2>&1
grep -qx "$X/elsewhere" "$X/claude.args" && ok "keepalive honours HIVE_CHECKOUT_DIR" || bad "override not passed"
[ $fail = 0 ] && echo PASS || { echo FAIL; exit 1; }
