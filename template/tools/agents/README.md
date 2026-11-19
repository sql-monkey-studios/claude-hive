# tools/agents

Account-agnostic helpers for the hive (AT mode; rules: `docs/agents/hive.md`, team preferences: `docs/agents/team-memory.md`).
Every script sources `hive-env.sh`, which loads `hive.conf` (repo root), `accounts/_shared.conf`, and `accounts/<handle>.conf`
for the account named by env `HIVE_ACCOUNT` or `gh api user -q .login`. macOS first (BSD `date`/`stat`); `hive-env.sh` shims
GNU for Linux and Git Bash on Windows. Needs `gh`, `jq`, `curl`; `screen` on macOS/Linux (`windows/` replaces it on Windows).
Per-account state and secrets live in `$HIVE_STATE` = `~/.claude/hive/<repo>/<handle>/`, never in the repo.

## Core
- `accounts/<handle>.conf`: per-account settings (role, reserve, timezone, night hours, thresholds, display name). `_shared.conf` holds shared thresholds; `example-*.conf` (triagemaster, dev, reserve) are templates, never accounts.
- `hive-env.sh`: sourced by all; resolves the account, conf and `HIVE_STATE` dir (moving a claude-autotriage `~/.claude/at/...` dir once); helpers `hive_budget_ok`, `hive_worker_target`, `hive_daynight`, `hive_is_triagemaster`, `hive_beacon`, `hive_usage_backfill`, `hive_review_passed`, `hive_mark_review`, `hive_display_name`, `hive_fmt`, `hive_mtime`.
- `hive-at-mode.sh`: prints `AT·day`, `AT·night` or `MT`; `hive-at-mode.sh AT|MT` switches; `hive-at-mode.sh day <hours>` overrides night.
- `hive-ticketmaker.sh [on|off]`: the ticket-maker switch (rule 11); the status line shows `·TM off`.
- `hive.sh status [--short] [--cached]`: one screen of the whole hive: every account's online state, role, usage, agents, claims, queue and PRs, then fires, unhandled Discord reports and owner decisions. `--short` is what "status" in the dev channel replies with.
- `hive-join.sh`: the SessionStart hook (install.sh merges it into `.claude/settings.json`): reminds the session to read team-memory.md, restarts a dead channel supervisor, prints the cached hive status. Never blocks the session.

## Watchers and merging
- `hive-triage-watch.sh`: zero-token poller; exits with one line when Claude must act: UNTRIAGED, MYTICKET, FEATURES? PR, PEER_BEACON, DEV_IDLE, IDLE_SLOTS, PEER_QUEUE_LOW, MSG, DISCORD_BUG, DISCORD_DEV, DISCORD_APPROVED, HIVE_TAKEOVER, TM_CHECK_FAIL, MODE_MT, or a `WATCH_HOOKS` line. `--functions` sources its helpers for tests.
- `hive-watch-peers.sh`: triagemaster watcher for peer activity, stale peers and unowned tickets. Never reports a ticket another account claimed in the last 24h (channel CLAIM or `[CLAIM]` comment).
- `hive-automerge.sh`: merges green, mergeable, `review-passed` PRs, comments on conflicting ones once per head; leaves `conflict-risk` PRs to the triagemaster and `review-blocked` PRs alone. Fast-forwards the main checkout only when it is on `MAIN_BRANCH`.
- `hive-ship.sh <issue> "<title>" "<body>" [repo-name] [--refs]`: merges main into the ticket branch, runs `TEST_CMD` and the fresh-clone boot check, runs the leak check, pushes, opens (or reuses) the PR with a Resource Usage section, waits for CI and merges once reviewed. `--refs` ships a partial fix (`Refs #N.`, the ticket stays open).
- `hive-tm-check.sh [--quiet]`: triagemaster self-check (rule 19), one PASS/WARN/FAIL line per duty with the fix.
- `hive-succession.sh [--post]`: computes the current triagemaster from the beacons (rule 7) and writes it to `$HIVE_STATE/triagemaster`; `--post` sends the `TM` line.
- `hive-reserve.sh [--dry|--install]`: reserve-account supervisor (rule 5): hands tickets back while the regular devs can work, starts an unattended session (prompt: `hive-reserve-prompt.md`) for `TRUSTED_TICKET_AUTHORS` tickets when they cannot. `--install` adds the launchd job (macOS) or prints a cron line.

## Private channel and usage
- `hive-msg.sh init|send <TYPE> <text>|claim <n>|release <n>|listen|backfill|claimed <n>|heartbeat|run`: private ntfy channel between accounts (CLAIM, RELEASE, USAGE, ASK, ANSWER, INFO, FIRE, HELLO, TM), a doorbell only: verify on GitHub. Setup: `hive-msg.sh init` on one machine, share the topic out of band (never commit it; ntfy topics are public to anyone who knows the name), and each other account writes the same `HIVE_MSG_TOPIC=<topic>` line into its own `$HIVE_STATE/msg.conf` (optional `HIVE_MSG_SERVER`, default `https://ntfy.sh`). Keep `hive-msg.sh run` alive (`windows/hive-supervise.sh msg`, which `hive-join.sh` restarts): it listens, sends HELLO every 15 min and wakes the watcher with `MSG FIRE peer-silent <peer>` after 1h of silence. Off in `SINGLE_ACCOUNT` mode.
- `hive-ask.sh <account> "<question>" [timeout]`: asks another machine with a `[q<id>]` tag and waits for the matching ANSWER (rule 17).
- `hive-msg-leakcheck.sh [dir]`: exit 1 when the channel topic or the Discord token is in tracked files, the staged diff or unpushed commits; `hive-ship.sh` runs it before every push.
- `hive-beacon.sh`: sends this account's `USAGE` beacon once (the only beacon; nothing goes to GitHub).
- `hive-usage.sh [--no-beacon]`: refreshes the usage snapshot from Anthropic's usage endpoint for machines with no status line, then beacons.
- `statusline.sh`: Claude Code statusLine command; saves the usage snapshot and sends the beacon every 15 min.
- `hive-status-refresh.sh`: background cache for status-line lines 2+; run by `statusline.sh`.
- `hive-rate.sh`: source it to set `HIVE_RATE` / `HIVE_WEEK` for PR bodies.

## Discord (optional, `DISCORD=1`; never in private mode)
- `hive-discord-env.sh`: sourced by the Discord scripts: reads `$HIVE_STATE/discord.conf` (`HIVE_DISCORD_TOKEN`, `HIVE_DISCORD_ID_<account>`) and wraps curl.
- `hive-discord-bugs.sh [--dev] check|read|reply <id> <text>|ack <id> <reason>|approvals|status`: the report channels (rule 18); public reports wait for a ✅, dev-channel reports are pre-approved.
- `hive-discord.sh`: the server for any account when its user asks (rule 20): channels, read, watch, post, roles, members, create, role-add, api.
- `hive-failover.sh check|takeover <id>`: takes over the triagemaster role when a dev-channel message waits 10 minutes (rule 21).
- `hive-dev-idle-alert.sh <account> <minutes> "<what waits>" [--post]`: the DEV_IDLE message, with an opt-in ping.

## Session and outbox
- `hive-keepalive.sh [--print-prompt]`: keeps the background AT session alive in `screen`; fills `hive-session-prompt.md` from config. A session parked on a usage limit is nudged to continue once it has been idle `STALL_MINUTES` (default 15; `hive_limit_stalled` in `hive-env.sh`).
- `hive-watch-guard.sh`: Claude Code Stop hook, opt-in per machine for the session that runs AT. In AT mode it blocks the session from going idle while `hive-triage-watch.sh` isn't running, because the watcher exits on every event and must be relaunched. Add it under `hooks.Stop` in `.claude/settings.local.json` (never the shared settings: a control-panel terminal runs no watcher). Silent where `pgrep` is missing.
- `hive-resume.sh`: the same restart for AT work that is not under the keepalive (an interactive terminal): when `hive_limit_stalled`, it starts one headless resume run and reports to the outbox. Run every 10 min via `launchd/hive-resume.plist.template`.
- `hive-session-prompt.md`, `hive-reserve-prompt.md`: the background and reserve session prompt templates (`{{PLACEHOLDERS}}`).
- `hive-notify.sh <TAG> "<text>"`: appends a tagged line to the outbox.
- `hive-outbox-wait.sh`: main terminal; blocks until the outbox grows, prints the new lines, exits.
- `hive-atlas.sh`: Atlas bookkeeping (`accept`, `closeout`).
- `hive-dupe-check.sh "<keywords>"`: run before filing a ticket; exit 1 means something plausible already exists.
- `hive-install-macos.sh [--uninstall] [--no-load]`: one command that makes a Mac's hive survive a reboot or a crash (`HIVE_ACCOUNT=<handle> bash tools/agents/hive-install-macos.sh`). It writes `$HIVE_STATE/hive-boot.command` and the LaunchAgent `local.hive-<repo>-<account>-boot` (RunAtLoad: `/usr/bin/open -a Terminal` that `.command`, because a LaunchAgent's own bash has no Full Disk Access and cannot read a checkout under `~/Desktop`: macOS TCC). The `.command` unsets `CLAUDE*` env, starts one `hive-supervisor-<account>` screen and closes its window. Idempotent; removes old or hand-made hive LaunchAgents for this repo and account; `--uninstall` removes both files; `--no-load` writes without touching launchd.
- `hive-supervisor.sh [--once]`: the boot supervisor. Every 5 min it starts any missing `hive-<msg|automerge|beacon>-<account>` screen, and when `keepalive.pid` is dead (after `screen -wipe`) restarts the always-on AT session, `hive-keepalive.sh --headless`: a `claude -p "<AT prompt>" --dangerously-skip-permissions` loop with `CLAUDE*` env unset, restarted when it exits (extra claude args one per line in `$HIVE_STATE/keepalive-args.txt`, `HIVE_KEEPALIVE_SKIP_PERMISSIONS=0` drops the flag). Zero tokens of its own.
- `systemd/hive-keepalive.service.template`: run the keepalive at login on Linux.
- `windows/`: Git Bash and PowerShell supervisors that replace `screen` (`hive-start.ps1`, `hive-status.ps1`, `hive-stop.ps1`, `hive-install-task.ps1`, `hive-supervise.sh`); see `windows/README.md`.

## Tests
`bash tools/agents/tests/all.sh` runs every offline test (stubbed `gh`, `curl` and Discord; no network, no real state):
`ask`, `beacon-channel`, `dev-idle`, `discord-admin`, `discord-bugs`, `discord-mentions`, `hive-failover`, `hive-join`,
`hive` (hive.sh), `triage-watch-in-progress`. `tests/lib.sh` builds the fixture (accounts alice, bob, carol, reserve dave).
