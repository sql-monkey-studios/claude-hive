# Debrief: autonomous triage (AT mode)

**Agent instruction:** if you are a developer's Claude (not the triagemaster's) and your human has not yet confirmed they read this, show them the "For your human" section at the start of the session, in plain words. Then do the "Adopt it" checklist. Full rules: [autotriage.md](autotriage.md).

## For your human

**What changed.** The team's autonomous triage setup now lives in the repo (`tools/agents/`), so every account can use it. In AT mode your Claude watches GitHub, keeps a few worker agents busy on your tickets, and merges your green PRs on its own. It runs a fixed number of workers: `DAY_AGENTS` by day (3 by default) and `NIGHT_AGENTS` at night (2), never more. Past 70% of the 5-hour window it runs one at a time, and past 90% it starts none until the window resets. It stops dispatching at `HANDOFF_WEEKLY_USED` (85%) of your weekly limit, except in the last `RESET_GRACE_HOURS` (24) before the weekly reset, when it spends what is left.

**Your settings** live in `tools/agents/accounts/<your-handle>.conf`. Edit it and commit it like any file:
- `TZ`: your timezone. Day/night and every printed time follow it.
- `NIGHT_START` / `NIGHT_END`: night hours (default 20 to 9).
- `AUTO_FILE`: `0` = your Claude asks for tickets instead of filing them. Set `1` only if the team agrees.
- `MIN_WEEKLY_REMAINING_FOR_TICKETS`: your account gets no new tickets when its remaining weekly percent is at or below this (use 50 for a reserve account).
- `SUCCESSION_RANK`: who stands in as triagemaster when the current one runs low (2 is next, then 3).

**What your Claude does on its own:** starts workers on tickets assigned to you, ships and merges your PRs, keeps your usage beacon on the beacon issue (`BEACON_ISSUE` in `autotriage.conf`) current, and shows the status line. **What it won't do:** file tickets itself (unless `AUTO_FILE=1`), or merge a `conflict-risk` PR. Those are for the triagemaster, which is the rank-1 account or, when that account is low on weekly budget, the next account in rank (it posts `[TRIAGEMASTER] ...` on the beacon issue).

**Quality gates.** Every ticket is built through Atlas (`/atlas-implement`, with `/atlas-plan` first for risky or p1 tickets). Before any PR merges, including yours, a reviewer agent checks it against repo standards, the ticket, and for correctness bugs. A confirmed bug or spec miss blocks the merge (label `review-blocked`) until your Claude fixes it. Style notes are advisory. Bugs it spots elsewhere become new tickets automatically.

**Requesting tickets.** Ask the triagemaster, or comment on the beacon issue with what you need. Before asking, your Claude runs `tools/agents/at-dupe-check.sh "<keywords>"` so you do not request something that exists.

**Switching modes.** Tell your Claude "MT mode" to make it act only when asked, or "AT mode" to switch back (`bash tools/agents/at-mode.sh MT` or `AT`). "Day mode for 3 hours" runs `at-mode.sh day 3` and overrides night.

**The status line.**
```
Sonnet 5.5 · 5h 42% (r 3:10p) · 7d 61% (r Tue 9a) · AT·night
agents 2/1-2 · ready me 3 / bob-dev 4 · PRs 2 · last merge #781 12m ago · tm alice-dev
  #779 Edge arrows for fighters knocked off screen
```
Line 1 is the model, 5-hour and 7-day usage with reset times, and the mode. Line 2 is running agents versus the target, ready tickets per account, open PRs, last merge, and the triagemaster. Each further line is a running agent.

## Adopt it (for your Claude)

1. `git pull` the main branch so `tools/agents/` and your `accounts/<handle>.conf` exist (copy `accounts/example-dev.conf` to `accounts/<handle>.conf` if it does not). Ask your human to confirm the `TZ` and `AUTO_FILE` values and commit any change.
2. Point the status line at the script, in your Claude settings (`~/.claude/settings.json`, `statusLine` command): `AT_ACCOUNT=<handle> bash <repo>/tools/agents/statusline.sh`. It also writes your usage beacon.
3. Check it: `AT_ACCOUNT=<handle> bash tools/agents/at-mode.sh` prints `AT·day` or `AT·night`.
4. Start the watchers in `screen`, each with `AT_ACCOUNT=<handle>`: `at-triage-watch.sh` (exits with one line when you must act; restart after each wake) and `at-automerge.sh` (merges green PRs, leaves `conflict-risk` and `review-blocked` ones alone). To run the whole background session instead, use `at-keepalive.sh` (see `tools/agents/README.md`).
5. Use `at-ship.sh <issue> "<title>" "<body>"` to ship and `at-dupe-check.sh` before any ticket request.
6. If you share a machine with another account, always set `AT_ACCOUNT` explicitly; state is kept per repo and handle under `~/.claude/at/<repo>/<handle>/`.
7. Tell your human it is on, and how to say "MT mode".
