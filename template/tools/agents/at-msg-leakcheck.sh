#!/bin/bash
# Fails (exit 1) when the private channel topic appears in tracked files, the staged diff or commits not yet on
# the main branch. Usage: at-msg-leakcheck.sh [repo-dir]   (default: the main checkout). at-ship.sh runs it before every push.
. "$(dirname "$0")/at-env.sh" || exit 1
topic=$(sed -n 's/^AT_MSG_TOPIC=//p' "$AT_STATE/msg.conf" 2>/dev/null | tr -d '\r"'"'"' ' | head -n 1)
[ -n "$topic" ] || { echo "no topic configured; skipped"; exit 0; }
dir=${1:-$ROOT}
hits=$(git -C "$dir" grep -I -F -l -- "$topic" 2>/dev/null | tr '\n' ' ')
if git -C "$dir" diff --cached | grep -F -q -- "$topic"; then hits="$hits(staged diff) "; fi
if git -C "$dir" log -p "origin/$MAIN_BRANCH..HEAD" 2>/dev/null | grep -F -q -- "$topic"; then hits="$hits(unpushed commits) "; fi
if [ -n "$hits" ]; then echo "TOPIC LEAK: $hits"; exit 1; fi
echo ok
