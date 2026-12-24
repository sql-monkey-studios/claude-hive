#!/usr/bin/env bash
# Set up Claude Hive on a macOS or Linux machine (spec module 18):
#   curl -fsSL https://raw.githubusercontent.com/tkneeland/claude-hive/main/core/bootstrap/install.sh | bash -s -- [<owner/config-repo>] [hive install flags]
# Needs git, Node 20+ and a gh login (`gh auth login -s workflow`); nothing else is copied by hand. It builds the newest release
# in a scratch folder only to run `hive install`, which installs the release properly under ~/.claude-hive.
set -euo pipefail

REPO=${CLAUDE_HIVE_GIT_URL:-https://github.com/tkneeland/claude-hive.git}  # the override is only for tests

fail() { echo "claude-hive: $*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || fail "git is not installed"
command -v node >/dev/null 2>&1 || fail "Node 20 or newer is not installed (https://nodejs.org)"
command -v gh >/dev/null 2>&1 || fail "the GitHub CLI is not installed (https://cli.github.com)"
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 20 ] || fail "Node $(node -v) is too old: Claude Hive needs Node 20 or newer"
gh auth status >/dev/null 2>&1 || fail "gh is not logged in: run \`gh auth login -s workflow\` first"

# the newest stable tag, or the newest pre-release when there is none yet (as `hive install` picks it)
tag=$(git ls-remote --tags --refs "$REPO" | node -e '
  const tags = require("fs").readFileSync(0, "utf8").split("\n").map((l) => (l.split("refs/tags/")[1] || "").trim())
    .filter((t) => /^v\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/.test(t));
  const key = (t) => { const [c, pre] = t.slice(1).split(/-(.*)/s); return { n: c.split(".").map(Number), pre: pre ?? null }; };
  const cmp = (a, b) => { const x = key(a), y = key(b);
    for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] - y.n[i];
    if (x.pre === y.pre) return 0; if (x.pre === null) return 1; if (y.pre === null) return -1;
    return x.pre.localeCompare(y.pre, undefined, { numeric: true }); };
  const stable = tags.filter((t) => !t.includes("-"));
  const pick = (stable.length ? stable : tags).sort(cmp).pop();
  if (pick) console.log(pick);')
[ -n "$tag" ] || fail "claude-hive has no release tag yet"

work=$(mktemp -d "${TMPDIR:-/tmp}/claude-hive-bootstrap.XXXXXX")
trap 'rm -rf "$work"' EXIT
echo "claude-hive: building $tag to run the installer…"
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" "$REPO" "$work/claude-hive"
(cd "$work/claude-hive/core" && npm ci --no-audit --no-fund --silent && npm run --silent build) || fail "building $tag failed"

node "$work/claude-hive/core/dist/cli.js" install "$@"
