# claude-autotriage

A drop-in "autonomous triage" (AT mode) system for teams that use Claude Code, the Atlas plugin and GitHub Issues. It
packages the rules and zero-token scripts that let each developer's Claude triage and file tickets, keep a few worker agents
busy within a weekly usage budget, review and merge green PRs, hand the triagemaster role to a stand-in when budget runs low,
and report to a human through a small outbox, a status line and an optional Discord channel. Install it into any repo with
one command; every project-specific value lives in one `autotriage.conf`.

## Concepts

- **AT mode / MT mode.** AT: the agent triages, files, assigns, dispatches and merges on its own. MT: it acts only when its human asks.
- **Day / night mode.** Day (default 9 to 20 in the account's timezone) means full speed. Night prefers fewer, cheaper agents.
- **Triagemaster.** The one account whose agent auto-files tickets, orders conflict-risk tickets and merges them. Others are devs.
- **Succession.** When the triagemaster has used 85% of its weekly limit, the next ranked account stands in until the reset.
- **Usage beacon.** Each account's comment on a GitHub issue with its 5-hour and 7-day usage, refreshed by the status line.
- **Conflict-risk ticket.** A ticket that edits a hot shared file. One in flight at a time, merged only by the triagemaster.
- **Fire.** An event that interrupts the human now (main red, all agents blocked, secret leaked, weekly budget gone, AT crashed).
- **Digest.** The daily message of owner decisions. Everything that is not a fire waits for it.
- **Outbox.** A log file the background session appends tagged lines to; the main terminal relays them.
- **Reviewer gate.** Every PR gets an automated review; confirmed bugs add `review-blocked` and stop the merge.
- **Dry.** The ticket-maker found nothing worth filing this run.

Full rules: `template/docs/agents/autotriage.md`.

## Requirements

- Claude Code (the `claude` CLI) and the Atlas plugin (the rules route tickets through `/atlas-implement`, `/atlas-plan`)
- `gh` (authenticated, with access to the repo), `jq`, `screen`, `git`, `bc`
- macOS or Linux (macOS first; `at-env.sh` has a small date/stat shim for GNU)
- Optional: the Discord channel plugin for Claude Code (`DISCORD=1`)

## Quick start (10 minutes)

```sh
git clone <url-of-this-repo> claude-autotriage
cd claude-autotriage
./install.sh /path/to/your/repo
```

Then, in your repo:

1. Edit `autotriage.conf`: `REPO` is prefilled from `origin`; set `BEACON_ISSUE` and `DECISIONS_ISSUE`, plus any of
   `HOT_FILES`, `TEST_CMD`, `BOOT_CHECK_CMD`, `INSTALL_CMD`, `MERGE_METHOD`.
2. Create the `conflict-risk` and `review-blocked` labels and the two issues (the installer prints the `gh` commands).
3. Copy `tools/agents/accounts/example-triagemaster.conf` and `example-dev.conf` to `accounts/<github-handle>.conf`, one per
   account, and commit them with `autotriage.conf` and `docs/agents/`.
4. Add the `statusLine` command to `<your repo>/.claude/settings.local.json` (printed by the installer). This is what writes the usage beacon. Keep it project-scoped: in the global `~/.claude/settings.json` it would show this repo's AT state, and post its beacon, from every other project too.
5. Check it: `AT_ACCOUNT=<handle> bash tools/agents/at-mode.sh` prints `AT·day` or `AT·night`.
6. Start the background session: `AT_ACCOUNT=<handle> bash tools/agents/at-keepalive.sh` (or install the launchd or systemd template
   so it survives reboots). Attach with `screen -r at-<repo>-<handle>`. A session parked on a usage limit is nudged to carry on once the limit resets. If you also run AT work from
   your own terminal, install `launchd/at-resume.plist.template` too: it restarts work stalled on a limit (every 10 min, zero tokens).
7. In your main terminal, run `bash tools/agents/at-outbox-wait.sh` in the background; it prints new outbox lines as they arrive.

Re-running `install.sh` is safe: scripts are refreshed, while your `autotriage.conf`, account confs and edited docs are kept.

## Private client mode

For contract work in someone else's repo, where AT has to stay invisible:

```sh
./install.sh --private ~/client-workspace ~/client-workspace/app ~/client-workspace/backend
```

The workspace must not be inside a git repo. AT runs from there with a local markdown tracker (`.scratch/<feature>/issues/NN-slug.md`, one
`Status:` line each) and a single account. On GitHub it only ever opens and merges its own PRs, with plain bodies: no issues, labels,
comments, beacons or usage sections. `SCOPE_FILTER` limits AT to part of the backlog (for example the current contract), and
`WATCH_HOOKS` adds non-GitHub wake events. `bash tests/private-mode.sh` checks these guarantees against a stubbed `gh`. Details:
"Private client mode" in `template/docs/agents/autotriage.md`.

## How it works

```
   GitHub (issues, PRs, CI, beacon comments)
        ^   |
        |   |  gh API (zero-token pollers: at-triage-watch.sh, at-watch-peers.sh, at-automerge.sh)
        |   v
  +-----------------------------+   appends tagged lines   +------------------------------+
  | Background AT session       | -----------------------> | outbox.log                   |
  | (claude in screen, kept     |   FIRE / DIGEST /        | ~/.claude/at/<repo>/<handle>/|
  |  alive by at-keepalive.sh)  |   DONE / FILED           +--------------+---------------+
  | ticket-maker, merger,       |                                         |
  | reviewer, workers (Atlas)   |                                         | at-outbox-wait.sh (zero tokens)
  +-----------------------------+                                         v
        ^                                                    +------------------------------+
        | statusline.sh writes usage + beacon                | Main terminal: control panel |
        +----------------------------------------------------| status line, status reports, |
                                                             | owner decisions, MT/AT switch|
                                                             +------------------------------+
```

The background session does the work and never waits for you. The watchers cost no tokens: they poll GitHub and exit with one
line only when Claude must decide something. Your main terminal stays a control panel: the status line shows usage, mode and
running agents, and `at-outbox-wait.sh` wakes it when the session reports. With `DISCORD=1`, fires and the digest are also
posted to the project's Discord channel; without it they go to the outbox only.

## What gets installed

- `autotriage.conf`: all project settings (repo slug, repo path, beacon and decisions issue numbers, hot files, test and
  fresh-clone boot commands, install-after-merge command, merge method, Discord)
- `tools/agents/`: the `at-*.sh` scripts, `statusline.sh`, `at-session-prompt.md`, `launchd/` and `systemd/` templates,
  `accounts/` (`_shared.conf`, examples, and your per-account confs)
- `docs/agents/autotriage.md`, `autotriage-debrief.md`: the rules and the human-facing debrief

State (mode, usage snapshot, outbox, locks) lives outside the repo in `~/.claude/at/<repo>/<handle>/`.

## License

Internal use, Jahnel Group. All rights reserved.
