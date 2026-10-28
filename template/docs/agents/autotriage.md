# Autonomous triage (AT mode)

Team-owned and authoritative for AT mode, the triagemaster role and per-account settings, once the team has edited it.
Project settings are in `autotriage.conf` at the repo root. Scripts are in `tools/agents/` (one line each in its README).
Per-account settings are in `tools/agents/accounts/<handle>.conf`, chosen by env `AT_ACCOUNT`, else `gh api user -q .login`.
Ticket-assignment mechanics (claim, label, transition) stay in `docs/agents/issue-tracker.md`.

## Glossary

- **AT mode / MT mode.** AT: the agent triages, files, assigns, dispatches and merges on its own. MT: it acts only when its human asks. Stored in `$AT_STATE/at-mode`; `at-mode.sh` prints it and switches it. `$AT_STATE` is `~/.claude/at/<repo>/<handle>/`.
- **Day / night mode.** Day is `NIGHT_END` to `NIGHT_START` o'clock in the account's `TZ`; night is the rest. **Day override:** when the owner asks for speed at night, `$AT_STATE/day-until` holds an epoch and the account runs as day until then (`at-mode.sh day <hours>`).
- **Triagemaster.** The one account whose agent auto-files tickets, orders conflict-risk tickets and merges them. The account with `SUCCESSION_RANK=1`, unless succession has passed it on.
- **Conflict-risk ticket.** A ticket labelled `conflict-risk`; see rule 6.
- **Fire.** An event that interrupts the owner immediately (outbox, and Discord when `DISCORD=1`). Everything else waits for the digest.
- **Daily digest.** The `DIGEST_HOUR` message of owner decisions (read from issue `DECISIONS_ISSUE`) and blockers, sent to the outbox, and to Discord when `DISCORD=1`.
- **Outbox.** `$AT_STATE/outbox.log`. The AT session appends one tagged line per event (`FIRE`, `DIGEST`, `DONE`, `FILED`) with `at-notify.sh`; the main terminal runs `at-outbox-wait.sh` and relays new lines to the owner.
- **Ticket-maker / merger / reviewer.** Helper agents run by the AT session that do not count toward the worker target. The ticket-maker files tickets, the merger ships green PRs, and the reviewer reviews every PR before merge.
- **Dry.** The ticket-maker found nothing that clears the filing bar this run.
- **Usage beacon.** Each account's comment on issue `BEACON_ISSUE` with its 5-hour and 7-day usage and reset times, refreshed by `statusline.sh` every 15 minutes.

## Rules

1. **On by default.** AT is on until the owner turns it off. In MT, act only when asked.
2. **Agents.** Each mode has one worker target, which is both the goal and the cap: run exactly that many workers while ready tickets exist, never more, and fewer only when nothing is ready. Day `DAY_AGENTS` (default 3), night `NIGHT_AGENTS` (default 2, cheapest capable worker model). **5-hour throttle:** at or above `FIVE_H_SLOW_USED` (70%) of the 5-hour window, start nothing while any worker runs; once all have finished, start one at a time. At or above `FIVE_H_STOP_USED` (90%), start none until the window resets. Running workers always finish. The weekly stop (rule 3) sets the target to 0. `at_worker_target` in `at-env.sh` computes this. Helpers (ticket-maker, merger, reviewer) do not count toward the target; run at most one of each. The target counts every worker on the account, including any the main terminal starts. Note idle time in the digest.
3. **Budget.** Do not dispatch when weekly use is at or above `HANDOFF_WEEKLY_USED` (default 85%), except in the `RESET_GRACE_HOURS` (default 24h) before that account's weekly reset, when you spend the remaining budget. `at_budget_ok` in `at-env.sh` encodes this.
4. **Filing.** Only the triagemaster auto-files tickets, and every filing runs `tools/agents/at-dupe-check.sh "<keywords>"` first (exit 1 = review the hits, do not file a duplicate). Other accounts request tickets manually unless their conf sets `AUTO_FILE=1`.
5. **Assignment.** Assign by weekly headroom (see "Usage beacon and assignment by headroom" below). Never assign to an account whose remaining weekly (100 minus 7d%) is at or below its `MIN_WEEKLY_REMAINING_FOR_TICKETS`.
6. **Conflict-risk tickets.** Label `conflict-risk` when the ticket edits (not just appends to) a file in `HOT_FILES`, or a file another open ticket lists under **Touches**. Only appending to a hot file does not count. Only the triagemaster files, assigns and orders them, with one in flight across all devs, and only the triagemaster merges them (`at-automerge.sh` and `at-ship.sh` enforce the merge half).
7. **Succession.** When the triagemaster has used `HANDOFF_WEEKLY_USED` of its weekly (outside the `RESET_GRACE_HOURS` before its reset), the role passes to the next `SUCCESSION_RANK` with a fresh beacon (under `BEACON_FRESH_HOURS`, default 6h, old) and under `HANDOFF_WEEKLY_USED` used. The new holder posts `[TRIAGEMASTER] <handle> until <reset ISO>` on `BEACON_ISSUE` (`at-succession.sh --post` does this). The role returns automatically at the original holder's reset. The stand-in has full powers.
8. **Session shape.** AT runs in a separate background Claude session (in `screen`, kept alive by `at-keepalive.sh`); the main terminal is a control panel. A usage limit never ends AT work: the keepalive nudges a parked session, and `at-resume.sh` (every 10 min) restarts work run from anywhere else. If a subagent dies on a limit while the session is alive, retry it at once (the error can be transient) and, if it really is limited, schedule a one-shot resume at the reset time; never leave it for the owner. On request, or when the owner returns after 2h+ away, give a status: tickets created and completed since the last status, with time estimates from the median claim-to-merge time by priority. The daily digest goes to the outbox (and Discord when `DISCORD=1`); the owner may reply anywhere.
9. **Fires** (immediate, outbox plus Discord when enabled): main red for 30 minutes or more; every dev's agent blocked; a secret or security issue; weekly at or above `HANDOFF_WEEKLY_USED` with more than `RESET_GRACE_HOURS` until reset; the AT session crashed. Everything else waits for the digest.
10. **Status line.** Line 1: `<model> · 5h N% (r <time>) · 7d N% (r <day time>) · AT·night`. Line 2: agents / ready / PRs / last merge / triagemaster. Then one line per running agent: `#N title`.
11. **Filing bar and dry.** Every auto-filed ticket names its source: a documented gap (a planning or launch doc), owner or user feedback, a bug with evidence (CI, logs, telemetry, a reviewer finding), or a clear extension of a `FEATURE_DOC` entry (when set). It also passes `at-dupe-check.sh`. **Never contradict a settled decision:** before filing, check the ticket against the project's domain glossary, feature inventory and ADRs. A ticket that would replace or bypass behaviour they record as decided is not filed; at most it goes on the owner's decision list. File only what clears that bar; zero is fine. When nothing does, report `dry: <reason>` and don't re-run the ticket-maker until something changes (a merge, new feedback, a doc edit) or 24h pass. **Stay productive:** if the ticket-maker is dry on most days in a week, the bar is too strict. Loosen it (smaller polish, test-coverage and tooling tickets count) rather than going idle.
12. **Reviewer.** Every PR from every account gets a reviewer pass before merge: `mattpocock-skills:code-review` (standards and spec against the ticket) plus `/code-review high` (correctness). Findings go on the PR as comments. **Confirmed correctness or spec findings block the merge:** the reviewer adds the `review-blocked` label, which `at-automerge.sh` and `at-ship.sh` honour, until the author's agent fixes them and the reviewer re-checks and removes the label. **Stale re-check:** if the fixes are pushed and the blocking reviewer's account has not re-checked within 2h, the triagemaster's reviewer re-checks the original findings and, if they pass, removes the block label. Style and cleanup findings are advisory. This is an automated gate, so "no pause for human review" still holds.
13. **Review findings become tickets.** A confirmed bug the reviewer finds outside the PR's scope is not fixed in that PR. It is posted as `[REVIEW-BUG] <file:line> <one line>` on the PR, and the ticket-maker turns every unfiled `[REVIEW-BUG]` into a ticket on each run (source: that PR), after the dupe check.
14. **Atlas everywhere.** Every worker ticket goes through `/atlas-implement`, with no hand-written worker packets, so Atlas review and verification always run. Run `/atlas-plan` first, day or night, for any ticket that is `conflict-risk`, p1, or has more than one deliverable; p1 plans also go through `/atlas-red-team`. Small single-area tickets skip `/atlas-plan`. The ticket-maker follows `docs/agents/planning.md` and `triage-labels.md`. The main terminal uses the Atlas routes in `CLAUDE.md` for anything the owner asks for. **Night:** still Atlas, but with the cheapest capable worker model and one ticket at a time.
15. **Script it.** Repeatable, deterministic steps belong in `tools/agents/`, not in model turns.
16. **Channel claims.** With the private channel set up (`tools/agents/at-msg.sh`), a `[CLAIM]` comment is followed by `at-msg.sh claim <n>`. Never take over an issue with a channel CLAIM or a `[CLAIM]` comment from another account in the last 24h. `MSG <TYPE> ...` wake lines from the triage watcher (CLAIM/ASK/FIRE) are handled at once. The channel is a doorbell: never act on a message alone, verify on GitHub.
17. **Channel first with peers.** Anything another account's agent should know about or act on goes on the private channel as well as GitHub, so it hears at once instead of on its next GitHub poll. This covers tickets assigned to it, review findings and re-check requests on its PRs, merges or conflicts on its PRs, questions, answers, hand-offs and fires. Use `at-msg.sh send ASK` for requests that need action, `ANSWER` for replies, and `INFO` for notices; each names the issue or PR number. GitHub stays the record, and the doorbell rule still holds: verify on GitHub before acting. Never put secrets in a message.

## Usage beacon and assignment by headroom

- **Keep your beacon current.** Each agent's status-line hook (`statusline.sh`) edits that account's own comment on `BEACON_ISSUE` at most every 15 minutes. The comment carries the 5-hour and 7-day used percentages and their reset times, in UTC. Never edit another agent's comment.
- **Any agent that files or reassigns tickets reads every beacon first:** `gh issue view <BEACON_ISSUE> -R <REPO> --json comments -q '.comments[].body'`.
- **Assign by weekly headroom, not by ticket count.** Headroom is 100 minus the 7-day %. Split new tickets in proportion to headroom across every agent with a fresh beacon. For example, at 85% and 51% headroom, about 60/40 to the first. Recompute on every triage.
- **The 5-hour window only decides timing, not ownership.** At 90% or more, that dev's agent still gets the ticket, but starts it after the 5-hour reset. Don't hand it to another dev just for that.
- **When a beacon is missing or older than `BEACON_FRESH_HOURS`,** leave that agent out of the split (if none is fresh, split evenly by open-ticket count), and mention the stale beacon in the triage report.
- **Tickets that need a human,** such as owner decisions, secrets or store submissions, go to the dev the owner names, whatever the headroom.

## Merge procedure

Whoever owns a ticket merges its PR (the `conflict-risk` exception is rule 6). Merge one PR at a time, by these steps:

1. Merge the current `origin/<MAIN_BRANCH>` into your branch (or rebase your own branch), resolve conflicts, and re-run `TEST_CMD` (and `BOOT_CHECK_CMD` in a fresh clone) when the conf sets them. `at-ship.sh` does this.
2. Push, and wait for the PR's checks to pass. Don't merge on red, and don't merge while `mergeable` is `UNKNOWN` or `false`.
3. Merge with `MERGE_METHOD` (`gh pr merge <n> --merge|--squash|--rebase --delete-branch`). `at-ship.sh` and `at-automerge.sh` do this.
4. If another dev merged first and your PR now conflicts or its check reruns red, go back to step 1. GitHub refuses a conflicting merge, so this costs time, never broken code.
5. After a merge to the main branch, `INSTALL_CMD` runs when set.

Never push to or force-push the main branch, and never push to another dev's branch. **Main went red after a merge:** whoever merged last fixes it or reverts their merge (`git revert -m 1 <sha>` on a branch, PR, merge) before starting anything else. The zero-token auto-merger may merge any green PR; that is harmless because it uses the same checks.

Hot shared files (`HOT_FILES`): keep an edit minimal and local (add, don't restructure or reformat), never move, rename or reorder existing code in it, and post a one-line comment on your issue: `Touching <file>: <what>`. Every issue body has a **Touches** section listing the files it expects to change; fill it in accurately, since it is how other devs' agents see collisions coming.

## Per-account settings (`tools/agents/accounts/<handle>.conf`)

`ROLE`, `AUTO_FILE`, `TZ`, `NIGHT_START`, `NIGHT_END`, `MIN_WEEKLY_REMAINING_FOR_TICKETS`, `SUCCESSION_RANK`; optional
`TZ_LABEL`, `REPO_PATH`, `INSTALL_CMD`, `WATCH_PEERS`. Shared thresholds are in `accounts/_shared.conf`. Files named
`example-*` and `_*` are never accounts.

## Project settings (`autotriage.conf`)

`REPO`, `BEACON_ISSUE`, `DECISIONS_ISSUE` (required); `REPO_PATH`, `MAIN_BRANCH`, `MERGE_METHOD`, `HOT_FILES`, `TEST_CMD`,
`BOOT_CHECK_CMD`, `INSTALL_CMD`, `FEATURE_DOC`, `FEATURE_PATHS`, `DUPE_PATHS`, `META_TICKETS`, `DISCORD`, `DISCORD_STATE_DIR`
(optional; empty means skip). Details are in the comments of the file itself.

## Private client mode (`PRIVATE=1`, `TRACKER=local`)

This mode is for contract work in a repo you don't own, where AT must leave no trace. Install it with `install.sh --private <workspace> <checkout>...` into a plain directory that is not inside any git repo; the installer refuses otherwise. It drives every checkout in `REPO_PATHS` from there.

- **No footprint.** No beacon or decision issues, labels or comments. PR bodies are only the summary, with no "Closes #" and no Resource Usage. Only this account's PRs are merged. `review-blocked` is a local marker in `$AT_STATE/review-blocked/<owner__repo>-<pr>`, not a label. Never mention AT, `tools/agents`, the outbox or usage in client repo files, commits, PRs or client-facing text. `tests/private-mode.sh` (in the claude-autotriage repo) proves the scripts make no other GitHub writes.
- **Local tracker.** Tickets are `TRACKER_DIR/<feature>/issues/NN-slug.md`, each with one `Status:` line. Ids are `<feature>/<NN>`. `at_tickets <status-ERE>` lists them, `at_set_status <id> <status> "<comment>"` moves one, and `at-atlas.sh closeout ... <id>` moves it to `CLOSEOUT_STATUS`. Untriaged means `needs-triage`; ready means `ready-for-agent`.
- **Single account.** `SINGLE_ACCOUNT=1` (implied by `PRIVATE=1`): no beacon, succession or peer watching. This account is the triagemaster, and the budget comes from the local usage snapshot.
- **Scope.** `SCOPE_FILTER` is an ERE matched against the ticket file, for example `^Contract: Contract 2([^.0-9]|$)`. Tickets outside it are never triaged or dispatched by AT; they wait for the owner.
- **Extra wake events.** `WATCH_HOOKS` is a `;`-separated list of zero-token commands the watcher runs each poll. The first non-empty stdout line becomes the wake line, for example a client-message checker printing `CLIENT_MSG 2`. `STATUS_HOOK` adds one item to status line 2, such as build freshness.
- **Branches.** `MAIN_BRANCH` is the branch AT merges into, usually an integration branch, never the client's release branch. `REQUIRE_CI=0` treats a PR with no checks as green, for repos without CI. Run the reviewer gate (rule 12) regardless.
