#!/usr/bin/env bash
# Fetches godot-cpp at the pinned commit into native/.godot-cpp (ignored by git). Safe to run again.
set -euo pipefail
COMMIT=e83fd0904c13356ed1d4c3d09f8bb9132bdc6b77 # godot-4.5-stable: an extension built on it loads in Godot 4.5 and later
DIR="$(cd "$(dirname "$0")" && pwd)/.godot-cpp"
if [ -d "$DIR/.git" ] && [ "$(git -C "$DIR" rev-parse HEAD 2>/dev/null)" = "$COMMIT" ]; then
  echo "godot-cpp $COMMIT is already here"
  exit 0
fi
mkdir -p "$DIR"
git -C "$DIR" init -q
git -C "$DIR" fetch -q --depth 1 https://github.com/godotengine/godot-cpp.git "$COMMIT"
git -C "$DIR" -c advice.detachedHead=false checkout -q "$COMMIT"
echo "godot-cpp $(git -C "$DIR" rev-parse HEAD)"
