#!/bin/bash
# Regression test for #289 (Windows only; skipped elsewhere): after a `git pull`, a hive supervisor or voice runner that started before
# the newest hive code must be stopped so it restarts on the new code, even when its pid file is empty or bare (daemons that predate
# pid files with identity, #228; Stop-HivePid correctly refuses those). Stop-StaleHiveDaemons finds them by command line. Fake
# supervisors are real bash.exe started the way hive-start.ps1 starts them. Checks: a stale daemon of this install is stopped (and
# only the kinds asked for), a daemon of ANOTHER checkout is never touched, a daemon younger than the code is left alone, a code
# stamp in the future stops nothing.   bash tools/agents/tests/windows-stale.sh
D=$(cd "$(dirname "$0")/.." && pwd)
case $(uname -s) in MINGW*|MSYS*|CYGWIN*) ;; *) echo "windows-stale: SKIP, not Windows"; exit 0;; esac
PSH=$(command -v powershell.exe || command -v pwsh)
[ -n "$PSH" ] || { echo "windows-stale: SKIP, no PowerShell"; exit 0; }
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/hive-stale-test.XXXXXX") && [ -d "$T" ] || { echo "windows-stale: cannot make a scratch dir" >&2; exit 1; }
# a fake install: hive code files and a supervisor that only sleeps
mk() { mkdir -p "$1/tools/agents/windows"; printf 'sleep 300\n' > "$1/tools/agents/windows/hive-supervise.sh"; printf '# code\n' > "$1/tools/agents/hive-env.sh"; }
mk "$T/mine"; mk "$T/other"
MINE=$(cygpath -m "$T/mine/tools/agents"); OTHER=$(cygpath -m "$T/other/tools/agents"); COMMON=$(cygpath -m "$D/windows/hive-common.ps1"); TW=$(cygpath -m "$T")
cat > "$T/t.ps1" <<PS
\$ErrorActionPreference = "Stop"
. "$COMMON"
\$bash = Find-GitBash
\$mine = "$MINE"; \$other = "$OTHER"
function Spawn([string]\$agents, [string]\$kind) { Start-Process -FilePath \$bash -ArgumentList @("--login", "\$agents/windows/hive-supervise.sh", \$kind) -WindowStyle Hidden -PassThru }
function Alive(\$p) { [bool](Get-Process -Id \$p.Id -ErrorAction SilentlyContinue) }
function Out(\$k, \$v) { Write-Output "\$k=\$v" }
\$old = @(); \$all = @()
try {
  \$voice = Spawn \$mine "voice"; \$beacon = Spawn \$mine "beacon"; \$foreign = Spawn \$other "voice"; \$all += \$voice, \$beacon, \$foreign
  Start-Sleep -Seconds 4
  (Get-Item "\$mine/hive-env.sh").LastWriteTime = Get-Date            # a pull rewrote hive code after those started
  Start-Sleep -Seconds 1
  \$fresh = Spawn \$mine "msg"; \$all += \$fresh                       # started after the code: not stale
  Start-Sleep -Seconds 4
  Out stamp_found ([bool](Get-HiveCodeStamp \$mine))
  Out procs_found ((Get-HiveDaemonProcs \$mine | ForEach-Object { \$_.Kind } | Sort-Object -Unique) -join ",")
  \$r1 = @(Stop-StaleHiveDaemons \$mine @("voice"))
  Out r1 (\$r1 -join ",")
  Start-Sleep -Milliseconds 500
  Out voice_alive (Alive \$voice); Out beacon_alive_after_voice_only (Alive \$beacon); Out foreign_alive (Alive \$foreign); Out fresh_alive (Alive \$fresh)
  \$r2 = @(Stop-StaleHiveDaemons \$mine)
  Out r2 (\$r2 -join ",")
  Start-Sleep -Milliseconds 500
  Out beacon_alive_after_all (Alive \$beacon); Out fresh_alive_after_all (Alive \$fresh); Out foreign_alive_after_all (Alive \$foreign)
  # a code stamp in the future (clock skew) stops nothing
  \$tri = Spawn \$mine "triage"; \$all += \$tri; Start-Sleep -Seconds 3
  (Get-Item "\$mine/hive-env.sh").LastWriteTime = (Get-Date).AddDays(1)
  \$r3 = @(Stop-StaleHiveDaemons \$mine)
  Out r3_count \$r3.Count; Out future_alive (Alive \$tri)
} finally {
  foreach (\$p in \$all) { try { Stop-HiveTree \$p.Id } catch { } }
}
PS
out=$("$PSH" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$(cygpath -w "$T/t.ps1")" 2>&1 | tr -d '\r')
g() { printf '%s\n' "$out" | grep "^$1=" | head -1 | cut -d= -f2-; }
check "code stamp is found" "$(g stamp_found)" "True"
check "daemons of this install are found by command line (supervisors only of this checkout)" "$(g procs_found)" "beacon,msg,voice"
check "only the asked kind is stopped" "$(g r1)" "voice"
check "stale voice supervisor is dead" "$(g voice_alive)" "False"
check "other kinds survive a voice-only stop" "$(g beacon_alive_after_voice_only)" "True"
check "a daemon of another checkout is never touched" "$(g foreign_alive)$(g foreign_alive_after_all)" "TrueTrue"
check "a daemon younger than the code is left alone" "$(g fresh_alive)$(g fresh_alive_after_all)" "TrueTrue"
check "stopping everything stops only the stale beacon" "$(g r2)" "beacon"
check "stale beacon is dead" "$(g beacon_alive_after_all)" "False"
check "a future code stamp stops nothing" "$(g r3_count)$(g future_alive)" "0True"
[ "$fail" -gt 0 ] && printf '%s\n' "$out" | head -30
sleep 0.5; rm -rf "$T" 2>/dev/null
echo "windows-stale: $pass passed, $fail failed"
[ "$fail" = 0 ]
