# tools/agents

Account-agnostic helpers for AT mode (rules: `docs/agents/autotriage.md`). Every script sources `at-env.sh`, which loads
`autotriage.conf` (repo root), `accounts/_shared.conf`, and `accounts/<handle>.conf` for the account named by env `AT_ACCOUNT`
or `gh api user -q .login`. macOS first (BSD `date`/`stat`); `at-env.sh` shims GNU for Linux. Needs `gh`, `jq`, `screen`.

- `accounts/<handle>.conf`: per-account settings (role, timezone, night hours, thresholds). `_shared.conf` holds shared thresholds; `example-*.conf` are templates, never accounts.
- `at-env.sh`: sourced by all; resolves the account, conf and `AT_STATE` dir; helpers `at_budget_ok`, `at_daynight`, `at_is_triagemaster`, `at_fmt`, `at_mtime`, `at_iso2epoch`.
- `at-mode.sh`: prints `AT·day`, `AT·night` or `MT`; `at-mode.sh AT|MT` switches; `at-mode.sh day <hours>` overrides night.
- `at-triage-watch.sh`: zero-token poller; exits with one line (UNTRIAGED, MYTICKET, FEATURES? PR, PEER_BEACON, IDLE_SLOTS, PEER_QUEUE_LOW) when Claude must act.
- `at-watch-peers.sh`: triagemaster watcher for peer activity, stale peers and unowned tickets.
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
- `at-keepalive.sh`: keeps the background AT session alive in `screen`; fills `at-session-prompt.md` from config. `--print-prompt` shows the result.
- `at-session-prompt.md`: the background session's prompt template (`{{PLACEHOLDERS}}`).
- `launchd/at-keepalive.plist.template`, `systemd/at-keepalive.service.template`: run the keepalive at login.
