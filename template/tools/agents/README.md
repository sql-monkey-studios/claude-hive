# tools/agents

Account-agnostic helpers for AT mode (rules: `docs/agents/autotriage.md`). Every script sources `at-env.sh`, which loads
`autotriage.conf` (repo root), `accounts/_shared.conf`, and `accounts/<handle>.conf` for the account named by env `AT_ACCOUNT`
or `gh api user -q .login`. macOS first (BSD `date`/`stat`); `at-env.sh` shims GNU for Linux. Needs `gh`, `jq`, `screen`.

- `accounts/<handle>.conf`: per-account settings (role, timezone, night hours, thresholds). `_shared.conf` holds shared thresholds; `example-*.conf` are templates, never accounts.
- `at-env.sh`: sourced by all; resolves the account, conf and `AT_STATE` dir; helpers `at_budget_ok`, `at_daynight`, `at_is_triagemaster`, `at_fmt`, `at_mtime`, `at_iso2epoch`.
- `at-mode.sh`: prints `AT·day`, `AT·night` or `MT`; `at-mode.sh AT|MT` switches; `at-mode.sh day <hours>` overrides night.
- `at-triage-watch.sh`: zero-token poller; exits with one line (UNTRIAGED, MYTICKET, FEATURES? PR, PEER_BEACON, IDLE_SLOTS, PEER_QUEUE_LOW, MSG) when Claude must act.
- `at-watch-peers.sh`: triagemaster watcher for peer activity, stale peers and unowned tickets. Never reports a ticket another account claimed in the last 24h (channel CLAIM or `[CLAIM]` comment).
- `at-msg.sh init|send <TYPE> <text>|claim <n>|release <n>|listen|claimed <n>|heartbeat|run`: private ntfy channel between accounts (CLAIM, RELEASE, USAGE, ASK, ANSWER, INFO, FIRE, HELLO), a doorbell only: verify on GitHub. Setup: `at-msg.sh init` on one machine, share the printed topic out of band (never commit it; ntfy topics are public to anyone who knows the name), and each other account writes the same `AT_MSG_TOPIC=<topic>` line into its own `$AT_STATE/msg.conf` (optional `AT_MSG_SERVER`, default `https://ntfy.sh`). Keep `at-msg.sh run` alive (`screen -dmS at-msg bash tools/agents/at-msg.sh run`): it listens, sends HELLO every 15 min and wakes the triage watcher with `MSG FIRE peer-silent <peer>` after 1h of silence. Fresh CLAIM/ASK/FIRE events wake `at-triage-watch.sh` within 10 s. Off in `SINGLE_ACCOUNT` mode.
- `at-msg-leakcheck.sh [dir]`: exit 1 (`TOPIC LEAK: ...`) when the channel topic is in tracked files, the staged diff or unpushed commits; `at-ship.sh` runs it before every push.
- `at-automerge.sh`: merges green mergeable PRs, comments on conflicting ones; leaves `conflict-risk` PRs to the triagemaster and `review-blocked` PRs alone.
- `at-ship.sh <issue> "<title>" "<body>"`: merges main into the worktree branch, runs `TEST_CMD` and the fresh-clone boot check, opens the PR with a Resource Usage section, waits for CI, merges.
- `at-atlas.sh`: Atlas bookkeeping (`accept`, `closeout`).
- `at-rate.sh`: source it to set `AT_RATE` / `AT_WEEK` for PR bodies.
- `at-dupe-check.sh "<keywords>"`: run before filing a ticket; exit 1 means something plausible already exists.
- `at-succession.sh [--post]`: computes the current triagemaster from the beacons and writes it to `$AT_STATE/triagemaster`.
- `statusline.sh`: Claude Code statusLine command; saves the usage snapshot and updates the beacon comment.
- `at-status-refresh.sh`: background cache for status-line lines 2+; run by `statusline.sh`.
- `at-notify.sh <TAG> "<text>"`: appends a tagged line to the outbox.
- `at-outbox-wait.sh`: main terminal; blocks until the outbox grows, prints the new lines, exits.
- `at-keepalive.sh`: keeps the background AT session alive in `screen`; fills `at-session-prompt.md` from config. `--print-prompt` shows the result. A session parked on a usage limit is nudged to continue once it has been idle `STALL_MINUTES` (default 15).
- `at-watch-guard.sh`: Claude Code Stop hook. In AT mode it blocks the session from going idle while `at-triage-watch.sh` isn't running, because the watcher exits on every event and must be relaunched. Add it under `hooks.Stop` in `.claude/settings.local.json`.
- `at-resume.sh`: the same restart for AT work that is not under the keepalive (an interactive terminal): when `at_limit_stalled`, it starts one headless resume run and reports to the outbox. Run every 10 min via `launchd/at-resume.plist.template`.
- `at-session-prompt.md`: the background session's prompt template (`{{PLACEHOLDERS}}`).
- `launchd/at-keepalive.plist.template`, `systemd/at-keepalive.service.template`: run the keepalive at login.
