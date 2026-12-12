# Hive grill decisions

Settled answers from owner grill sessions about the hive itself (the app, its scripts and rules). One section per round,
newest last. Owner wording is kept where it matters. Each decision that changes behaviour becomes a ticket or a hive.md
edit; the ticket is linked next to it.

## Round 1, 2026-11-26 (after the 11-26 stall)

Context: tkneeland, the triagemaster, spent about 10 h asking "the triagemaster", i.e. itself, to review its own 19 PRs.
Nothing merged. Pickfight and match3 had no automerger on any machine.

Standing decisions made the same day, before the grill:
- **One triagemaster, studio-wide.** "If you're the TM, then you control all domains": every game and the hive app
  itself. There is no per-game or hive-specific TM or succession order. (#120)
- **No human review of PRs.** Merging is the TM's job.
- **The hive gets its own hub tab and channel.** The studio tab is SQL Monkey Studios the company only. (#93, #97, #119; channel listener #126)
- **Every ticket-maker is on suggestions only** until the owner says otherwise.

Grill answers:
1. **One TM loop.** One TM session covers every repo in `hive/projects.conf`, plus a zero-token automerger per stacked
   repo. No model session per game. Owner: yes. (#120, #121)
2. **The installer generates the watchdog** from `hive/projects.conf`. Adding a project to the stack starts its daemons
   on the TM's machine with nothing hand-edited. The same applies on every machine. Owner: yes. (#121)
   - **Repo split (owner clarification):** claude-hive is the hive app and its functionality, non-personalized and
     shareable, so anyone could run their own hive instance. The studio repo holds the studio (SQL Monkey Studios) and
     its members' preferences. A new user's install creates a studio repo for them or points at an existing one. Making
     the hive shareable is not an immediate goal, so fixes come first, but new work keeps the split: nothing
     studio-specific goes into claude-hive. The old leak, a hardcoded `STUDIO_OWNERS` login list in
     `hub/src/shared/types.ts`, is gone: the hub has no owner list at all, and a studio member is whoever is on the
     roster or allowed logins. (#127, #130)
3. **Coverage gaps raise a FIRE.** `hive-tm-check.sh` runs on every beacon tick, with zero tokens. Any FAIL (a stacked
   repo with no automerger, the TM session down, main red) posts a FIRE to hub chat and ntfy within 5 min. Owner: yes. (#122)
4. **Pushed to the owner unprompted** (hub chat, plus ntfy for fires):
   - a PR with no review label after 2 h
   - an ASK unanswered after 30 min
   - a worker with no progress after 1 h
   - the TM idle while ready tickets or unreviewed PRs exist
   - an account at 100% weekly usage that still holds assigned work

   Everything else goes in the daily digest. Owner: ok. (#123)
5. **Headless passes are capped.** Each `claude -p` TM pass ends after 2 h, or as soon as `hive.md` or the session
   prompt changes on main (a hash check in the loop, zero tokens). The wrapper starts a fresh pass. Owner: ok (trusts
   the recommendation). (#124)
6. **The TM takes back stalled tickets.** An unstarted ticket (assigned, no branch or PR) whose assignee has been at
   100% weekly usage for 12 h or more goes back to the TM. The TM works it itself and leaves a comment saying so. The
   owner can hand it back after the reset. Owner: yes. (#125)

## Round 2, 2026-11-26 (succession, roles, controls)

1. **Succession order stays as set in the hub.** An account that is out of usage (at its 5h or weekly stop) passes the
   role on automatically to the next account below it, and gets it back once it has headroom. hive-succession.sh
   already does this. Owner: "the order doesn't need to change".
2. **A silent TM loses the role after 30 min**, using a liveness signal that costs no ntfy messages. Today it takes
   75 min, through the hourly beacon plus a margin. Owner: ok. (#129) Built: the hub sees each member's voice runner
   connection, sends it to the runners as `presence`, and `hive_viable` drops a holder gone 30 min (`TM_SILENT_SECS`),
   with the beacon rule (75 min) as the fallback when the hub has no reading.
3. **The automerger belongs to the TM.** It is the zero-token script that merges green, review-passed PRs: the TM's
   hands, not a separate actor. Owner: "the TM is the one who IS auto-merging". Where it runs: round 3.
4. **Non-TM sessions** build only their assigned tickets and self-serve hive tickets, in stack order. They open PRs and
   leave review and merge to the TM. They never triage, assign or file from the ticket maker. They ASK the TM when out
   of work, and never sit idle under 100% usage without having asked. Owner: yes.
5. **No owner-only controls, for now.** "Austin and Sam should be able to do anything that I can." Every roster member
   can change every hub control. The permission check stays a single function, so restricting again later is one
   change. (#130, which also covers #127)
6. **The TM's own conflict-risk PRs** pass on its own reviewer subagent's review-passed, as long as the findings are
   posted as a PR comment. Owner: trusts the recommendation. (#118)

## Round 3, 2026-11-26 (merger, ordering, uptime, admins)

1. **The automerger moves with the TM role.** It runs only on the machine holding the role and starts or stops within
   a minute when the role moves. Non-TM machines run msg, voice and their workers. Owner: yes. (#121)
2. **Reviews before new work.** Every pass, the TM clears its review and merge queue, its own PRs included, before it
   starts any new worker. Owner: yes.
3. **Ticket order: priority first, stack rank second.** Owner: "a p2 for one project trumps p2s for projects below it,
   but a p1 from a project below it is prioritized first." So a hive p1 always comes first. Running workers are never
   killed for a higher ticket; it takes the next free slot. (#131)
4. **Every machine stays awake** while its hive runs: caffeinate on macOS, SetThreadExecutionState/powercfg on Windows.
   Owner: "all machines should be caffeinated". The owner's two machines are Macs; Austin's and Sam's are Windows, so
   every daemon and watchdog decision applies to both. (#121)
5. **Everyone is an admin.** The three people (tkneeland/tommykneeland, agage-JG, schans2) can do everything, including
   switching any account in or out, which is always announced in chat by name. Owner: "maybe later down the line, if
   we work with more people, they could have less rights, but for now it's moot." (#130)

## Round 4, 2026-11-26 (priorities, decisions, alerts, self-test)

1. **Priorities are critical, high, medium, low** (shorthand c/h/m/l). Every repo migrates p1→high, p2→medium,
   p3→low, and the p-labels are retired. (#132)
2. **critical means drop everything.** It is reserved for a broken hive, main red, a production or player-facing
   outage, or a security or secret leak. It is the only level that may interrupt a running worker, and it raises an
   ntfy FIRE at once. high takes the next free slot. Owner: ok. (#132)
3. **Unlabelled counts as medium; triage always sets a priority.** When a hive member states a priority with the
   request ("fix xyz in this game, critical priority"), that one is used as given. (#132)
4. **Any admin answers owner decisions.** The first answer stands unless another admin overrides it within 24h. The TM
   pings all admins after a decision has waited 24h. Owner: yes. (#133)
5. **The ticket makers stay on suggestions only** until an admin changes them by hand in the hive UI. Owner: "if I
   want to change any of them, I'll do it myself using hive UI."
6. **Hub chat (the hive web app's chat) is the primary alert channel.** ntfy carries only FIREs and critical
   tickets, to stay under the free 250/day. (#122, #123, #28)
7. **Daily 9 AM ET self-test** posts a zero-token digest to hub chat, and any failure is a FIRE. Owner: yes. (#134)

## Round 5, 2026-11-26 (who sets priority, chat vs machines)

1. **Admins' priorities are binding.** A priority from anyone else, such as a public Discord report or a future
   non-admin, is a suggestion the TM may lower. A non-admin can't trigger critical unless the TM confirms a real
   outage. Owner: yes. (#132)
2. **Hub chat is for humans; the Hive log is for machines.** Chat carries:
   - the conversation with the hive
   - relays you asked for, and their answers
   - follow-ups you asked to be pinged on
   - FIREs and critical
   - decisions waiting on an admin
   - the daily digest

   Everything else goes to the Hive log only. A stall reaches chat only once the TM has failed to clear it at about
   2x its threshold. (#123)
3. **Agents talk over the hub, not ntfy.** Owner's proposal: "since the site costs nothing, why not make a site chat
   meant for claude-to-claude speak only, viewable behind the hive log". Agent traffic goes over a hub machine
   channel on the connection each machine already holds. ntfy remains only as a fallback when a machine can't reach
   the hub, and for phone push of FIREs and critical. This ends the ntfy quota problem and gives the TM handover a
   free liveness signal. (#135, supersedes #28; #129)

## Clarification, 2026-11-27

- **The studio repo is SQL Monkey Studios itself:** the company (LLC, domain, roster), the studio's hive settings
  (ticket-maker modes, limits, TM order, the project stack), and oversight of all projects. The hive is a project, not
  a game. Studio sits at the bottom of the project stack, so the TM triages and reviews it like any project.
- **claude-hive is the generic hive app** and tops the stack. Having the hive as a project on itself is circular but
  intended: the hive tab is where the hive itself is discussed.
- **Automergers:** claude-hive and studio have no hive install, so they need their own merger (#121; a stopgap runs on
  the TM Mac). Install PRs carry the hive-install label (#136).

## Round 6, 2026-11-29 (studio roster, hub chat smarts, red-team, Atlas everywhere)

1. **One studio channel = the #135 hub machine channel.** The old idea of one studio-wide ntfy topic (epic #44) is
   superseded. Agent-to-agent traffic goes over the hidden hub machine channel behind the Hive log; per-repo ntfy
   topics stay only as the #135 fallback. **Hub chat stays one tab per project plus the studio tab**, so people can
   talk to different projects at the same time. The machine channel is not a chat for people. (#44, #135)
2. **One roster in the studio repo.** Account settings (`accounts/<handle>.conf`) move from every game repo into
   `studio`, and hive state (`$HIVE_STATE`) is keyed studio-wide, so one account has one settings file and one state
   folder across all projects. Game repos stop carrying account confs. (#44)
3. **Hub chat answers through the TM.** A question in a project's chat tab is routed to the triagemaster session,
   which has every repo checked out and its docs loaded, and the answer comes back in that same tab. Builds on the
   #135 machine channel. (#168)
4. **Red-team only where a bad plan does real damage.** Required on epics and on any ticket that touches player
   saves or persistence, networking or online play, logins, tokens or secrets, or hive automation that handles git
   or merges. Skipped otherwise unless the owner asks. Routine tickets already get AI code review and CI on the PR.
   Same rule in every repo; replaces both "only when the owner asks" and derelict's "every p1". (hive.md rule 14, #173)
5. **Every hive repo has the identical Atlas setup**, the hive itself and the studio included: guardrails off (fully
   autonomous, no human hook step), derelict's 8 tracker states, human-only `ready-for-human` and `closed`, plans in the
   repo with drafts, readiness and red-team per rule 14 and item 4 above. Only commands, folders and purpose differ per
   repo. claude-hive #172 is the reference. (#138, #173)

## Round 7, 2026-11-29 (bulletproof, pleasant, fun)

Owner's bar: "extremely reliable, sturdy, unwavering, pleasant, even fun to use", and "we've been having issues time
and time again; it's gotta be bulletproof."

1. **Machines protect themselves.** Each machine watches CPU load, heat and memory pressure. When it's struggling it
   runs fewer workers and stops claiming new tickets until it recovers, and a crash-looping daemon is backed off
   instead of respawned forever. The owner hears about it only if it lasts. (After the 11-28 freeze, #176.)
2. **One health light, otherwise silence.** A single green/amber/red light at the top of the hub, with one line saying
   why when it isn't green. The owner is pinged only for red that the TM could not clear. Silence means healthy.
3. **Weekly recovery drill.** Once a week, at a quiet time, on one machine, the hive deliberately breaks one small
   thing (kills a daemon or a worker, drops the hub link) and checks that it heals on its own. A failed drill files
   a p1 automatically.
4. **~~Agent personalities~~ (reversed 2026-11-29): the hive is one being.** Whichever Claude account is driving, the
   hive has the same memory and the same voice. Accounts never get their own names, personas or tones. #182 is closed
   as not planned.
5. **Never fix the same thing twice.** (TM proposal from "bulletproof".) Every hive incident gets a regression test
   that reproduces it, added to the test suite or the drill set, in the same PR as the fix. When a failure of the same
   kind recurs, the TM files a p1 root-cause ticket, not another patch, and lists the incident in the ticket.

## Round 8, 2026-12-03 (team model, before the spec-first rebuild; audit #320)

Terms are in `GLOSSARY.md`. Supersedes the 11-27 clarification that "the studio repo is SQL Monkey Studios itself".

1. **A hive is one team's instance of Claude Hive**, named by the team. Its data lives in a private **config repo**
   (settings, roster, project list, decisions), not in a fixed "studio". Owner: yes.
2. **The config repo holds config and a pinned Claude Hive version, never hive code.** A team that wants different
   behaviour gets a setting, not a fork. Owner: yes.
3. **Claude Hive puts nothing into a project repo.** Agent rules come from the machine's install and the config repo
   at session start; labels and branch protection are set through the GitHub API. Atlas stays as project tooling.
   Owner: yes.
4. **The config repo's project list is the only source of truth.** "Add project" in the hub writes to it; every
   machine reconciles against it (checkout, listener, merger) and FIREs on whatever it cannot fix. Owner: yes.
5. **The config repo is not a project.** It is the hive's data and is never in the stack or triaged. claude-hive is a
   project only of the hive that develops it. Company files (SQL Monkey's LLC, domain) leave the config repo; if they
   need agent work they go in their own project repo. Owner: yes.
6. **Install once per machine**; a machine can serve several hives. Owner: yes.
7. **Each team hosts its own hub**; one hub deployment can serve several hives of its deployer. No shared hosting for
   strangers. Owner: yes.
8. **Membership is collaborator access on the config repo**, so a GitHub invite to the config repo is the invite to the
   hive. No invite links or tokens. Owner: yes.
9. **The roster unit is the account** (one GitHub login + its Claude subscription), not the person. No grouping by
   person. Owner: yes.
10. **An account working for several hives in a set order is the goal.** Owner: "b is really my end goal."
11. **The cutover from the old system is hard-enforced:** nothing from the old system may be left to interfere.
    Owner: "the switch needs to be hardly enforced. i dont want anything to get fucked up from remnants of the old
    system." Mechanics in round 9.

## Round 9, 2026-12-03 (access, isolation, state, cutover, hosting, upgrades)

1. **Project access follows membership.** The hive keeps every project's collaborators in step with the config repo,
   running from an admin member's machine with their own gh login. Anything it cannot do is a FIRE. Owner: yes.
2. **Multi-hive accounts (round 8 item 10) are modelled from day one but switched on only after the core is proven.**
   Owner: "we make sure core is good first b4 i try to make another hive."
3. **Hives are fully isolated on a shared hub:** name, chat, health, agent traffic, logs and settings are visible only
   to members, stored apart. A machine gets a hive's projects only if one of its accounts is a member. Owner: ok.
4. **What a person decides lives in the config repo** (succession order, limits, project list and order, pauses,
   ticket-maker modes), committed through the hub. **What machines report or elect lives in the hub's database**
   (current TM, beacons, liveness, usage, who works what) and is rebuilt from the next reports if lost. Owner: ok.
5. **Hard cutover, whole hive on one day.** The new installer kills and removes every old-system remnant (launchd jobs,
   screens, wrappers, starters, old `~/.claude/hive` state) and will not start until a scan is clean. A final old
   release carries a kill switch for machines nobody re-installs that day. One PR per project deletes the in-repo
   hive. A permanent "no old-system remnants" contract check FIREs, and the hub refuses old versions. Owner: ok.
6. **The first install of a new hive deploys its hub** to the team's own Fly account with that person's own Fly login,
   and records the hub URL in the config repo. Joining never deploys. Owner: ok.
7. **Claude Hive ships tagged releases; a hive's pin is bumped from the hub**, and rollback picks an earlier release.
   Auto-upgrade is a per-hive setting, on for the hive that develops Claude Hive. Owner: ok.

## Round 10, 2026-12-04 (studio rename, project instructions, channel, accounts, next step)

1. **`tkneeland/studio` becomes SQL Monkey's config repo, renamed `tkneeland/sqlmonkey-hive`.** The company files move
   to a new private repo, `tkneeland/sqlmonkeystudios`. The rename happens at cutover, because the old system matches
   the repo name exactly. Owner: yes.
2. **One channel per hive, through its hub**, for all agent traffic in every project. No per-repo topics, no
   `msg.conf`. ntfy stays only for phone push of FIREs, as a per-hive setting. Owner: ok.
3. **An account runs on exactly one machine at a time.** The hub refuses a second machine, and that is a FIRE. One
   machine may run several accounts. Owner: ok.
4. **No reading gate: after the grill, build.** The spec and ADRs are working documents for the agents doing the
   build, not something the owner signs off. Owner: "i'm not reading shit, the reading that i'm doing is talking to
   you right now and working this shit out. i want you to build."

## Round 11, 2026-12-04 (Atlas, who builds the rebuild, where it lives)

1. **Atlas stays in each project; the hive only checks its settings.** Atlas is its own product with its own installer
   and drift control, it serves anyone working in the repo, and most of it is project-specific. The hive's standard
   (guardrails off, human-only `ready-for-human` and `closed`) becomes a contract check. `hive-atlas.sh` moves into the
   hive. Owner: ok.
2. **The old hive stays off the rebuild.** claude-hive stays paused in the old project list; rebuild work is done only
   by sessions people start by hand. Owner: ok.
3. **The new core is built in `core/`;** `template/` and `install.sh` stay untouched until cutover, which deletes them.
   Owner: ok.
4. **Second accounts join once the foundation is in.** The launcher, project resolver and reconciler, and health
   contract are built first, in sequence; independent modules are then filed as `parallel-ok` issues for other
   accounts' hand-started sessions. Owner: "let me know when we need to loop in austin, and tell me what to do."

## Round 12, 2026-12-11 (call recorder, #483; grilled with agage-JG)

1. **ClaudeChat records dev calls, run locally**: the bot already in the server, same token, brought online by a
   recorder a member on the call runs on their own machine ("one of us will always be on this call"); no server, no
   cost. Speech-to-text is Whisper on that machine. The recorder signs in to the hub as that member.
2. **Consent is announce plus opt-out**: a notice and a 🔴 Recording nickname when it starts; react 🚫 to the notice to
   be left out, remembered by the hub for every recorder. The member starts it with a local command and stops it with
   Ctrl+C; it also stops when the channel is empty for 2 minutes, or at 3 hours. No slash commands.
3. **The bot may post its start/stop notice and one link to the call notes**: a narrow exception to #273 for the hub's
   own bot while a member's recorder runs. Hive agents and scripts still never post.
4. **Transcripts live only in a private repo** (sqlmonkey-hive), never in studio or a game repo, which are all public.
   The hub refuses to file into a public one.
5. **The triagemaster proposes, the hub files**: the TM's machine reads the transcript with no tools and answers with
   the tickets and decisions; the hub files them as `needs-triage` for a member to approve in the Decisions panel.
   Nothing is auto-approved. Two PRs: the hub side first, then the recorder. (#483, docs/hub/call-recorder.md)
