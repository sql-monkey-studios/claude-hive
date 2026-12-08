# The hive hub: build slices

Each slice is usable on its own and ends with a review. Slice 0 and slice 1 need one author; from slice 2 on the work splits
across agents. Spec: [PRD.md](PRD.md).

## 0. Pace replaces day/night (claude-hive, prerequisite)

Remove day/night mode from the hive scripts, rules, status line, installer text and tests, replacing it with pace as decided
in the follow-up. Done when: no `NIGHT_*`, `DAY_AGENTS`, `day-until` or `AT·day|night` is left, `tests/all.sh` passes, and
upgrading an existing install keeps working (old account confs with `NIGHT_START`/`NIGHT_END` are ignored, not an error).

## 1. Hub skeleton and one read-only dashboard

`hub/` with the TypeScript server, SQLite, a React front end and GitHub login checked against the account roster. One
project tab showing: the triagemaster, AT/MT per account, usage and pace; tickets in flight; fires and the outbox stream.
The data comes from GitHub plus the project's private ntfy channel. Deployed to Fly.io. Done when: all three members can log
in from a laptop and a phone and see one game's live state.

## 2. The voice

A voice runner on members' machines (Claude Code under the host's login) that connects out to the hub over a websocket and
streams replies into one shared chat panel. It is given the speaker's open tab and read tools over the hub's state, and can
file tickets. Memory is stored on the hub. Host selection by weekly headroom from the usage beacons, with handoff. Queue
plus a "the hive is asleep" state when no host is live. Done when: anyone can ask "what's in flight?" and get a streamed
answer in a few seconds, and closing the host's laptop moves the voice to another machine.

## 3. Multi-project tabs

The hub config lists every project. A tab per game plus the Studio tab, and one chat panel across them. Done when: every
SQL Monkey Studios game appears with its own dashboard, and the voice resolves "this game" from the open tab.

## 3b. One roster, opt-out toggle and priority stack

The hub reads the studio roster from the `studio` repo (falling back to the union of the game repos' rosters), shows an
on/off toggle per account and a reorderable project stack, and commits changes to `studio/hive/`. Done when: switching an
account off or reordering the stack in the app lands as a commit in `studio` and shows in the stream. The scripts honouring
it is the derelict epic.

## 4. Control listener and buttons

A zero-token `hive-control.sh`, run by the voice runner for allowlisted commands from the hub over its authenticated socket,
running the matching script: ticket-maker on/off (AT/MT was dropped: the roster's in/out switch from 3b decides whether an
account works on its own). Buttons in each tab, with
every press announced in the shared stream and queued when the machine is offline. Done when: flipping the ticket-maker
from the app changes `$HIVE_STATE/ticketmaker` on the right machine and the stream shows who did it. (Since replaced: the ticket-maker is a
per-game studio mode, `hive/ticket-maker.conf`, set in the hub's Ticket-maker panel.)

## 5. The remaining panels

PRs (review-passed, review-blocked, awaiting merge); one Decisions panel per project listing its open
`ready-for-human` issues and the `needs-triage` reports filed from Discord intake (#380). A member answers or approves
from the panel: the hub comments on the issue (its shared token posts it, the body names the signed-in member) and
relabels it `ready-for-agent`, removing `ready-for-human` and `needs-triage`; declining closes it as not planned. The old
decisions issue (`DECISIONS_ISSUE`) is no longer read; incoming
Discord reports; history; the Roadmap panel per game; the Studio tab backed by the `studio` repo. Plus the
sensitive-identifier scrubber on everything the hub stores.

## 6. Phone polish and push

Phone layout pass, and push notifications for fires.

## 7. Retire the Discord dev channel

The app is where the team talks to the hive. Remove the dev-channel rules and the failover that watched it (the voice's own
handoff replaces it); keep the public report channels.
