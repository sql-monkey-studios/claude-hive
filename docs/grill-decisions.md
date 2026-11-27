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
     studio-specific goes into claude-hive. Known leak: the default `STUDIO_OWNERS` in `hub/src/shared/types.ts`
     belongs in the studio repo. (#127)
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
