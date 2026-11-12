<#
.SYNOPSIS
  Registers (or replaces) the "hive AT watchers (<Account>)" scheduled task: runs hive-start.ps1 at logon and every 5 minutes,
  so a dead watcher (above all the private-channel listener, `msg`) is back within 5 minutes and the machines in the
  hive can always reach each other.
.PARAMETER Account
  GitHub handle (HIVE_ACCOUNT).
.NOTES
  hive-start.ps1 leaves running watchers alone, so the repeat is safe. Also keeps the PC from sleeping while plugged in.
  The task runs with no window at all (conhost --headless).
  Run once: powershell -ExecutionPolicy Bypass -File tools\agents\windows\hive-install-task.ps1 -Account <handle>
  Check:    Get-ScheduledTask -TaskName "hive AT watchers (<handle>)" | Get-ScheduledTaskInfo
#>
param([Parameter(Mandatory = $true)][string]$Account)
$ErrorActionPreference = "Stop"
$start = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "hive-start.ps1"
$name = "hive AT watchers ($Account)"
# conhost --headless: PowerShell's own -WindowStyle Hidden only hides the console after it has opened, so the task
# flashed a window every 5 minutes. A headless console host never shows one (Windows 10 1809+ and 11).
$a = New-ScheduledTaskAction -Execute "conhost.exe" `
  -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$start`" -Account $Account"
$logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$every5 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
Register-ScheduledTask -TaskName $name -Action $a -Trigger @($logon, $every5) -Settings $s `
  -Description "AT watchers incl. the private channel listener; restarts any that died (every 5 min)" -Force | Out-Null
powercfg /change standby-timeout-ac 0
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $start -Account $Account
Write-Host "Registered '$name' (logon + every 5 min); AC sleep off."
