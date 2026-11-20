# AT mode on Windows (Git Bash)

Runs the AT watchers without `screen`. Needs Git for Windows (Git Bash), `gh` (logged in) and `jq` on PATH.
`powershell -ExecutionPolicy Bypass` is needed on machines where script execution is restricted.

```powershell
powershell -ExecutionPolicy Bypass -File tools\agents\windows\hive-start.ps1  -Account <handle>   # hidden watchers
powershell -ExecutionPolicy Bypass -File tools\agents\windows\hive-status.ps1 -Account <handle>   # running? any wake line?
powershell -ExecutionPolicy Bypass -File tools\agents\windows\hive-stop.ps1   -Account <handle>
```

- `hive-start.ps1` launches `hive-supervise.sh triage|automerge|beacon|msg` through Git Bash, hidden, with
  `HIVE_ACCOUNT` set, and records their pids in the account's state folder (`%USERPROFILE%\.claude\hive\<repo>\<handle>\`,
  the folder `hive-env.sh` calls `HIVE_STATE`). `-Only triage` (or `automerge`, `beacon`, `msg`) starts one.
  `hive-automerge.sh` really merges green PRs, so start it on purpose.
- The triage supervisor restarts `hive-triage-watch.sh` after every wake. The one wake line it printed goes to
  `triage-wake.txt` (latest, UTC-stamped) and `triage-wake.log`, and `triage-status.json` shows the state. Claude
  (or you) reads it with `hive-status.ps1`, which exits 10 while an unhandled wake line exists; `hive-status.ps1 -Ack`
  marks it handled. After a wake the supervisor waits 5 minutes before polling again.
- `hive-supervise.sh automerge` keeps `hive-automerge.sh` running and appends to `automerge.log`.
- `hive-supervise.sh beacon` runs `hive-beacon.sh` every 5 min (refreshing the snapshot with `hive-usage.sh` when the
  status line has not written it) to keep your `USAGE` beacon on the private channel current. The status line's own
  background beacon job can die with the status line process on Windows; failures go to `beacon.log`.
- `hive-supervise.sh msg` keeps `hive-msg.sh listen` alive and runs `hive-msg.sh heartbeat` every 60 s (HELLO on the
  private channel, a wake line when a peer goes silent). It needs `msg.conf` in the state folder (`hive-msg.sh init`, then
  share the topic out of band). It fills the inbox the other accounts' beacons are read from.
- `hive-supervise.sh voice` keeps the hub voice runner (`hive-voice.mjs`) alive. It runs only when the state folder's
  `hub.conf` holds `HUB_URL` and `HUB_VOICE_TOKEN` (never commit that file), and exits at once otherwise.
- `hive-stop.ps1` kills the supervisors and sweeps any leftover `hive-*.sh` watcher process on the machine.
- In `SINGLE_ACCOUNT` (and `PRIVATE`) mode the `beacon` and `msg` supervisors exit at once: there is no channel.

## Keep the watchers alive (Task Scheduler)

Run once: `powershell -ExecutionPolicy Bypass -File tools\agents\windows\hive-install-task.ps1 -Account <handle>`. It
registers a task named `hive AT watchers (<handle>)` with a logon trigger plus a 5-minute repeat, so a dead listener is
back within 5 minutes, and turns off sleep on AC power. It runs through `conhost --headless`, so no console window
flashes. Remove it with `Unregister-ScheduledTask -TaskName "hive AT watchers (<handle>)" -Confirm:$false`.

The `SessionStart` hook (`hive-join.sh`) also restarts dead watchers through `hive-start.ps1` whenever a Claude
session opens.

## Claude Code status line

In `%USERPROFILE%\.claude\settings.json` (the path is your main checkout, not a worktree):

```json
"statusLine": {
  "type": "command",
  "command": "\"C:/Program Files/Git/bin/bash.exe\" -c \"HIVE_ACCOUNT=<handle> bash /c/Users/<you>/code/<repo>/tools/agents/statusline.sh\""
}
```

It starts Git Bash explicitly, so it works whether Claude Code runs the command through cmd, PowerShell or bash.
`HIVE_DRY_RUN=1` in the environment skips the background refresh, the beacon and every GitHub write (for testing).

## What differs from macOS

- Git Bash ignores IANA timezone names (`TZ=America/New_York` silently means UTC), so `hive-env.sh` maps the common
  zones (US, UK, central Europe, India, Japan, eastern Australia) in `TZ` and `HIVE_TZ` to POSIX rules. Another zone:
  set it to a POSIX string, for example `TZ=EET-2EEST,M3.5.0/3,M10.5.0/4`.
- Windows `jq.exe` ends lines with CRLF, which breaks `for`/`read` loops; `hive-env.sh` wraps it with `jq -b` when it
  detects that.
- `.sh` files and `accounts/*.conf` must stay LF. A CRLF checkout breaks bash. Add `tools/agents/** text eol=lf` and
  `hive.conf text eol=lf` to the repo's `.gitattributes` (install.sh prints this).
- No `bc` (`hive-rate.sh` uses awk), no `pgrep` (the install wait in `hive-automerge.sh` is skipped), no desktop
  notification banner (`hive_desktop_notify` is a no-op without `osascript` or `notify-send`).
