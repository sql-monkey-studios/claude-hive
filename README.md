# claude-hive

A drop-in "hive" for teams that use Claude Code, the Atlas plugin and GitHub Issues: every developer's Claude account, on
every machine, works as one team in "autonomous triage" (AT mode). It packages the rules and zero-token scripts that let the
hive triage and file tickets, keep a few worker agents busy within each account's weekly usage budget, review and merge green
PRs, hand the triagemaster role to a stand-in when budget runs low (or when it stops answering), talk machine to machine over
a private channel, take bug reports and requests from a Discord server, and report to humans through an outbox, a status
line, `hive.sh status` and an optional dev channel. Install it into any repo with one command; every project-specific value
lives in one `hive.conf`, and every secret stays in each machine's state dir.

(Formerly claude-autotriage. Upgrading: re-run `install.sh` on the repo; see "Upgrading from claude-autotriage" below.)

## Concepts

- **AT mode / MT mode.** AT: the agent triages, files, assigns, dispatches and merges on its own. MT: it acts only when its human asks.
- **Pace.** How fast an account is spending its weekly budget. On pace it runs its full worker target; ahead of pace, one worker.
- **Quiet hours.** Default 20 to 9 in each account's timezone: the hive pings that person only about critical and high work. They never slow the work.
- **Triagemaster.** The one account whose agent auto-files tickets, orders conflict-risk tickets and merges them. Others are devs.
- **Succession.** When the triagemaster has used 85% of its weekly limit, the next ranked account stands in until the reset.
- **Failover.** When a dev's message in the Discord dev channel has no answer for 10 minutes, the next live account takes over.
- **Reserve account.** A spare subscription (`RESERVE=1`) that takes tickets only while a regular dev cannot work.
- **Private channel.** An ntfy topic the accounts use as a doorbell: claims, questions (`hive-ask.sh`), answers, fires, heartbeats.
- **Usage beacon.** Each account's `USAGE` message on the private channel with its 5-hour and 7-day usage, sent by the status line.
- **Conflict-risk ticket.** A ticket that edits a hot shared file. One in flight at a time, merged only by the triagemaster.
- **Fire.** An event that interrupts the human now (main red, all agents blocked, secret leaked, weekly budget gone, AT crashed).
- **Digest.** The daily message of open decisions. Everything that is not a fire waits for it.
- **Outbox.** A log file the background session appends tagged lines to; the main terminal relays them.
- **Reviewer gate.** Every PR gets an automated review; confirmed bugs add `review-blocked` and stop the merge, a clean pass adds `review-passed`, which merging needs.
- **Ticket-maker switch.** `hive-ticketmaker.sh off` stops proactive ticket-making; reported bugs and review findings still become tickets.
- **Dry.** The ticket-maker found nothing worth filing this run.

Full rules: `template/docs/agents/hive.md`; the team's shared preferences: `template/docs/agents/team-memory.md`.

## Requirements

- Claude Code (the `claude` CLI) and the Atlas plugin (the rules route tickets through `/atlas-implement`, `/atlas-plan`)
- `gh` (authenticated, with access to the repo), `jq`, `curl`, `git`, `bc`; `screen` on macOS and Linux
- macOS, Linux, or Windows with Git Bash (macOS first; `hive-env.sh` shims GNU `date`/`stat`, and `windows/` has the
  PowerShell supervisors that replace `screen`)
- Optional: a Discord bot in the project's server (`DISCORD=1`), with its token in each machine's state dir

## Quick start (10 minutes)

```sh
git clone <url-of-this-repo> claude-hive
cd claude-hive
./install.sh /path/to/your/repo
```

Then, in your repo:

1. Edit `hive.conf`: `REPO` is prefilled from `origin`; set `DECISIONS_ISSUE`, `PROJECT_NAME`, `OWNER`, `HIVE_TZ`, plus
   any of `HOT_FILES`, `TEST_CMD`, `BOOT_CHECK_CMD`, `INSTALL_CMD`, `MERGE_METHOD`, `TRUSTED_TICKET_AUTHORS`.
2. Create the `conflict-risk`, `review-blocked` and `review-passed` labels and the decisions issue (the installer prints the
   `gh` commands).
3. Copy `tools/agents/accounts/example-triagemaster.conf`, `example-dev.conf` (and `example-reserve.conf` for a spare
   subscription) to `accounts/<github-handle>.conf`, one per account, and commit them with `hive.conf`,
   `.claude/settings.json` (the installer merged the SessionStart hook into it) and `docs/agents/`.
4. Private channel: `HIVE_ACCOUNT=<handle> bash tools/agents/hive-msg.sh init` on one machine, then give the
   `HIVE_MSG_TOPIC=...` line to each teammate out of band for their own `~/.claude/hive/<repo>/<handle>/msg.conf`.
5. Add the `statusLine` command to `<your repo>/.claude/settings.local.json` (printed by the installer). This is what sends
   the usage beacon. Keep it project-scoped: in the global `~/.claude/settings.json` it would show this repo's AT state,
   and send its beacon, from every other project too.
6. Check it: `HIVE_ACCOUNT=<handle> bash tools/agents/hive-at-mode.sh` prints `AT·on pace` or `AT·ahead`, and
   `bash tools/agents/hive.sh status` shows every account.
7. Start the background session: `HIVE_ACCOUNT=<handle> bash tools/agents/hive-keepalive.sh` (or install the launchd or
   systemd template so it survives reboots; on Windows, `tools/agents/windows/README.md`). Attach with
   `screen -r hive-<repo>-<handle>`. A session parked on a usage limit is nudged to carry on once the limit resets. If
   you also run AT work from your own terminal, install `launchd/hive-resume.plist.template` too: it restarts work stalled
   on a limit (every 10 min, zero tokens). On the machine whose session runs AT, the installer also prints an optional
   Stop hook (`hive-watch-guard.sh`) that stops that session going idle while the triage watcher isn't running.
8. In your main terminal, run `bash tools/agents/hive-outbox-wait.sh` in the background; it prints new outbox lines as they arrive.

Re-running `install.sh` is safe: scripts are refreshed, while your `hive.conf`, account confs, settings and edited docs are kept.
`./install.sh --check /path/to/your/repo` changes nothing: it lists every hive file the repo lacks (a hand-ported or
partial copy), flags a missing background session (`hive-keepalive.sh` and friends), and exits 1 if anything is missing.

### Optional: the Discord bot

With `DISCORD=1` and the server and channel ids in `hive.conf` (`DISCORD_GUILD`, `DISCORD_BUGS_CHANNEL`,
`DISCORD_DEV_CHANNEL`), the triagemaster turns every message in the public report channel into a `needs-triage` ticket
that a dev approves with ✅, files dev-channel reports straight to `ready-for-agent`, replies to each, and answers devs in
the dev channel (rules 18 to 21 in `hive.md`). Each machine that may become triagemaster puts `HIVE_DISCORD_TOKEN=<bot
token>` in `~/.claude/hive/<repo>/<handle>/discord.conf` (never committed), and `hive-discord-bugs.sh status` checks it.
Devs who want to be pinged add `HIVE_DISCORD_ID_<handle>=<user id>` lines there too.

## Upgrading from claude-autotriage

Re-run `install.sh` (from this repo) on the target repo. It:

- writes `hive.conf` from your `autotriage.conf` values (the old file is kept for you to delete); `BEACON_ISSUE` and
  `DISCORD_STATE_DIR` are dropped (the beacon is on the private channel now), and the old `DISCORD=1` (the Claude Code
  Discord channel plugin) becomes `DISCORD=0`, because claude-hive's `DISCORD=1` means the project bot, which needs its own
  setup;
- removes the vendored `at-*.sh` scripts and `at-*` service templates (all now `hive-*`), never your accounts or docs;
- keeps your edited `docs/agents/autotriage*.md` and adds `hive.md`, `hive-debrief.md` and `team-memory.md` next to them;
- merges the SessionStart hook into `.claude/settings.json`;
- prints the rest: change `AT_ACCOUNT=` to `HIVE_ACCOUNT=` in each machine's status line, stop old `at-*` screen sessions
  and keepalive jobs, and turn `REQUIRE_REVIEW_PASS` off if you do not want the new `review-passed` merge gate.

The per-machine state dir moves from `~/.claude/at/<repo>/<handle>/` to `~/.claude/hive/<repo>/<handle>/` by itself the
first time a hive script runs on each machine, so teammates only need to pull.

## Upgrading from the old pf-* hive

A repo with `tools/agents/pf-env.sh` (Pickfight, Match3) runs the hive this one grew from. Re-run `install.sh` on it. It:

- writes `hive.conf` with the repo-wide keys of `accounts/_shared.conf` (`REPO`, `TRUSTED_TICKET_AUTHORS`; they leave
  `_shared.conf`), the project name and the Discord server and channel ids the pf scripts had built in;
- renames retired keys in every account conf: `DAY_AGENTS` to `WORKER_TARGET`, `NIGHT_START`/`NIGHT_END` to
  `QUIET_START`/`QUIET_END`, `INSTALL_SCRIPT` to `INSTALL_CMD`, drops `NIGHT_AGENTS`, and points comments at the `hive-*`
  scripts;
- moves game-specific `pf-*` helpers (no `hive-*` counterpart) to `tools/game/` instead of deleting them, and lists them:
  fix the references and wire them back in (`TEST_CMD`, `CONFLICT_RESOLVER_CMD`, docs), since the hive scripts never call them;
- points `.claude/settings.json` at `hive-join.sh` and `statusline.sh`, and removes the `pf-*` scripts.

`hive.conf` also gets `LEGACY_STATE`, where each account's pf state lived (`~/.claude` itself for one account in Pickfight,
`~/.claude/pf/<handle>` or `~/.claude/m3/<handle>` otherwise). The first time a hive script runs on a machine, it copies the
known files (`pf-msg.conf`, `pf-discord.conf` with their `PF_` keys renamed `HIVE_`, triagemaster, mode, ticket-maker
switch, takeover, inbox, Discord cursors, usage snapshot) into `~/.claude/hive/<repo>/<handle>/`, and never touches the
rest of `~/.claude`.

## Private client mode

For contract work in someone else's repo, where AT has to stay invisible:

```sh
./install.sh --private ~/client-workspace ~/client-workspace/app ~/client-workspace/backend
```

The workspace must not be inside a git repo. AT runs from there with a local markdown tracker (`.scratch/<feature>/issues/NN-slug.md`, one
`Status:` line each) and a single account. On GitHub it only ever opens and merges its own PRs, with plain bodies: no issues, labels,
comments, beacons or usage sections, and no private channel, Discord, failover or reserve sessions. `SCOPE_FILTER` limits AT to part of
the backlog (for example the current contract), and `WATCH_HOOKS` adds non-GitHub wake events. `bash tests/private-mode.sh` checks these
guarantees against a stubbed `gh` and `curl`. Details: "Private client mode" in `template/docs/agents/hive.md`.

## How it works

```
   GitHub (issues, PRs, CI, labels)              private channel (ntfy)             Discord (optional)
        ^   |                                    CLAIM ASK ANSWER FIRE HELLO          report + dev channels
        |   |  gh API (zero-token pollers)       USAGE beacons, TM                          ^   |
        |   v                                          ^   |                                |   |
  +----------------------------------+  hive-triage-watch.sh exits with one wake line  <---+---+
  | Background AT session            |  (UNTRIAGED, MYTICKET, MSG, DISCORD_BUG, DEV_IDLE, ...)
  | (claude in screen, kept alive by |
  |  hive-keepalive.sh)              |   appends FIRE / DIGEST / DONE / FILED
  | ticket-maker, merger, reviewer,  | ------------------------------------> outbox.log (~/.claude/hive/<repo>/<handle>/)
  | workers (Atlas)                  |                                              |
  +----------------------------------+                                              | hive-outbox-wait.sh
        ^                                                                           v
        | statusline.sh: usage snapshot + USAGE beacon         Main terminal: control panel (status line, hive.sh
        +----------------------------------------------------  status, decisions, MT/AT switch); every session
                                                               joins the hive through the SessionStart hook
```

The background session does the work and never waits for you. The watchers cost no tokens: they poll GitHub, the channel
inbox and (with `DISCORD=1`) Discord, and exit with one line only when Claude must decide something. Your main terminal
stays a control panel: the status line shows usage, mode and running agents, `hive.sh status` shows every account, and
`hive-outbox-wait.sh` wakes it when the session reports.

## What gets installed

- `hive.conf`: all project settings (repo slug and path, project name, owner, timezone, decisions issue, hot files, test
  and fresh-clone boot commands, install-after-merge command, merge method, review gate, trusted ticket authors, Discord ids)
- `tools/agents/`: the `hive-*.sh` scripts, `hive.sh`, `statusline.sh`, the session and reserve prompts, `windows/`,
  `launchd/` and `systemd/` templates, `tests/` (offline, `bash tools/agents/tests/all.sh`), and `accounts/`
  (`_shared.conf`, examples, and your per-account confs)
- `docs/agents/hive.md`, `hive-debrief.md`, `team-memory.md`: the rules, the human-facing debrief and the team's shared memory
- `.claude/settings.json`: the SessionStart hook (`hive-join.sh`) merged in

State (mode, usage snapshot, outbox, inbox, locks) and secrets (`msg.conf`, `discord.conf`) live outside the repo in
`~/.claude/hive/<repo>/<handle>/`. `hive-msg-leakcheck.sh` refuses a push that would carry the channel topic or the bot token.

## Tests

```sh
bash template/tools/agents/tests/all.sh   # offline tests of the hive scripts (stubbed gh, curl, Discord)
bash tests/private-mode.sh                # private client mode leaves no footprint
```

## License

Internal use, Jahnel Group. All rights reserved.

<!-- atlas-v3:readme:start -->
## Atlas

This repo uses Atlas, a Claude Code plugin that acts as a shared path for AI-assisted development — generated, customizable policies, guidelines, and guardrails that keep agent-driven work safe and consistent without locking teams into one rigid workflow. Read [`docs/atlas-operators-guide.md`](./docs/atlas-operators-guide.md) for how to work in this repo, in plain language, and the **Atlas** section in [`CLAUDE.md`](./CLAUDE.md) for the policy the agents follow.

Everything Atlas generated here — hooks, the `CLAUDE.md` section, `docs/agents/` — is a **base recommendation**, not fixed policy. Adapt it to this project's actual needs and processes.
<!-- atlas-v3:readme:end -->
