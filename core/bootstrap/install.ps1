# Set up Claude Hive on a Windows machine (spec module 18):
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/tkneeland/claude-hive/main/core/bootstrap/install.ps1))) [<owner/config-repo>] [hive install flags]
# Needs git, Node 20+ and a gh login (`gh auth login -s workflow`); nothing else is copied by hand. It builds the newest release
# in a scratch folder only to run `hive install`, which installs the release properly under %USERPROFILE%\.claude-hive.
$ErrorActionPreference = "Stop"
# CLAUDE_HIVE_GIT_URL replaces it only in tests (the Windows CI job installs a local tag)
$Repo = if ($env:CLAUDE_HIVE_GIT_URL) { $env:CLAUDE_HIVE_GIT_URL } else { "https://github.com/tkneeland/claude-hive.git" }

function Fail($msg) { Write-Error "claude-hive: $msg"; exit 1 }

foreach ($tool in "git", "node", "gh") {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Fail "$tool is not installed" }
}
# parsed here, not with `node -p`: Windows PowerShell 5.1 strips the double quotes from a native argument
$major = [int]((node -v).TrimStart("v").Split(".")[0])
if ($major -lt 20) { Fail "Node $(node -v) is too old: Claude Hive needs Node 20 or newer" }
gh auth status *> $null
if ($LASTEXITCODE -ne 0) { Fail "gh is not logged in: run ``gh auth login -s workflow`` first" }

# the newest stable tag, or the newest pre-release when there is none yet (as `hive install` picks it)
$pickJs = @'
const tags = require("fs").readFileSync(0, "utf8").split("\n").map((l) => (l.split("refs/tags/")[1] || "").trim())
  .filter((t) => /^v\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/.test(t));
const key = (t) => { const [c, pre] = t.slice(1).split(/-(.*)/s); return { n: c.split(".").map(Number), pre: pre ?? null }; };
const cmp = (a, b) => { const x = key(a), y = key(b);
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] - y.n[i];
  if (x.pre === y.pre) return 0; if (x.pre === null) return 1; if (y.pre === null) return -1;
  return x.pre.localeCompare(y.pre, undefined, { numeric: true }); };
const stable = tags.filter((t) => !t.includes("-"));
const pick = (stable.length ? stable : tags).sort(cmp).pop();
if (pick) console.log(pick);
'@
$work = Join-Path ([IO.Path]::GetTempPath()) ("claude-hive-bootstrap-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $work | Out-Null
try {
  # from a file: Windows PowerShell 5.1 mangles double quotes in arguments to native programs
  $pickFile = Join-Path $work "pick-tag.js"
  Set-Content -Path $pickFile -Value $pickJs -Encoding ASCII
  $tag = (git ls-remote --tags --refs $Repo | node $pickFile)
  if (-not $tag) { Fail "claude-hive has no release tag yet" }
  Write-Host "claude-hive: building $tag to run the installer..."
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch $tag $Repo (Join-Path $work "claude-hive")
  if ($LASTEXITCODE -ne 0) { Fail "cloning $tag failed" }
  Push-Location (Join-Path $work "claude-hive\core")
  try {
    npm ci --no-audit --no-fund --silent
    if ($LASTEXITCODE -ne 0) { Fail "npm ci failed for $tag" }
    npm run --silent build
    if ($LASTEXITCODE -ne 0) { Fail "building $tag failed" }
  } finally { Pop-Location }
  node (Join-Path $work "claude-hive\core\dist\cli.js") install @args
  exit $LASTEXITCODE
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
