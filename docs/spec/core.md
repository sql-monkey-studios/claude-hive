# Claude Hive core: rebuild spec

A working document for the sessions building the new core. The owner does not review it; the grill
(`docs/grill-decisions.md`, rounds 8–11) is the owner's review, and `GLOSSARY.md` fixes the words. The audit this
rebuild answers is `docs/audit/2026-12-hive-audit.md` (#320, PR #321). ADRs: `docs/adr/`.

## 1. What the core must guarantee

1. **Nothing degrades silently.** Every check has three results only: PASS, FAIL, or UNKNOWN, and UNKNOWN is treated
   as FAIL. A check that did not run is FAIL. A machine that stops reporting is shown as offline by the hub, and is a
   FIRE raised by the hub when no other machine of the hive reports (section 5). No `|| true`, no swallowed promise, no empty-string default that skips work. Code that can fail either
   returns a typed error that a caller handles or throws to the daemon, which records it as a FAIL.
2. **Identical treatment.** Every project of every hive gets the same desired state. There is no "repo without an
   install" path and no fallback merger. If the core cannot give a project its full treatment, that is a FAIL for
   that project.
3. **One source of truth per fact.** People's decisions: the config repo. Machine reports and elections: the hub
   database (ADR 0002). Code: the pinned Claude Hive release. Nothing else is read as truth; local files are caches
   with an age.
4. **Nothing in project repos** (ADR 0001). The core never commits to a project repo except through the work agents
   do in PRs.
5. **Hard cutover.** The new core refuses to run on a machine while any remnant of the old system exists.

## 2. Shape

- **Language:** TypeScript on Node 20+, the same toolchain as the hub (vitest, tsx, tsc). One code base for macOS,
  Linux and Windows; no bash or PowerShell logic beyond the boot entry. (ADR 0003.)
- **One daemon per machine:** `hive daemon`, started at login by the platform's boot entry. It is the only
  long-running hive process the boot entry starts; every other hive process is its child. No `screen`, no per-daemon
  supervisors, no per-repo watchdogs. When the daemon stops, each child is ended with everything under it (#636: a
  pass and its tool shells lead process groups of their own). A child recorded in its pid file that is still alive when
  it starts is kept, or ended the same way once it is no longer wanted. A live child whose command or arguments differ
  from what is now wanted (#647: the TM moving to another account on the same machine gives the merger a new login) is
  ended the same way and started again. That restart is not a crash and does not count toward the crash loop. If the old
  one cannot be ended, no second one is started and the next tick tries again. A record with no stored command is left
  alone.
- **One tick loop**, every 60 s: load → resolve → reconcile → check → report. Each step is a pure function of its
  inputs plus an injected I/O layer (`Io`: fs, git, gh, process, clock, hub), so every module is unit-tested with
  fakes.
- **Package:** `core/` at the repo root, its own `package.json`, CLI entry `core/src/cli.ts` (`hive <command>`).
  Shared types the hub also uses live in `core/src/shared/` and the hub imports them (the hub's
  `src/shared` moves there in the hub work package).

## 3. On disk

Everything new lives under `~/.claude-hive/` (Windows: `%USERPROFILE%\.claude-hive\`). The old system's
`~/.claude/hive/` is a remnant (section 11).

```
~/.claude-hive/
  machine.json                       # this machine: which accounts run here, and each account's ordered hives
  releases/<tag>/                    # Claude Hive at a release tag (git worktree of claude-hive); daemon runs the pinned one
  hives/<owner>__<config-repo>/
    config/                          # clone of the hive's config repo (read-only for the core except through the hub)
    projects/<owner>__<repo>/        # one main checkout per project, never worked in
    work/<account>/<owner>__<repo>/  # per-account worktrees agents work in
  cache/                             # hub live-state cache, last tracker snapshot; every file carries its fetched-at
    models.json                      # the newest model id per family (haiku, sonnet, opus, fable), from GET /v1/models
                                     # with an account's sign-in, at most every 6 h (15 min after a failed read)
    token.<login>.json               # a long-lived Claude token's dates (fetchedAt, issuedAt, estimated endsAt), never the token
  secrets/<login>.token|.dpapi       # the long-lived token itself where the OS has no keychain: Linux file 0600 (folder 0700),
                                     # Windows DPAPI ciphertext; on macOS it is a Keychain item instead (#426)
  logs/daemon.log                    # rotated at 10 MB, 5 kept
  daemon.pid, children.json
```

The one thing the core writes outside that folder for models: the four `ANTHROPIC_DEFAULT_<FAMILY>_MODEL` values in
the `env` of each account's Claude Code `settings.json`, so the person's own sessions run the newest models too. Every
other setting, the file's mode and a link are kept; a file that is not JSON, or one set to Bedrock or Vertex, is left
alone. Passes and asks are given the same values as `--settings` (`core/src/newest.ts`).

`machine.json` is written only by `hive install`, `hive join`, `hive account` and the hub's per-account controls
(through the daemon). Its schema:

```json
{ "version": 1,
  "machineId": "<stable uuid>",
  "accounts": [ { "login": "tkneeland", "claudeConfigDir": "~/.claude", "hives": ["tkneeland/sqlmonkey-hive"] } ] }
```

`hives` is ordered (round 8 item 10). Until multi-hive scheduling is switched on (round 9 item 2), the core uses
only the first entry and FAILs check A06 if there is more than one.

## 4. The config repo

Private repo, default branch `main`, JSON (but for `memory.md` and the READMEs), each JSON file validated against a schema in `core/src/shared/config.ts` (shared with the hub).
An invalid or unreadable file is a FAIL for the whole hive (check H03); the core keeps running on the last valid
commit it has and says which commit that is.

```
hive.json            { "name": "SQL Monkey Studios", "hubUrl": "https://…", "release": "v2.0.0", "autoUpgrade": true,
                       "ntfyTopic": null, "drill": true, "atlas": true }
projects.json        [ { "repo": "tkneeland/derelict", "paused": false, "ticketMaker": "suggestions", "rules": {} }, … ]  # order = priority
accounts/<login>.json { "succession": 1, "paused": false, "limits": { … }, "maxWorkers": 2 }
decisions/           the settled decisions log (#565): <owner>__<repo>.json per project and hive-wide.json, written by the hub,
                       read by `hive settled search`; README.md says so. The core's sessions never edit it by hand
memory.md            team memory (#385, #596): the hive's standing preferences, one dated line each, written by the hub
                       (`hive memory`); the one file here that is not JSON
```

Membership is collaborator access on the config repo (round 8 item 8). The core reads the collaborator list through
`gh`; there is no roster file. A member with no `accounts/<login>.json` gets the defaults in `hive.json`.

`costTrackerUrl` (#607, absent = no link) is the address of the studio's cost tracker: an `https://` URL the hub links
to from Overview, set in its Settings. It is private; a value the hub would refuse reads as absent and fails nothing.

`atlas` (#550, absent = off) makes the hive build tickets with Atlas, which only accounts in Jahnel Group's Claude
organization have; off, sessions build with plain Claude Code and checks A08 and P04 pass. `hive create` sets it from
the creator's Atlas detection, and hub Settings switches it.

All writes go through the hub (it commits as the signed-in member). The core never pushes to the config repo.

## 5. The hub's part

The hub becomes multi-hive (round 8 item 7, round 9 item 3). Routes are scoped `/h/<owner>/<config-repo>/…`; every
request checks that the caller's GitHub login is a collaborator on that config repo (cached 5 min). Nothing about a
hive is visible to anyone else, including the deployer.

Machine ↔ hub, over the existing machine websocket (`Authorization: GitHub <gh auth token>`, checked and dropped,
never stored):

| message | direction | content |
|---|---|---|
| `report` | machine → hub, every tick | machineId, release, per-account liveness, usage snapshot and whether its gh token has the `workflow` scope (true, false, or null when gh lists no scopes; only that answer, never the token), children, every check result (id, scope, status, detail) |
| `live` | hub → machine, on change and every tick | per hive: current TM (login + machineId + since), assignments, paused-now, upgrade target, the accounts whose token lacks the `workflow` scope (#689; the pass prompt names them) |
| `fire` | machine → hub | a FIRE the machine raises itself (section 7) |
| `claim` | machine → hub | an account starting on this machine; the hub refuses if it is live on another machine (round 10 item 3) |
| `channel` | machine → hub | one agent-channel message a session wrote (`hive msg`, #383): ASK, ANSWER, CLAIM, RELEASE or INFO, `to` a login, `tm` or everyone; sent on the writing account's own connection, answered by `channel-ack` on it |
| `channel` | hub → machines of the hive's members | the relayed message with the sender's login and the hub's clock; each machine keeps it in the hive's inbox and wakes the addressed account's pass |

The hub raises a FIRE itself when no machine of the hive has reported for 3 ticks, when any check is FAIL for 5
minutes, and when a config-repo write fails. One machine that stops reporting while another still does (a laptop asleep)
is a status on its account's card, not a FIRE (#605). So is an overloaded machine (M07) until it has been overloaded for
`overloadHours` in hive.json (default 4, 1 to 48, set in the hub's Settings); time it was silent for more than 15
minutes does not count. An M07 that is UNKNOWN is a FIRE after 5 minutes, like any other check. The TM is elected by the hub only, from the succession order in the
config repo and liveness from reports. Machines never elect; with the hub unreachable they keep the last `live` they
have, but after 3 minutes without one it names no triagemaster: the machine stops its merger, syncs no access and re-runs
no red main, and the merger itself checks this before each pass and each merge (#679). Its sessions go by the same rule (#683):
a running triagemaster pass ends, and the account the old state names starts no pass until the hub is heard again (a paused
account's hand-over still runs), so an outage ends a pass once at most. A connection that has sent a report and heard nothing for 2 minutes is closed and opened
again.

## 6. Modules

Build order. **F** = foundation, built in sequence by the first session. **P** = `parallel-ok` once the foundation is
merged: independent, each in its own issue and branch.

| # | module | kind | what it does | replaces |
|---|---|---|---|---|
| 1 | `io` | F | The injected I/O layer: fs, git, gh (via the `gh` CLI with the member's login), process spawn/kill, clock, hub client. Every call returns `Result<T, IoError>`; nothing throws past it unhandled. Real and fake implementations. | `hive-env.sh` helpers |
| 2 | `config` | F | Load and validate `machine.json` and each hive's config repo; pull the config clone; report its commit and age. | conf loader, studio cache, `hive.conf`, `accounts/*.conf` |
| 3 | `resolve` | F | From config: the desired state per hive (projects and their checkouts, accounts and their hives, which children should run here given `live`). Pure. | `own_hive`, `hive-stack.sh`, project resolver |
| 4 | `reconcile` | F | Diff desired vs actual (checkouts present and on main, children running), act (clone, fetch, start, stop), and return what it did and what it could not do. Anything it could not do is a FAIL. | `hive-watchdog.sh`, `hive-watchdog.ps1`, `hive-start.ps1` |
| 5 | `supervise` | F | Children: spawn, pid file, restart with backoff, FIRE after 5 restarts in 30 min, restart when the command or arguments change (#647), kill on daemon exit (the child's whole process tree, #636). | `hive-supervise.sh`, `hive-common.ps1`, screens |
| 6 | `checks` | F | The health contract (section 8) as code; runs every tick; results go in the `report`. | `hive-selftest.sh`, `hive-tm-check.sh`, `hive-stalls.sh` |
| 7 | `daemon` + `cli` | F | The tick loop, `hive daemon`, `hive status` (renders the last checks), `hive check` (one tick of checks, read-only). | `hive.sh`, `hive-beacon.sh` |
| 8 | `boot` | F | Install and remove the boot entry: launchd agent (macOS), systemd user unit (Linux), Task Scheduler task (Windows), each running `node <release>/core/dist/cli.js daemon`. | launcher generator, `hive-install-*.sh/.ps1`, plists |
| 9 | `hub-protocol` | P | Hub side of section 5: multi-hive routes, collaborator check, `report`/`live`/`fire`/`claim`, TM election from config + reports, stale-machine FIRE, state split. | `tmstate.ts`, `state.ts` parts, `hive-tm-state.sh`, `hive-succession.sh`, `hive-tm-liveness.sh` |
| 10 | `hub-config-writes` | P | Hub writes to the config repo as the signed-in member (projects, order, pauses, limits, release pin, ntfy); UI for add-project. | `control.ts` conf writes, `hive-control.sh` |
| 11 | `notify` | P | One FIRE path: hub first; ntfy direct if the hub is unreachable and the hive has a topic; local `fires.log` always. | `hive-notify.sh`, `hive-tm-fire.sh`, discord bits |
| 12 | `session` | P | Run Claude sessions per account: headless `claude -p` with `--plugin-dir <release>/core/plugin` (hive rules, skills, hooks) and `--append-system-prompt-file` (hive + project overrides); pass bookkeeping; crash-loop FIRE. One account never runs two passes on a machine (#636): when the runner starts, and before each pass, any process given that account's prompt file is ended with its tree (SIGKILL after 3 s; Windows at once), and no pass starts while one survives. | `hive-keepalive.sh`, `hive-at-headless.sh`, prompts, `hive-pass.sh` |
| 13 | `plugin` | P | The hive's rules (`hive.md`, debrief, team memory), skills and hooks as a Claude Code plugin shipped in the release. Rewritten from `template/docs/agents/*` for the new model. | `template/docs/agents/**`, hooks installed by `hive-join.sh` |
| 14 | `tracker` | P | One GitHub read per tick per hive: open issues and PRs of every project, and its newest merged PRs (check P09); feeds assignment, pace and checks. | `hive-ready-refresh.sh`, `hive-dupe-check.sh`, `hive-triage-watch.sh` reads |
| 15 | `merge` | P | One merger per project, run as a child on the TM's machine: review gate (the labeller's `[HIVE-REVIEW]` comment names the current head, the base branch has not changed since that comment was posted (#624; the base is read again just before the merge, and a PR stacked on a branch the merger tried to merge waits for the next pass), and no author passes their own PR, the TM excepted; a label it takes off is explained on the PR, #620), labels, merge when every check is done and green (never on the first green). A PR with no check is never merged; 15 minutes after `review-passed` the merger says so on the PR, once per head, in a `[MERGER]` comment (#613). Once a PR's base has changed, only checks that test the head alone (push, dispatch, schedule) or started after that change count, and it is merged only after it was reopened since, 5 minutes or more ago, with every job that ran against the old base run again; the merger closes and reopens it itself after a `[MERGER]` notice, reopens at the start of any pass a PR it left closed, and 15 minutes after the reopen asks on the PR for a push if jobs are still missing. It reopens only one of the 20 most recently updated closed PRs, closed within 5 minutes of its notice and less than 24 hours ago; a PR it cannot reopen keeps its base branch from being deleted, and while the closed PRs cannot be read nothing is merged or moved that would delete a branch (#628). When open PRs are stacked on the head branch, the merger names them in a notice on the PR, merges without deleting, moves them to the merged PR's base and only then deletes the branch, trying again each pass while one of them is open. A branch pushed to since, or with another PR open from it, is not deleted on that account while PRs are on it, and only the named PRs are moved. The default branch is never deleted, and the PRs into it stay. A delete GitHub refuses (422) is noted on the merged PR, and from then on the branch is kept, with its PRs (#626). | `hive-automerge.sh`, `hive-automerge-stack.sh`, `hive-env.sh` gate, `hive-label.sh` |
| 16 | `usage-pace` | P | Usage snapshot per account (single producer), pace as a pure function of snapshot + limits + ready count. | `hive-usage.sh`, `hive-throttle.sh`, `hive-rate.sh`, `hive-pace.sh`, `hive-at-mode.sh`, `hive-reserve.sh` |
| 17 | `access-sync` | P | Keep each project's collaborators equal to the config repo's (round 9 item 1), run by the TM's daemon with an admin member's login; whatever it cannot do is a FAIL. | (new) |
| 18 | `install` | P | `hive install` (new machine), `hive create` (new hive: config repo, hub deploy to the creator's Fly account, round 9 item 6), `hive join` (lists hives the gh login can see), `hive upgrade`. A one-line bootstrap script per platform (`core/bootstrap/install.sh`, `install.ps1`) clones claude-hive at the latest tag and runs `hive install`. `hive install [<config-repo>]` runs `hive cutover --apply`, installs the hive's pinned release (or the newest tag), links `current`, writes `machine.json` for the active gh login and installs the boot entry, which starts the daemon; `--keep-old-system` skips cutover and the boot entry on a test machine. `hive join` lists the config repos the login can see by their `claude-hive-config` topic, or joins one. Both, and `hive token [<login>] [--forget]` (`core/src/token.ts`, `io/tokenstore.ts`, #426) takes the login named (else `--account`, else the active gh login; two different logins are refused), and makes the account's long-lived Claude sign-in when a terminal is there. `install` and `join` first ask one line, `Save a long-lived Claude sign-in for <login>? [Y/n]` (Enter is yes; no terminal, no prompt): `claude setup-token` runs with the account's `CLAUDE_CONFIG_DIR`, its output is filtered so the token is never shown, one real `claude -p` call proves the token, and it is stored (macOS Keychain via `security -i` on stdin, a 0600 file, Windows DPAPI) and never printed, logged, in argv or sent to the hub. A run that already has one is not asked again. Sessions and chat asks get it as `CLAUDE_CODE_OAUTH_TOKEN`; their logs and everything sent to the hub are scrubbed of it, and a log that cannot be cleaned is deleted and said. `hive create <owner>/<name> [--fly-app <name>] [--fly-org <org>] [--dry-run]` (`core/src/create.ts`, #335) checks `flyctl auth whoami`, refuses an existing repo or an existing Fly app, creates the private repo and seeds `.hive-create-pending` (records the Fly app), `README.md`, `projects.json`, `memory.md`, `decisions/` and `accounts/<you>.json`, creates the Fly app and `hub_data` volume, stages `SESSION_SECRET` and `HUB_BASE_URL` with `flyctl secrets import --stage` (stdin; never on disk, argv or stdout), and pauses until the user has set `GITHUB_TOKEN`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` themselves (the hub cannot start without them; automating the OAuth app-manifest flow is a later change). It then deploys `hub/` from a temporary copy, writes `hive.json` (with `hubUrl`), adds the topic and removes the marker last. Re-running resumes from what exists. | `install.sh`, `hive-join.sh`, `hive-home-studio.sh` |
| 19 | `cutover` | P | `hive cutover`: find and remove every old-system remnant (section 11), refuse to start the daemon until clean; the old system's final kill-switch release; the per-project removal PRs. | (new) |
| 20 | `drill` | P | Weekly recovery drill against the new core (round 7 item 3): break one thing, check it heals or FIREs (section 8a). | `hive-drill.sh` |
| 21 | `claim` | P | A member's human claims (epic #488, ADR 0004/0005): `hive claim <ticket> [--take-over]`, `release`, `available`, `board [--brief]`, `watch`, `file`. Run from the member's own session: the machine's gh login writes to GitHub, the hub (signed in with the member's token) answers who builds what. Needs Claude Hive installed and joined and the hub reachable; never guesses from GitHub alone. | (new) |
| 22 | `decide` | P | The Decisions panel from a member's own terminal (#564): `hive decisions [--project P] [--item n] [--json]` lists the project's open items as the tab shows them (an item with `--item` is read fresh from GitHub) and saves a snapshot at `~/.claude-hive/cache/decisions/<hive>/<login>/<project>.json`; `hive decide <n> --project P (--yes \| --option <i> \| --answer-file F \| --approve [--note-file F] \| --deny [--note-file F])` records one answer through the hub's own `store.decide`, so it is a tab answer (same `expect` check, same comment and relabel). The hub side is three token-signed routes under `/hives/<owner>/<repo>/decisions` (`hub/README.md`), signed in like `board` and `available`: only collaborators on the hive's config repo. Every verb needs its item in the snapshot and is bound to the item's kind (`--yes`, `--option`, `--answer-file` answer a question with a decision block; `--approve`, `--deny` a suggestion); `expect` is never typed, it is the snapshot's recommendation or option text, byte for byte; `--option` counts from 1, as the options are shown. The project sent is the hive's own spelling, never the raw `--project`. Free text comes from a file. `--as` is refused, and `hive decide` refuses in a hive session (`HIVE_SESSION`; the guard refuses it too). Exit 0 answered, 1 refused or failed, 3 the item changed since it was shown (its snapshot entry is refreshed: ask again), 4 gone or being answered. An older hub (a non-JSON 200 or 404) is said, nothing changed. The member plugin's `hive-grill-decisions` skill asks the items one at a time, and its PreToolUse hook (`hive decide-confirm`) makes Claude Code ask the member before every `hive decide`, quoting the words that would be recorded. | (new) |
| 23 | `settled` | P | The hive's settled decisions log (#565, ADR 0006) from a terminal or a session: `hive settled search <words…> [--project P] [--history] [--json]` reads the local config clone's `decisions/*.json` (no hub call), `show <ref>` the entry and its chain, `add (--question \| --question-file) (--answer \| --answer-file) --by <login> [--source …] (--project P \| --hive) [--supersedes <ref>]` and `import <file.json>` add entries through the hub's token route (`hub/README.md`), and `backfill --out <file.json>` is read-only. Every subcommand takes `--in <owner/repo>` to pick the hive on a machine that serves several (`--hive` of `add` is the hive-wide scope). Every entry added from the CLI is unconfirmed (only as good as its source; a member can delete it on the site, which deletes the older answers it replaced too); the hub records its own answers (the panel, call items, the terminal grill) confirmed. The rules (section 2 items 4 and 10), the `hive-triage`, `hive-ticket` and `hive-review` skills and the member plugin's `hive-claim` and `hive-grill-decisions` skills search it before anything is asked; the pass prompt names the command once, statically, never with log content, so the fingerprint does not move with the log. `hive create` seeds `decisions/README.md` with the settled-log text. | (new) |
| 24 | `memory` | P | The hive's team memory, `memory.md` in the config repo (#596, ADR 0007): `hive memory add (--text <t> \| --text-file <f>) --by <login> --source <url\|chat> [--replaces-file <f>]` and `remove --line-file <f>` (the file holds the whole line, which cannot be quoted safely on a command line) change it through the hub's token route (`hub/README.md`), which dates the line, commits it on the default branch as the caller and announces it in the studio chat; at most 6 changes a hive and 3 a caller in 24 hours. A text or source with an invisible or control character is refused, as is removing or replacing a bullet that wraps (a member edits that one in git). `--in <owner/repo>` picks the hive. Every session's prompt carries the file (the first 8000 characters; an older seed's "small PR" sentence is shown as the current one) and names this command; a change to it ends every running pass | — |

Not ported: `hive-failover.sh`, `hive-resume.sh`, `hive-priority-migrate.sh`, `hive-ticketmaker.sh` (folded into
config), keepalive plists, systemd keepalive service, `hive-drift.sh` and `MANIFEST` (nothing is copied any more),
`hive-msg.sh` per-repo topics (round 10 item 2).

## 7. FIRE

A FIRE is raised when a person must act and the hive cannot fix it. Sources: the hub (no machine reporting, check FAIL
for 5 minutes, machine overloaded for `overloadHours`, write failure) and machines (daemon cannot reach the hub for 5 minutes, crash loop, cutover blocked). One
FIRE per problem per episode; it clears when the check passes. A FIRE a machine raised is one per machine, and ends on the
machine's `clear` or, if that is lost, on its next report without the failing check (#674). Delivery: hub chat FIRE + the hive's ntfy topic if
set. A machine that cannot reach the hub sends to ntfy directly if the hive has a topic, and always writes
`~/.claude-hive/logs/fires.log`; `hive status` shows undelivered FIREs first.

## 8. Health contract

Each check has an id, a scope, a pure evaluation over the tick's facts, and a status. Every check runs every tick on
every machine for the scopes that machine serves. UNKNOWN = FAIL. The hub stores the latest result per (machine, id,
scope) and drives the health light from them.

| id | scope | passes when |
|---|---|---|
| M01 | machine | exactly one boot entry exists for this machine and it points at the pinned release |
| M02 | machine | exactly one daemon process, and it is the boot entry's |
| M03 | machine | no old-system remnant (section 11 list), checked every tick for good |
| M04 | machine | `gh auth status` ok for every account on the machine; a token without the `workflow` scope still PASSes, and the detail says GitHub refuses its pushes of workflow files and how to add it (#689: no FIRE, and it stops no release) |
| M05 | machine | the daemon's release equals every served hive's pin (or the trial it runs, #593), or the machine only waits, up to 2 h, for running passes to end before it moves; a FAIL says why the machine is behind: the last upgrade error, a wait past its cap, or that none was tried (#531) |
| M06 | machine | no child restarted ≥ 5 times in 30 min |
| M07 | machine | load, memory and disk under thresholds from the hive settings (round 7 item 1) |
| M08 | machine | sleep is prevented while the hive runs: a `caffeinate -is` child holding PreventUserIdleSystemSleep (macOS), a `systemd-inhibit` child (Linux), AC standby and hibernate off (Windows; the daemon sets them back, D08 if it cannot) (#375) |
| H01 | hive | config clone fetched < 5 min ago and at the remote head |
| H02 | hive | hub reachable; last `live` < 3 min old |
| H03 | hive | every config file parses and validates |
| H04 | hive | the hive's release exists as a tag in claude-hive |
| A01 | account | the account is a member (collaborator on the config repo) |
| A02 | account | claimed on this machine only (hub `claim` accepted) |
| A03 | account | usage snapshot < 30 min old |
| A04 | account | its session runner is running unless paused, out of usage, or idle by pace |
| A05 | account | push access to every project of its hives |
| A06 | account | at most one hive in `hives` until multi-hive is on |
| A07 | account | the Claude sign-in ends more than 3 days ahead (the login's refresh-token expiry), or, when `hive token` stored a long-lived token (#426: `claude setup-token`, kept in the macOS Keychain / a 0600 file / Windows DPAPI, handed to sessions and chat as CLAUDE_CODE_OAUTH_TOKEN), more than 14 days ahead of its estimated end (a year after it was made); a login that records no end passes; an unreadable one, or a recorded token gone from its store, is UNKNOWN. Every fix line is `hive token <login>`. The token is inference-only and the normal login is no longer refreshed by sessions, so usage (A03) is read from the normal login's endpoint while it works and otherwise from the rate-limit headers of a one-token message sent with the long-lived token |
| A08 | account | the account's Claude Code can load Atlas (`atlas-implement` skill in an org-synced `plugins/synced/<org>/atlas*` folder, or an enabled `atlas@…` plugin in `installed_plugins.json`); an unreadable `installed_plugins.json` is UNKNOWN. Atlas is an org marketplace, so `hive install`/`upgrade` verify and print the fix rather than install (#397). Every pass names the folder A08 found with `--plugin-dir` (and `mattpocock-skills`, org-synced or installed), since `claude -p` does not load an org-synced plugin the account merely has available (#575) |
| A09 | account | the account's Claude Code has the member plugin (`hive-member@hive-members` at user scope in `plugins/installed_plugins.json`) at the running release's version (any version on a development build); an unreadable file is UNKNOWN (#527) |
| P01 | project | main checkout exists, on the default branch, clean, at the remote head (± 1 tick) |
| P02 | project | (TM machine) exactly one merger child for it; UNKNOWN there once the hub's `live` is over 3 minutes old |
| P03 | project | the gate labels exist (`review-passed`, `review-blocked`, `conflict-risk`, `verifying`, `claimed-by-human`) |
| P04 | project | Atlas settings match the hive standard: guardrails off, human-only `ready-for-human` and `closed` (round 11 item 1) |
| P05 | project | no old-system files on the default branch (`tools/agents/hive-*.sh`, `hive.conf`, MANIFEST) after its cutover PR |
| P06 | project | main is green: newest run of every workflow on the default branch is not failure or timed out. A red main whose every failed run died before any real step (a failed job has only "Set up job", "Initialize containers" or "Complete job" steps that ran, or the run never started; or no job failed and every job that did not pass was cancelled before a hosted runner took it, #651) and was not re-run yet is not a failure for 10 min: the TM's daemon re-runs those runs once (`gh run rerun <id> --failed`, `core/src/mainrerun.ts`; GitHub's `run_attempt` and `cache/main-reruns.json` keep it to once per run) and the check FAILs only if the re-run fails too, or the run was not re-run in time. A failure in any real step (build, tests, export, deploy), a run with more jobs than one page (100), or one whose runs cannot be read, FAILs at once with no re-run (#461) |
| P07 | project | no open non-draft PR waiting on the gate > 2 h, counted from when it was opened or last marked ready |
| P08 | project | collaborators equal the config repo's (access-sync); UNKNOWN on the TM's machine once the hub's `live` is over 3 minutes old |
| P09 | project | every PR merged into the default branch in the last 24 h has `review-passed` and not `review-blocked` (bots excepted); clears when the TM labels it `review-passed` after the fact (#417) |

### 8a. The recovery drill (module 20, `core/src/drill.ts`)

Once a week the core breaks one thing and checks that the core heals it, or raises a FIRE, in time. A drill that fails
files one high-priority issue in `tkneeland/claude-hive` ("Recovery drill failed: <fault>"; an open issue of the same
title gets a comment instead, and a gh failure is retried every 10 min while D07 FAILs).

- **Where:** only the machine the hub elected TM for a hive (`live.tm.machineId`), on live state under 3 min old, and only
  after it has been TM for 6 h. The hive setting `"drill": false` in `hive.json` (hub: settings) turns it off.
- **When:** a week after the last drill began (a week after first sight on a new machine), recorded in
  `cache/drill.json` before anything is broken, so restarts never repeat it. One drill at a time (the same file).
- **Which fault:** rotates with the week: kill a child, delete a project checkout, block the hub connection. A fault
  that is not safe now is skipped for the next; if none is, it looks again in 15 min (D07 FAILs after 2 weeks without a drill).
- **Safe:** never while a session pass runs on the machine, the previous tick had a plumbing FAIL (D00-D03, D06, H02,
  M02, M06, P01), or a FIRE is open. A child is killed only after its pid is checked against its command line and when
  it has at most 2 recent starts. A checkout is moved aside, not deleted, and only if it is clean (ignored files too),
  at the remote head, has no stash, no unpushed commit, no linked worktree and no `work/` worktree, its `origin` is the
  project and gh can reach it; the aside goes when the core has cloned it again, or comes back if it has not. The hub is
  blocked for 30 s, under the hub's 3-tick stale limit.
- **Pass/fail:** healed within 4 ticks (checkout: 8) passes. Not healed in that time passes only if the machine raised a
  FIRE for it; otherwise, after the FIRE wait (7 min), it fails. Healing late with no FIRE fails.
- **Called off, not failed:** the daemon was not ticking, or the drill was turned off mid-way. Everything is put back and
  it is retried in a day.

## 9. Sessions and rules

Rules are not files in projects. A session for account `a` in hive `h` runs in the hive's folder (`projects/` and
`work/` under it) with `--plugin-dir <release>/core/plugin` and an appended system prompt built by the session runner:

1. **The hive rules**, `core/plugin/rules/hive.md`, first. They are the same for every hive: what the core does so a
   session never does it, how every session works, tickets and labels, and the developer and triagemaster duties.
2. **This pass:** the account, the hive and its config repo, the role (TM or developer, from `live`), the account's
   max workers, the projects in priority order with each one's ticket-maker mode and its `projects.json` rules (which
   win over the hive rules for that project, except section 1: what the core does), the hive's accounts, and the done command.

A pass ends when claude exits. A worker still running after the session's last turn is waited for, up to the pass's 2 h cap
(`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`; print mode would stop it after 10 min, #687). A pass that ran the done command
and whose log has not grown for 10 min since is ended by the runner, so a forgotten background command does not hold the
account; that counts as a clean end, so unchanged standing work still waits its hour.

The plugin carries what a session loads on demand and what guards it:

- **Skills** `claude-hive:hive-ticket` (build an assigned ticket: claim, worktree, `cd` into it, Atlas, PR. Atlas finds `.atlas/manifest.json` from the current directory upward only, so the skill changes into the worktree first; a project with no tracked manifest is built as plain mode says, #584),
  `claude-hive:hive-review` (the TM's review and the `review-passed` / `review-blocked` mark the merger reads) and
  `claude-hive:hive-triage` (triage, filing bar, ticket-maker modes, assigning by headroom). The rules, the triage
  skill and the call-notes prompt say how a decision block is written for a member who sees nothing else (#595): names
  rather than numbers, what is at stake, the text itself when it asks to approve text (one document a question), and no
  question when nothing changes under the recommended answer.
- **A guard hook** (PreToolUse, `core/src/plugin/guard.ts`, compiled into the release) that refuses AskUserQuestion,
  a PR merge, a push to a default branch, git changes or edits in `projects/` checkouts, and edits to the config
  repo. It is a backstop for the rules, not a security boundary. A PR merge is refused in every form a session can
  write it (#417): `gh … pr merge` anywhere in the command (flags before `pr`, env prefixes, a path to gh, `bash -c`,
  `eval`, `$(…)`, xargs, a merging alias), `gh api` / curl / `Invoke-RestMethod` on `pulls/<n>/merge`,
  `mergePullRequest` and `enablePullRequestAutoMerge`; the `PowerShell` tool is judged like Bash, and an MCP tool
  whose name merges a PR is refused. A guard that throws refuses (exit 2): Claude Code lets a call through on any
  other exit. Check P09 catches a merge the guard missed.

**The member plugin** (`core/plugin-member/`, #496) is a second plugin in the same release, for a member working in their own
Claude Code session. It carries only the `hive-claim` skill (what is available, start on a change, wake handling for a
claimed PR), the `hive-grill-decisions` skill (answer a project's Decisions panel from the terminal, #564), a SessionStart
hook and a PreToolUse hook on Bash and PowerShell that confirms every `hive decide` (`bin/decide-confirm.mjs`, which runs `hive decide-confirm`
of the installed release: one plain `hive decide` makes Claude Code ask the member, quoting the option or recommendation text and
the answer or note file's words; a decide inside a longer command, or in a permission mode where an ask would not stop the
member, or in a hive session, is denied; anything else passes untouched, ahead of any process start. One exception, #642:
in `bypassPermissions` mode the one plain Bash command is allowed without a prompt, with `--unprompted` added so the ticket comment and the settled
log entry (tag `unprompted`) say so; there is no setting for it (ADR 0008). `dontAsk`, `auto`, unknown modes, PowerShell,
hive sessions and anything not one plain command stay refused. Only the hook adds `--unprompted`: a command that arrives with it is
denied in every mode). Words carried only as data pass, here and in the hive plugin's guard (#643, `core/src/plugin/inert.ts`),
in two Bash shapes: one plain `grep`, `egrep`, `fgrep`, `rg` or `git grep`, by that bare name, with listed options only (none
that runs a program); and `cat > file <<'WORD'` (or `>>`), with a single-quoted delimiter and nothing after the terminator line.
Anything else, pipes and every PowerShell call included, is judged as above. The member plugin has no guard hook and none
of the skills above. `hive install` copies it into a local marketplace at `~/.claude-hive/member-marketplace/` (its version
is the release tag) and registers it at user level for each account's Claude config dir (`claude plugin marketplace add`,
`claude plugin install hive-member@hive-members --scope user`);
every upgrade replaces the copy and updates it, so it moves with the release. An upgrade is run by the old release's daemon, which
cannot register a plugin the new release adds, so the daemon also does it at startup for the release it runs, for each account
that lacks it or has an older version (nothing runs when all are current; check A09 shows a machine that still has none, #527). A `claude` that cannot register it is a line
with the command to run, never a failed install or upgrade. The hook runs `hive member-hook`: inside a repo that is a project
of a served hive it prints at most 10 lines (the member's own PRs needing action first, then tickets in development and their
holders, from `hive board --brief`), cached 5 minutes, and says "hub unreachable" rather than nothing; it is silent outside a
hive project, in a hive's own session (`HIVE_SESSION`) and where Claude Hive is not installed.

The runner starts no pass while the rules file is missing or empty or the guard or hook file is missing (the reason
shows as the session's idle reason), and ends a pass (its whole process tree, #636) when the rules change. The project's own `CLAUDE.md` and Atlas
setup load as usual inside each ticket's worktree.

Not carried over from `template/docs/agents/`: everything about per-repo copies (MANIFEST, install PRs, drift), the
watchdog, screens, keepalives, beacons, ntfy topics, status lines, control-panel guards and Discord (round 11: one
channel per hive, through the hub). The debrief is replaced by the installer (#335).

## 10. Upgrades

The release pin is in `hive.json`; every hive a machine serves must pin the same one (otherwise D06 FAILs and nothing
moves). The boot entry starts `~/.claude-hive/current/core/dist/cli.js`, and `current` is a link (a junction on
Windows) to `releases/<tag>/`, so an upgrade never rewrites the boot entry.

The daemon, every tick, compares its own release with the pin. If they differ it waits for running session passes to
end (at most 2 h, a pass's own cap, counted from when the machine first fell behind a pin: a pin that moves again does
not restart the wait, #531), then clones the tag into `releases/<tag>.partial/`, runs `npm ci` and
`npm run build`, checks the build has `dist/cli.js`, the plugin rules and the guard, and that `hive version` runs, then
moves it to `releases/<tag>/` and switches `current` in one rename. It then stops its children and exits with code 75:
launchd and systemd start it again on the new release; on Windows the old daemon starts the new one with
`daemon --after <pid>`. On any failure the link stays on the old release, D06 FAILs with the reason (M05 keeps
failing) and the upgrade is retried after 30 min. A development build (`dev@…`) is never upgraded by itself:
`hive upgrade [<tag>]` does it by hand. A step of the tick that throws (D00) never skips the upgrade or the report: the configs are loaded first, the
other steps run guarded, and an upgrade that throws is a D06 FAIL.

**Automatic releases (#593).** With auto-upgrade on (a hive setting), nobody cuts or pins a release. Every 10 min the hub:

1. **Cuts.** When the newest commit of claude-hive's `main` whose CI finished green changes machine code (`core/` or
   `template/`, not their tests) since the newest release tag, and that tag is at least `rollout.everyHours` (3) old, it
   tags the commit as the next release. Only a hub whose token can push to claude-hive does this; others follow its tags.
   A tag it cannot write is a FIRE.
2. **Tries it on one machine.** It writes `trial` to `hive.json`: `{release, machineId, since}`. That machine runs the
   trial's release instead of the pin (M05 and H04 compare with it); the others stay on the pin. It picks a reporting
   machine that serves only this hive: one on the pin first, then not the one the last release stopped on, then not the
   triagemaster's. `runningSince` is when the hub first
   saw it report the release.
3. **Moves the pin** once the machine has run it for `rollout.healthyMinutes` (30) with nothing newly failing, and has
   itself reported at the end of that time. A check counts when it broke after the trial began (`baseline`, kept when a
   trial starts over) and no other reporting machine has it too; one that only just recovered holds the pin back. M07 (a
   busy machine) never counts.
4. **Or stops**: a check that fails there for `healthyMinutes`, or a machine not there after `rollout.limitHours` (4). The
   trial gets `stopped: <why>`, a FIRE says so, the machine goes back to the pin and the others never move. The next
   release starts a new trial and clears the FIRE. A machine that goes silent is a FIRE too, but the trial starts over when it
   reports again: from the hub, asleep and broken look the same.

Releases up to v2.0.0-alpha.20 do not know `trial`, so from those the pin moves for every machine at once; so it does when
every machine serves another hive too. Turning auto-upgrade off ends the trial, and a change a member makes to the pin or the switch during a run wins over it.
A machine that only waits for its running passes to end before it moves passes M05 for those 2 h. The three numbers and
the trial's state are on the hub's Settings page.

## 11. Cutover

Remnants (any one blocks the daemon and FAILs M03):
- processes or screens whose command or name matches `hive-` from `~/.claude/hive/` or any `tools/agents/` checkout;
- launchd agents `local.hive-*`, `com.example.hive*`; systemd units `hive-*`; scheduled tasks `hive AT *`;
- files: `~/.claude/hive/` (whole tree), `~/.claude/hive-*.command`, crontab lines mentioning `tools/agents`;
- in project repos: `tools/agents/`, `hive.conf`, `docs/agents/hive*.md` (after that project's removal PR).

`hive cutover` lists them, stops the processes, removes the entries and moves `~/.claude/hive/` to
`~/.claude-hive/old-system-<date>.tar.gz` (kept 30 days, never read). It then re-scans and refuses to finish if
anything remains. Before cutover day the old system gets one last release with a kill switch
(`tools/agents/hive-old-system-off.sh`): its watchdogs and session loops stop for good once
`~/.claude-hive/old-system-off` exists (`hive install` writes it, unless `--keep-old-system`) or the claude-hive repo has
the tag `old-system-off` (looked up at most every 10 min), so a machine nobody touches stops too. The watchdog then
stops every `hive-*` screen and removes the old launchd agents, systemd units or scheduled tasks from the login.

Order on cutover day: tag `old-system-off`; on each machine `hive install` (runs `hive cutover` first); merge each
project's removal PR; rename `tkneeland/studio` to `tkneeland/sqlmonkey-hive` and convert its files to section 4;
move company files to `tkneeland/sqlmonkeystudios`.

## 12. Tests and gates

- Every module has vitest unit tests with the fake `Io`. Every check in section 8 has a PASS and a FAIL test, and an
  UNKNOWN test where its input can be missing.
- Every lesson in the audit's lessons ledger that still applies is a test, named after the incident.
- `core/test/e2e/` runs the daemon against a throwaway test hive (`tkneeland/hive-test-config` and
  `tkneeland/hive-test-project`, private) on the machine running it; CI runs everything except e2e.
- A module's issue is done when its tests pass in CI and the checks it owns PASS on the test hive.
- Cutover happens only when every check PASSes on the test hive on macOS and Windows for 24 h, and the drill passes.
