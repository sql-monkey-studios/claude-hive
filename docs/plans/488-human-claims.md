# Human claims and Overview lanes: technical plan (epic #488)

Status: **decisions accepted; built ahead of the plan** (`/atlas-plan 488`, 2026-12-11, planned at `8276992`).
The hive built #491 to #496 from the epic before this plan was approved, so §3 describes the plan as drafted, not
what shipped. The owner accepted OD1 to OD6 as recommended. OD4 matches what shipped. So does OD6 for human claims.
PR #503 (#492) fixes the wake gate. The gaps are filed as #504 (OD1, OD3), #505 (OD2) and #506 (OD5).
The stable contract is issue #488 (problem, user stories US1 to US51, implementation and testing decisions). This plan
does not restate it. It says how to build it, in what order, and how each story is proved. ADR 0004, ADR 0005 and the
glossary terms **Human claim** and **In development** are already on `main` (#489).

## 0. Decisions this plan needs from the owner before `/atlas-implement`

| ID | Question | Recommended | Why it needs a person |
| --- | --- | --- | --- |
| OD1 | ADR 0005 and the epic name a human claim's branch `<ticket>-<slug>`. A bare `<n>-<slug>` branch matched match3's `*` protection rule, which refused every push after the first (match3#252, fixed in #420). `branchIssue()` in `core/src/merge.ts` doesn't read that form either. Should the CLI use the hive's existing `<type>/issue-<n>-<slug>` form instead? | **Yes.** The CLI makes `<type>/issue-<n>-<slug>` (`feat` unless `--type` says otherwise), and one line in ADR 0005 is corrected in the same PR. That keeps the ADR's intent: the branch is named for the ticket, so the hive can tie it to the ticket. | Taken literally, the ADR's text causes a known incident. Changing an ADR's wording is the owner's call. |
| OD2 | US37 counts "any update to my PR" as activity. A PR's `updated_at` also moves when the triagemaster labels it or the merger asks for a rebase, so under that rule the hive's own actions keep resetting the clock. Should activity count only the claimant's own events, with the clock **paused** while the next move belongs to the hive? | **Yes.** Activity is the claim comment, a push (the branch head's commit date), or a comment, review or PR event by the claimant (timeline actor), plus the hub's `Keep it` answer. The clock is paused, so it neither runs nor raises a Decision, in three cases: the PR is ready and carries neither review label (waiting on the TM), it is `review-passed` (waiting on checks or the merger), or its checks are pending. A member who waits on the hive is never released. Trade-off: a claim whose PR sits unreviewed for days stays claimed, and that is the hive's stall to fix, not the member's. | This narrows the wording of a story, and it adds a pause that the epic doesn't mention. |
| OD3 | The rules' `Live check:` line (rules 4.5) is about fixes to the hive itself. Should `hive file` require it only for bugs filed in the hive's own repo (`sql-monkey-studios/claude-hive`)? | **Yes.** In a game repo, no health check could name a live check. | This reads the filing standard narrowly. |
| OD4 | The Board endpoint and lanes are built from the hub's **site hive** (the only hive whose projects a hub reads today). Should a hub that serves other hives answer them with 404 "no board for this hive"? | **Yes.** Each hive has its own hub (`hive.json` `hubUrl`), and the CLI asks that hub. | This sets the scope of "hive-scoped". |
| OD5 | Under TD7, the quiet-clock Decision puts `ready-for-human` on the claimed ticket itself, beside `ready-for-agent` and `claimed-by-human`. ADR 0004 kept `ready-for-human` off claims because the triagemaster unassigns it on sight. So this needs exceptions: the `unassign:` key, rules §5.6 and the hive-triage sweep must skip a claimed ticket. Is that acceptable, or should the Decision be a separate issue that links the ticket? | **On the ticket, with the exceptions.** The Decisions panel already reads tickets, the claimant sees it where the work is, and the skip predicate is shared, so the exception is one call per path, each with a test (V1). | This qualifies how ADR 0004 is applied. |
| OD6 | Lane states. The contract says lanes use "the hub's existing ticket states". In those states (`state.ts tickets()`) a ticket with a draft PR counts as "in review", so a member's claim would leave the Humans lane the moment they push a draft. Should lanes use the mapping in TD8 instead? | **Yes, use TD8's mapping**: held and unstarted is `queued`; held and started (a claim, a branch, or a draft PR) is `working`; `review-blocked` is `review blocked`; a ready PR with no block, or `review-passed`, is not in development. This matches the glossary's **In development**. The project tabs keep their existing states. | This departs from the letter of the contract (it extends the derivation rather than reusing it as is). |

If the owner rejects a recommendation, the affected steps below change. Nothing else depends on these six.

## 1. Repository facts this plan rests on (found while planning)

- **Wake gate** (`core/src/wake.ts` `workFor`): the developer's `ticket:` key, the TM's `assign:`, `unassign:`,
  `absent:` and `epics:` keys, and the stall events read raw labels and assignees. None of them knows about a human
  claim.
- **PR wakes go by author** (`ownPrs = prs.filter(author is me)`). Today's link from a ticket to its PR is
  `pr.headRef.startsWith("<n>-")`, which never matches the `<type>/issue-<n>-…` names that `hive-ticket` creates. As a
  result, an assigned ticket with an open PR keeps a `ticket:` standing key. This plan's ticket link fixes that.
- **The tracker snapshot** (`core/src/tracker.ts`) has no closing-issue references and no branches.
- **Pace's ready count** (`readyCount` in `core/src/pace.ts`) and a paused account's **held items** (`heldItems` in
  `core/src/session.ts`) count every assigned or unassigned `ready-for-agent` issue.
- **Hive sessions** set `HIVE_SESSION=session:<hive>:<login>` (`session.ts:401`). The main plugin is not installed at
  user level: hive sessions load it with `--plugin-dir`. A user-level member plugin is new mechanics.
- **Claude Code 2.1.346** loads a plugin folder at `~/.claude/skills/<name>/` as `<name>@skills-dir` (`claude plugin
  init --help`).
- **The agent channel** sends only over a daemon connection signed in as the sender (`hublink.ts connFor`). A member
  whose login is not an account on that machine can't send a channel message today.
- **The hub** already signs callers in with a GitHub token for `/calls` (`calls.ts authenticate`: token→login cached
  by hash, collaborator check on the site hive). Its ticket derivation is `state.ts tickets()` and
  `deriveSiteState()`, where in site mode the assignee is the claimant. Its periodic job pattern is
  `verifying.ts ClosureWatcher`. Its decision flow is `store.ts decideNow`: Approve relabels to `ready-for-agent`,
  Deny **closes the issue**, and `decisionListeners` are notified.
- **`core/src/shared/*.ts`** is copied into the hub by `hub/scripts/sync-core.mjs`, so a predicate or wire type placed
  there is shared by the core and the hub.
- **Deploys:** `deploy-hub.yml` deploys the hub on any push to `main` that touches `hub/**` or `core/src/shared/**`.
  Core changes reach machines only through a release tag (the latest is `v2.0.0-alpha.14`).
- **Rules live in two places:** the live rules are `core/plugin/rules/hive.md` plus the skills in
  `core/plugin/skills/`. `template/docs/agents/hive.md` is the old system's copy, which planning.md's confirmed policy
  still says to update in the same PR. Rules text is tested in `core/test/guard.test.ts`.

## 2. Technical decisions resolved in this plan

These are mechanics the epic leaves open. TD6 adds one write route beyond the contract's read-only Hub API (disclosed there), and the available list leaves out what the assigner would skip (A13). Nothing else changes the product.

- **TD1. One shared module, `core/src/shared/claims.ts`** (copied to the hub by sync-core). It holds:
  - `HUMAN_CLAIM_LABEL = "claimed-by-human"`;
  - `underHumanClaim(labels)`;
  - `ticketOfBranch(ref)`: the existing `branchIssue` patterns (moved here and re-exported from `merge.ts`), plus
    `<n>-<slug>` only if OD1 keeps the ADR text;
  - `ticketOfPr({headRef, closes})`: the branch first, otherwise the closing reference when there is exactly one;
  - `touchesOf(body)`: the paths listed under a `Touches` heading (`**Touches**`, `## Touches` or `Touches:`), as
    bullet or backticked items, until the next heading or bold label;
  - `overlaps(a, b)`: an exact path match, or one path is a directory prefix of the other.

  Each skip path calls `underHumanClaim`. None of them tests the label inline.
- **TD2. The tracker reads closing references and claim markers.**
  - `projectQuery` adds `closingIssuesReferences(first: 10) { nodes { number } }` to PRs, and `Pr` gains
    `closes?: number[]`.
  - For issues labelled `claimed-by-human` only, a second small query per project reads
    `comments(last: 50) { author body createdAt }`. From it `Issue` gains `claimAt` (the newest `[CLAIM] … (human)`)
    and `handoverBy[]` (the logins with a `[HANDOVER]` comment after `claimAt`). This is the data TD4's end condition
    needs (cycle-2 N1).
  - The cost is one query per project per tracker read, and only while a project has claims. V3b covers it.
  - An older snapshot that lacks these fields reads as `[]` or `null`, which means no hand-over key: it fails safe.
- **TD3. Holder.**
  - A ticket's holder is its assignees.
  - A PR's holder is the holder of the ticket `ticketOfPr` names, when that ticket is open and assigned. When it names
    no open ticket, or names an epic (epics are never assigned), the holder is the PR's author, as today. The rule for an
    open, unheld ticket follows below.
  - The `pr:` key and PR activity events go to the holder. A PR whose ticket is under a human claim wakes no account,
    including the claimant's login when that login is also an account.
  - A PR whose open ticket has **no** holder (just released, waiting for the triagemaster to assign it) wakes nobody.
    It falls back to its author only when it names no open ticket at all. That closes the gap where a released claim's
    PR would wake the member's own account.
  - **Issue activity** (`wake.ts:127-129`, which wakes any assignee when someone else updates the ticket) also skips a
    claimed ticket, so the hub's quiet-decision comment or a cross-reference never starts a pass for the claimant's
    account (red-team B1).
  - Now that the ticket-to-PR link works (A14), a ticket stops having a `ticket:` key while it has an open PR on a
    ticket-named branch, including a partial `Refs #n` PR. That is a deliberate behaviour change. A test pins it, and the
    developer still gets the PR's own keys.
- **TD4. The hand-over wake comes from the tracker snapshot and the disk.** `WakeInput` gains
  `worktrees: {repo, number}[]`, which the session runner lists from `work/<login>/<owner>__<repo>/<n>` (the
  `hive-ticket` layout). The standing key `handover:<repo>#<n>` exists when ticket n is under a human claim, this
  account still has that worktree, and the ticket has no `[HANDOVER] <this login>` comment newer than the claim. The key
  applies **whoever is assigned**, so it also covers a member taking over their own account's ticket (A1).
  - The hand-over pass commits and pushes the work in progress. If the branch was never pushed, it pushes it now under
    its existing name, so the member has a branch to continue on (A3).
  - It then comments `[HANDOVER] <login>` with the branch, the PR if any, and the last push. That comment ends the key.
  - It removes the worktree only after checking that the remote head equals the local head, and never with `--force`.
    A worktree that won't come off no longer re-triggers the key, because the comment already ended it (A2).
  - The CLI's channel notice (TD6) makes this wake happen at once. The standing key makes sure the hand-over still
    happens when the notice is lost.
- **TD5. One hub read, cached 60 s per hive: `GET /hives/:owner/:name/board`.**
  - Auth is `Authorization: GitHub <token>`. The token check is moved out of `calls.ts` into `hub/src/server/token-auth.ts`
    so `/calls` and the board share it. Answers are 401, 403 or 503 as for `/calls`, and the token is never logged or
    stored.
  - The wire type lives in `core/src/shared/board.ts`:
    - `inDevelopment[]`: repo, number, title, lane state (`queued`, `working` or `review blocked`), holder
      `{login, kind: account|human}`, branch, PR `{number, draft}`, `lastPushAt`, touches;
    - `available[]`: in the order of work (priority, then the project's place, then the oldest). Unheld tickets come
      first, then held but unstarted ones, each with `assignee`, touches and `overlaps[]`. The list leaves out what the
      assigner would skip: a ticket with an open `Depends on:` issue, and a second `conflict-risk` ticket in a project
      that already has one in development (A13);
    - `mine[]`: the caller's own claims. Each has the PR state (draft, awaiting review, review blocked, review passed,
      conflicting, checks pending/green/failing, `rebaseAskedAt` from the newest `[INTEGRATOR]` comment, merged or
      closed), `findings` (the newest `[HIVE-REVIEW]` text), `handover` (`none`, `pending` or `done`), `lastActivityAt`
      and `quietDecisionAt`. A claim the caller held that is now released or held by someone else stays in `mine` for
      7 days marked `released`, so `hive watch` can report it (B4). The hub records each claim it has served in
      `mine` in a small `claim_seen` table (hive, repo, number, login, first seen). That table is a report, not a
      decision, so ADR 0002 allows it. It lets the hub report `released` once a ticket leaves the dev read. `watch` also
      treats "no longer in `mine`" as `released`. `hive board --fresh` skips the 5-minute cache, and the skill's
      pre-push check uses it.
    - `claimsSafe`: whether every machine with a fresh report runs a release that contains PR 1 (`minRelease` in the
      hub config, using the "runs everywhere" logic in `verify.ts`). `hive claim` refuses while this is false (A10).
  - "Lane state" follows the mapping in OD6.
  - "Started" means one of three things: a `[CLAIM]` comment from any hive account in the last 24 h (not cancelled by
    a `[RELEASE]` from the same login), a branch that
    `ticketOfBranch` maps to the ticket, or an open PR for it.
  - The data comes from one new GraphQL "dev read" per project in `hub/src/server/github.ts`. It reads open PRs (head
    ref, draft, mergeable, labels, check rollup state, head commit date, closing references, author), the ticket-named
    branches (`refs(refPrefix:"refs/heads/")` with each head's commit date), and the comments of the assigned and
    claimed issues. Comments are paged until the newest `[CLAIM]` is found (A9). The store keeps the result beside
    `d.issues` and refreshes it on the same schedule. A project whose dev read failed is marked unreadable, never shown
    as empty.
  - **Budget (A11):** one query per project per minute uses about 60 to 120 points an hour per project, against GitHub's
    5,000-point hourly GraphQL limit for the hub's token. D4 measures the real cost with `rateLimit { cost }` and records
    it in the PR.
- **TD6. The take-over notice is a narrow hub write: `POST /hives/:owner/:name/channel`.**
  - It uses the same token auth. It takes only `{kind:"RELEASE", to:<account login>, ref:"<owner/repo>#<n>", text}`.
  - It goes through the existing `HiveProtocol.channel(login, msg)`: membership of the sender and the recipient,
    scrubbing, the 30-a-minute limit, and the activity feed. It is then relayed to the hive's machines.
  - Anything else gets a 400. This is the only new write route.
  - Before relaying, the hub checks on GitHub that `ref` is under a human claim by the sender, made in the last hour,
    and that `to` was assigned to the ticket or authored its PR or branch before the claim. Otherwise it answers 403.
    So a member can't use the route to wake an arbitrary account with free text (A12). The text is fixed by the CLI and
    not free: `taken over by <member> (human claim): push your work, comment [HANDOVER], stop`.
  - This route goes beyond the contract's read-only "Hub API", but it implements the contract's "sends the account a
    RELEASE-style notice on the agent channel" for a member whose login isn't an account on the machine.
- **TD7. Quiet clock: `hub/src/server/claims.ts ClaimWatcher`.** It is shaped like `ClosureWatcher`, runs every 10 minutes
  over the site hive's projects, and keeps **no state of its own**. Everything is read again from GitHub, so it
  survives losing the hub (ADR 0002).
  - The claimant is the assignee named by the newest `[CLAIM] <login> (human)` comment. A label without that comment is
    left alone, since there is no enforcement in this epic.
  - A ticket labelled `verifying` is skipped entirely, because it waits on the hub's live verification, which is the
    hive's move. `ClosureWatcher` remains its only escalation.
  - The two thresholds come from config: `claims.quietDecisionHours` (default 24) and `claims.quietReleaseHours`
    (default 48). The live check V7b sets them short.
  - Activity, and the pause while the next move is the hive's, follow OD2. Quiet time is the wall-clock time since the
    later of the last activity and the end of the last pause.
  - **After 24 h quiet:** the hub comments a decision block (Question "Are you still working on #n?", Options
    `Keep it` / `Release it`, Recommended `Release it`) and adds `ready-for-human` (OD5). It keeps `ready-for-agent` and
    `claimed-by-human`.
  - **Keep it:** the normal Approve flow (with the option picked) drops `ready-for-human`. Its
    `Decision (via site, …): Keep it` comment counts as activity, which resets the clock.
  - **Release it, or 48 h quiet:** the hub removes `claimed-by-human` and `ready-for-human`, unassigns the member, and
    comments: "released; @member, push any local work to `<branch>` now, then stop pushing; the next holder continues
    from this branch and PR". The comment also names the PR and the last push. The ticket goes back to the
    triagemaster's pool.
  - **Reading the answer (A8).**
    - Only three answers count: the option `Keep it`, the option `Release it`, and "Yes", which is the recommendation
      (`yes, go with the recommendation: Release it`).
    - `decideNow` refuses Deny (today it closes the issue) and free text on a claimed ticket's quiet decision, with a
      400 "pick Keep it or Release it".
    - The watcher acts at once through `decisionListeners`. It is also stateless: on every check it reads the newest
      `Decision (via site, …)` comment after the newest quiet block, so a Release that was missed (a listener error or
      a hub restart) is still carried out.
    - The block is posted with the hub's token, which `memberLogins` (`store.ts:713`) must accept. V7 goes through
      `store.decide` with a hub-authored block to prove it.
  - **Never on a partial read (A9).** A check that fails or comes back incomplete (comments, timeline, branch or PR)
    does nothing for that ticket. Comments are paged until the claim comment is found.
- **TD8. Lanes are built on the server.**
  - `StudioState` gains `lanes?: Lane[]`.
  - There is one lane per switched-in account (`active`), shown even when empty. A switched-out account gets a lane
    only while it holds a ticket in development. The Humans lane comes last.
  - Each card's state follows OD6's mapping, pinned in V5: held and unstarted is `queued`; held and started (a claim,
    a branch, or a draft PR) is `working`; `review-blocked` is `review blocked`; a ready PR with no block, or
    `review-passed`, is left out.
  - The cards come from the same in-development derivation as the board (TD5), across the site hive's projects. Each
    card shows the project, `#n` and the title, "last push 3 h ago" (or "no push yet"), and, in the Humans lane, the
    member.
  - The Overview renders it as a `Lanes` panel between the budget and the Projects map. On a phone the lanes stack in
    one column.
- **TD9. The CLI** (new `core/src/member.ts`, wired into `cli.ts`). It talks to the hive's hub with the member's own
  token (`gh auth token` for the active gh login). It reads state from the hub, and writes only the claim's GitHub
  records with the member's `gh`.
  - **Whose login (A16).** The member is the active gh login. When that login is one of this machine's hive accounts
    (`machine.json`), claim and file print "claiming as <login>, which is also a hive account" and need
    `--as <login>` to go ahead. The claim is never written under a login the member didn't name.
  - **`hive available [--all] [--project <repo>] [--hive <h>]`**: the project by default, every project with `--all`.
    Each line is flagged when it overlaps work in development.
  - **`hive board [--brief] [--session-start]`**: in development and who holds each. `--brief` prints at most 10
    lines, with the member's own PRs that need action first. Answers are cached 5 minutes in
    `~/.claude-hive/cache/board.<hive>.json`. When the hub can't be reached, it prints "Claude Hive: hub unreachable,
    the in-development list is missing". In a repo that isn't a hive project it prints nothing. Under `HIVE_SESSION`
    it prints nothing.
  - **`hive claim <n> [--take-over] [--type <t>] [--slug <s>]`**:
    - It refuses while the hub's `claimsSafe` is false (A10).
    - It refuses an epic, a closed ticket, a ticket under another member's claim, and an untriaged ticket (no
      `ready-for-agent`, no priority or no Touches: "triage it in this session first"). It warns, without refusing, on
      an open `Depends on:` issue or a `conflict-risk` ticket already in development in that project (A13).
    - A started ticket is refused without `--take-over`, and the refusal names the account, branch and PR.
    - **Fresh check before writing (B2).** The hub's board can be about 2 minutes old. So just before any write, the
      CLI reads the issue again from GitHub (assignees, labels, comments) and the ticket-named branches and PRs, and
      decides started or held again from that read. This is a check right before a write, not a fallback when the hub is
      down: without the hub the command has already failed.
      - If the read now shows the ticket started and `--take-over` isn't given, it refuses.
      - If it now shows another member's claim, it refuses.
    - **Writes.**
      - It sets the assignee list to exactly the member: every other assignee is removed in the same call.
      - It adds the label (creating it if missing) and comments `[CLAIM] <login> (human)`, with
        `take-over from <account>` on a take-over.
    - **Check after writing (B2).** It reads the issue again. If there is another assignee, or a newer `[CLAIM]` from
      someone else, it backs off: it removes its own assignee, and removes the label only when no other human
      `[CLAIM]` holds the ticket. It comments `[RELEASE] <login> (human): lost a race with <who>` and exits 6. Two
      members claiming at once therefore end with at most one claim, and the winner keeps the label.
    - **Branch.**
      - It creates the branch in the project repo from the default branch (git refs API, per OD1).
      - On a take-over it uses the account's branch.
      - If the account's branch isn't on the remote yet (the ticket was started only by a `[CLAIM]`), it creates
        nothing and prints "the branch arrives with [HANDOVER]". `hive watch` then reports the branch (A3).
    - When the cwd is the project's clone, it fetches and checks the branch out. Otherwise it prints the branch.
    - **Take-over.** It sends the TD6 notice and prints "wait for [HANDOVER] (hive watch reports it) before you push".
      If no `[HANDOVER]` comes within 2 hours (the account is absent), `hive watch` exits with `handover-timeout`. The
      member then continues from the pushed branch if there is one, or from a new one, and the skill says so (A3).
  - **`hive release <n>`**: removes the label, unassigns the member, and comments `[RELEASE] <login> (human)`.
  - **`hive file --title <t> --body-file <f> --priority <p> [--label conflict-risk|needs-plan|bug] [--claim] [--issue <n>]`**:
    - It checks the filing standard: exactly one priority, a non-empty Touches list, and `Live check:` per OD3.
    - It files `ready-for-agent` and warns on Touches overlaps.
    - With `--claim`, it creates the issue with the `claimed-by-human` label and the member as assignee in the one
      create call, then comments `[CLAIM]`. That leaves no window for the TM's `assign:` key (US12).
    - With `--issue <n>`, it triages an existing issue instead: it rewrites the body, sets the labels and checks the
      standard. This is US14's route before `hive claim`.
    - The duplicate search and triage judgement are the session's job (skill). The CLI only enforces the standard.
  - **`hive watch <n> [--interval 60]`**: blocks while polling the board. It exits once on any of these events and
    prints the event and the findings:
    - review blocked, conflicting, or failing checks;
    - a rebase asked after the last push;
    - merged or closed;
    - hand-over done, or `handover-timeout`;
    - **`released`**: the claim was released or the ticket is now someone else's (B4). It prints "push any local work
      now, then stop: the ticket is no longer yours".

    Each event has its own exit code. Its only network use is the hub. The skill runs it as a **background** Bash task:
    it outlives the 10-minute Bash timeout, its exit is reported at the next turn boundary (which also gives US29), and
    it costs no tokens while it waits (A7).
  - **Common to every command:**
    - The project is resolved from the git remote of the cwd against the cached `projects.json` of every hive this
      machine serves. No match, or several hives, exits 3 with the choices, so the session asks the member.
    - Claude Hive missing or no hive joined: exit 5 with an explanation. Hub unreachable: exit 4. The hub's 401, 403
      or 503 is printed as it comes.
    - Claim, release and file refuse to run under `HIVE_SESSION`.
    - The hub URL must be `https://`, or `http://localhost` for tests and dev.
- **TD10. The member plugin, `core/member-plugin/`.** It holds:
  - `.claude-plugin/plugin.json` (`claude-hive-member`);
  - one skill, `skills/hive-claim/SKILL.md` (what's available, start a change, claim, release, watch, fix a block);
  - `hooks/hooks.json` with one `SessionStart` hook that runs `node "${CLAUDE_PLUGIN_ROOT}/bin/hive.mjs" board
    --brief --session-start`;
  - `bin/hive.mjs`, which finds `~/.claude-hive/current/core/dist/cli.js` through `os.homedir()` on every OS and
    prints "Claude Hive is not installed" when it is missing.

  It has no guard hook, no PreToolUse hook and no `hive-*` skills.
  - **Absolute node path (A6).** At copy time, the hook command is written with the absolute path of the node that runs
    the daemon. The desktop app may have no `node` on PATH (compare #365).
  - **Hook timeout.** The hook has a 10 s timeout, and the CLI's hub call in `--session-start` gives up after 5 s and
    prints "hub unreachable".
  - **Skill rules (B4).**
    - Before every push, run `hive board` and check the claim is still yours.
    - Never force-push.
    - On `released`, push local work once and stop.
    - Run `hive watch` in the background (A7).
    - Fix every blocking finding, run the project's checks and push. Ask the member instead when the session disagrees
      with a finding or a fix needs a product call.
    - Finish the member's current request before starting a fix.
  - **Hive sessions (A6).** The plugin does load in a hive session whose account uses the default `~/.claude` config
    dir. There it is inert:
    - the hook prints nothing under `HIVE_SESSION`;
    - claim, release, file and watch refuse to run;
    - the skill's description and its first line say "not for hive sessions; stop if `HIVE_SESSION` is set".

    The security note in §6 is worded to match.
  - **`CLAUDE_CONFIG_DIR`.** A member whose own Claude Code uses `CLAUDE_CONFIG_DIR` gets the copy there too:
    `hive install --member-config-dir <dir>` records the folder in `machine.json`, and the default is `~/.claude`.
  - `hive install` copies it to `<member config dir>/skills/claude-hive-member/` with a `.hive-release` stamp.
  - The daemon copies it again whenever the stamp differs from the release it runs, so an upgrade carries it and it
    can't drift.
  - `release.ts`'s build check adds `member-plugin/.claude-plugin/plugin.json`.

## 3. Deliverables and order

There are three PRs on the epic, in rollout order. Inside each PR, deliverables are vertical slices, each with its own
tests.

### PR 1: core skip paths and rules (release before any human claim exists)

- **D1, shared claims module** (TD1, TD2). It touches:
  - `core/src/shared/claims.ts` (new);
  - `core/src/merge.ts` (`branchIssue` re-exported);
  - `core/src/tracker.ts` (closing references);
  - `core/test/claims.test.ts` (new) and `core/test/tracker.test.ts`.
- **D2, the core's wake, pace and held-items decisions** (TD3, TD4). It touches `core/src/wake.ts`, `pace.ts`,
  `session.ts` (worktree listing, `heldItems`, hand-over start text for a take-over) and their tests (`wake.test.ts`,
  `pace.test.ts`, `session.test.ts`). The steps:
  1. The developer's `ticket:` key and the developer's **issue-activity event** (`wake.ts:127-129`) skip claimed
     tickets (B1).
  2. The TM's `assign:` key skips them, and so do the `absent:` key, the `unassign:` key (the quiet decision) and the
     stall events on the ticket and on its PR.
  3. The `epics:` "queue dry" check doesn't count a claimed ticket as ready.
  4. `readyCount` skips claimed tickets.
  5. `heldItems` skips claimed tickets and the PRs tied to them.
  6. The `pr:` key and PR events go by holder. A PR of an open ticket with no holder wakes nobody (TD3).
  7. Add the `handover:` key (TD4), which ends on `[HANDOVER]`.
  8. A draft PR keeps getting no `review:` key, which is unchanged. A test pins it.
  9. Before cutting PR 1's release, run one real-GitHub tracker read with the new query, on a real project, through
     `hive check` on a dev build (A11, V3b).
- **D3, rules and skills text.** It touches:
  - `core/plugin/rules/hive.md`:
    - §3 gains `claimed-by-human`, and `[RELEASE] <login>` cancels that login's `[CLAIM]`, so the next holder isn't
      stopped by a human `[CLAIM]` less than 24 hours old (A4);
    - §4.1 and §5.3, §5.5 and §5.6 skip it, and §5.6 notes the quiet Decision exception (OD5);
    - §1.2 gains the one branch exception from ADR 0005, "whoever holds the ticket holds its PR", and never force-push
      a branch you continue on;
    - §4.7 gains the take-over hand-over (`[HANDOVER]`; remove the worktree only when the remote head equals the local
      head, never `--force`).
  - `core/plugin/skills/hive-triage/SKILL.md`: the absence sweep, assigning and the backlog step skip claimed
    tickets, and a released claim is handed out "continue on the member's branch and PR".
  - `core/plugin/skills/hive-ticket/SKILL.md`:
    - step 1 treats a `[CLAIM]` followed by a `[RELEASE]` from the same login as gone;
    - continue on a held PR authored by a member: pull first, never force-push;
    - before each push, check that the ticket isn't `claimed-by-human` and is still yours;
    - when it has been taken over, push once, comment `[HANDOVER]` and stop.
  - `core/plugin/skills/hive-review/SKILL.md`:
    - a member's ready PR is reviewed like any PR, and a block stays with the claim;
    - step 6 says **holder** rather than author, and doesn't stall-chase a PR whose ticket is under a human claim (the
      quiet clock covers it) (A5).
  - `template/docs/agents/hive.md`: one line, per planning.md's policy. No script in `template/tools/agents/` changes
    behaviour, so there is no matching template test to extend. The PR says so (A15).
  - `docs/adr/0005-…` (OD1 line), if OD1 is approved.
  - Text assertions in `core/test/guard.test.ts`.

  It depends on OD1.

### PR 2: hub (deploys on merge)

- **D4, dev read, board and channel routes** (TD5, TD6). It touches:
  - `hub/src/server/github.ts` (dev read);
  - `store.ts` (keep and refresh it);
  - `token-auth.ts` (new; `calls.ts` uses it);
  - `board.ts` (new: derivation and order of work);
  - `app.ts` (two routes);
  - `config.ts` (optional `claims.minRelease`) and `verify.ts`, whose "runs everywhere" logic is reused for
    `claimsSafe`;
  - `core/src/shared/board.ts` (wire type);
  - tests: `hub/test/board.test.ts` (new), `calls.test.ts` (auth still passes).
- **D5, Overview lanes** (TD8). It touches:
  - `hub/src/shared/types.ts` (`Lane`);
  - `store.ts studioState`;
  - `hub/src/web/App.tsx` (`Lanes`) and `styles.css`;
  - tests: `hub/test/lanes.test.ts` (derivation) and `hub/test/lanes-web.test.ts` (render);
  - screenshots.

  It depends on D4.
- **D6, quiet clock** (TD7). It touches:
  - `hub/src/server/claims.ts` (new);
  - `github.ts` (new calls: unassign, the issue and PR timeline, ref head dates);
  - `config.ts` (the `claims.quietDecisionHours` and `claims.quietReleaseHours` thresholds);
  - `index.ts` (start it, and log at startup whether the hub token's login is in `memberLogins`);
  - `store.ts decideNow` (on a quiet decision, refuse Deny and free text);
  - tests: `hub/test/claims.test.ts` (new) and `hub/test/decisions-web.test.ts`, or the store test, for the Deny
    refusal.

  It depends on D4's dev read for branch dates.

### PR 3: member CLI and plugin (release after PR 2 is deployed)

- **D7, member CLI** (TD9). It touches `core/src/member.ts` (new), `core/src/cli.ts` (the commands and the header
  usage) and `core/test/member.test.ts` (new: fake Io from `core/src/io/fake.ts` and a fake hub over a stubbed fetch,
  with `channel.test.ts` as prior art). It depends on D1 and on D4's wire type.
- **D8, member plugin** (TD10). It touches:
  - `core/member-plugin/**` (new);
  - `core/src/install.ts` (copy);
  - `core/src/daemon.ts` (copy again when the stamp is stale);
  - `core/src/release.ts` (build check);
  - tests: `core/test/member-plugin.test.ts` (new), `install.test.ts`, `release.test.ts`.

  It depends on D7.

Parallelism: D1 → D2. D3 needs only OD1. D4 → D5 and D6 in parallel. D7 needs D1 and D4's types. D8 follows D7. The
files expected to collide are `hub/src/server/store.ts` (D4, D5, D6) and `core/src/cli.ts` (D7 only). Recheck this
against the real diffs at closeout.

### Explicit exclusions

- Everything under the epic's Out of Scope.
- The old system's bash scripts in `template/tools/agents/` (only the one rules line in `template/docs/agents/hive.md`).
- A Claim button on the hub.
- Lanes or a board for hives other than the hub's site hive (OD4).
- Changing who may merge or how the merger gates.

## 4. Coverage of the contract

| Stories | Deliverable | Proof (criterion IDs, §5) |
| --- | --- | --- |
| US1 (claim from my own session) | D7, D8 | V10, V13 step 3 |
| US39, US41 (skip paths), ADR 0004 | D1, D2 | V1 |
| US42, US16 (take-over hand-over) | D2, D7 | V2, V10, V13 |
| US43, US44, ADR 0005 (holder holds the PR; continue on the member's branch) | D2, D3 | V3, V12, V13 step 10 |
| US23, US24, US25, US40 (draft ignored, ready reviewed, merger merges) | D2 (pinned), D3 | V4, V12, V13 |
| US45 to US49 (lanes) | D4, D5 | V5, V6 |
| US34 to US37 (quiet clock) | D6 | V7, V7b |
| US2 to US5, US19 to US22, US38 (available, board, unreachable) | D4, D7, D8 | V8, V10, V11 |
| US13, US15, US17, US18 (claim record, refusal, branch, release) | D7 | V10 |
| US6 to US12, US14 (start a change, file, triage, ask) | D7 (standard), D8 skill text | V10, V13 steps 3a to 3d |
| US26 to US33 (watch, fix, ask, finish first, wake, next session) | D7 watch, D8 skill and hook | V10, V13 steps 6, 6b, 6c, 6d |
| TD6 channel route | D4 | V9 |
| US50, US51 (plugin packaging) | D8 | V11, V13 |
| Rules and skills text | D3 | V12 |

Not unit-tested, as the epic says: what LLM sessions do with the text. That is covered by V13, the live drill.

## 5. Verification map

Run surface: **local + deployed**. Evidence root: `test-results/` (clear it before capturing, and commit it on the
feature branch). Captured output goes to `test-results/human-claims/<check>.txt`, sanitized: no tokens, no ntfy topics.

| ID | Criterion | Command or action | Real dependency | Expected | Evidence | Earliest checkpoint | Invalidated by |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V1 | Every skip path ignores a claimed ticket, including one assigned to the account's own login: no `ticket:`, issue-activity event, `assign:`, `absent:`, `unassign:`, `epics:` or stall wake; not counted by `readyCount`; not in `heldItems` | `npm --prefix core test -- wake pace session claims` | none (pure) | one named test per path passes; the same test without the label fails (each test asserts both) | `test-results/human-claims/core-test.txt` | D2 done | `wake.ts`, `pace.ts`, `session.ts`, `shared/claims.ts` |
| V2 | A take-over yields `handover:` while the worktree exists and there is no `[HANDOVER]` from this account, including when the member's login is the assignee; nothing once `[HANDOVER]` is posted, even when the worktree is still there; the channel message wakes at once | same | none | tests pass | same | D2 done | same |
| V3 | The holder, not the author, gets `pr:` keys for review-blocked, conflicting and failing checks. A PR tied to a claimed ticket wakes no account, and a PR of an open, unheld ticket wakes nobody. Links work by branch form and by closing reference. A partial `Refs` PR on a ticket-named branch ends the `ticket:` key (A14). | same, plus `tracker` | none | tests pass | same | D2 done | `wake.ts`, `tracker.ts`, `claims.ts` |
| V3b | The new tracker query reads a real project | dev build: `node core/dist/cli.js check` on a machine joined to the hive, plus a `fetchProject` read of a project with an open PR that closes an issue | real GitHub | the project reads OK; `closes` is filled | `test-results/human-claims/tracker-live.txt` | before PR 1's release tag | `tracker.ts` query text |
| V4 | A draft PR gets no `review:` key; a ready one does; no TM stall event on a claimed ticket's blocked PR | same | none | tests pass | same | D2 done | `wake.ts` |
| V5 | Lanes: a switched-in empty lane; a switched-out account with a ticket in development; the Humans lane last, naming the member; the OD6 state mapping (unstarted is queued; a claim, a branch or a draft PR is working; a ready unblocked or passed PR is excluded); last push shown | `npm --prefix hub test -- lanes board` | none | tests pass | `test-results/human-claims/hub-test.txt` | D5 done | `board.ts`, `store.ts`, `types.ts` |
| V6 | The Overview lanes render, on desktop and phone | `npm --prefix hub test -- lanes-web`; `npm --prefix hub run dev` with a seeded studio state, screenshots at 1280 px and 390 px | browser | render test passes; lanes readable, stacked on phone | `test-results/overview-lanes/desktop.png`, `phone.png` | D5 done | `App.tsx`, `styles.css`, the `Lane` type |
| V7 | Quiet clock with a fake GitHub and clock: <ul><li>a decision at 24 h;</li><li>a reset by Keep and by each activity kind (claim, push, claimant comment, claimant PR event);</li><li>the clock paused while a ready PR waits on the TM, while it is `review-passed`, and while checks are pending;</li><li>release at 48 h with the comment and labels;</li><li>Release, and Yes as the recommendation, act at once through `store.decide` on a hub-authored block, and a missed Release is caught on the next check;</li><li>Deny and free text refused;</li><li>a failed or partial read changes nothing;</li><li>a label without a `[CLAIM] (human)` comment is left alone.</li></ul> | `npm --prefix hub test -- claims` | none | tests pass | hub-test.txt | D6 done | `claims.ts`, `store.ts decideNow` |
| V7b | The quiet clock against real GitHub and the real Decisions panel: on a drill claim, the block shows on the panel (the hub token's login is accepted by `memberLogins`); `Keep it` resets the clock; `Release it` releases (the labels, the unassign and the comment); and a claimant comment and a push each count as activity (this covers the timeline, ref-date and assignee calls, which the hub has never made before) | `npm --prefix hub run dev` against the drill project, with `claims.quietDecisionHours`/`quietReleaseHours` set to minutes; then the same check on the deployed hub with the defaults, confirming only that the hub token's login is in `memberLogins` (the startup log line D6 adds) | real GitHub, the dev and deployed hub | each step as stated | `test-results/human-claims/quiet-live.md` | D6 done (dev); after PR 2 deploys (token login) | `claims.ts`, `github.ts` assignee and timeline calls, `decideNow`, the hub's `GITHUB_TOKEN` |
| V8 | Board endpoint: 401/403/503; order of work; unheld before held-unstarted; tickets with an open dependency and a second `conflict-risk` left out; overlaps; `mine` events, including `released`; `claimsSafe`; 60 s cache; a failed dev read is shown as unreadable | `npm --prefix hub test -- board calls` | none | tests pass | hub-test.txt | D4 done | `board.ts`, `token-auth.ts`, `app.ts`, `github.ts` dev read |
| V9 | Channel route: only RELEASE with `to` and `ref`; the sender and recipient must be members; 403 unless `ref` is under the sender's claim from the last hour and `to` held it before; relayed; rate-limited | `npm --prefix hub test -- board channel` | none | tests pass | hub-test.txt | D4 done | `app.ts`, `protocol.ts` |
| V10 | CLI: <ul><li>**claim**: the writes, the branch name per OD1, checkout; a started ticket refused without `--take-over`; the fresh GitHub read flips a stale "unstarted" to refused; the assignee list set to exactly the member; the after-write race backs off with exit 6; refused when `claimsSafe` is false; `--as` required when the login is a machine account;</li><li>**take-over**: the assignee swap, the notice, and a branch not yet pushed;</li><li>**release**;</li><li>**available**: order, overlap flags, `--all`;</li><li>**board `--brief`**: at most 10 lines, own PRs first, 5-minute cache, the 5 s timeout and "hub unreachable", silent outside a project and under `HIVE_SESSION`;</li><li>**watch**: each event and its exit code, including `released` and `handover-timeout`, with the findings printed;</li><li>**file**: the standard enforced;</li><li>**project resolution**: no match, several hives;</li><li>not installed, or not joined.</li></ul> | `npm --prefix core test -- member` | fake Io, fake hub | tests pass | core-test.txt | D7 done | `member.ts`, `cli.ts`, `shared/board.ts` |
| V11 | Plugin: only the skill and the SessionStart hook (no PreToolUse, no `hive-*` skills); the hook names the absolute node path and has its timeout; install copies it, with the stamp, to the member config dir; the daemon copies it again after a release change; the build check includes it | `npm --prefix core test -- member-plugin install release` | none | tests pass | core-test.txt | D8 done | `member-plugin/**`, `install.ts`, `daemon.ts`, `release.ts` |
| V12 | Rules and skills text says each change in §3 D3 | `npm --prefix core test -- guard` | none | tests pass | core-test.txt | D3 done | `core/plugin/**` |
| V13 | **Live drill** (human-gated, below) | below | the real hive, hub, GitHub and Claude Code | each step as listed | `test-results/human-claims/drill.md` (sanitized log of commands and observed results) | after PR 3's release is on the drill machine | any change to D2, D4, D6, D7 or D8 after the drill |
| V14 | Deployed board smoke: no token → 401; the member's token → 200 with `inDevelopment` | `curl -s -o /dev/null -w '%{http_code}' <hubUrl>/hives/<owner>/<name>/board`; `hive board` | the deployed hub | 401; then a list | `test-results/human-claims/deployed-smoke.txt` | after PR 2 deploys | a hub redeploy touching board or auth |
| DoD | `npm --prefix core run typecheck`, `npm --prefix core test`, `npm --prefix core run build`, `npm --prefix hub run typecheck`, `npm --prefix hub test`, `npm --prefix hub run build` all pass on each PR's head; the rules change ships in the same PR as the behaviour (D2 and D3 in PR 1) | those commands | none | exit 0 | PR description and `test-results/human-claims/*.txt` | each PR | any later commit on that PR |

**Fixtures.** Core tests use `core/src/io/fake.ts` and hand-built `TrackerSnapshot`s, as `wake.test.ts` does. Hub
tests use the fake GitHub objects of `verifying.test.ts`, an injected `now`, and an in-memory better-sqlite3. The fake
hub for the CLI is a stubbed `fetch` that serves the `shared/board.ts` type. Nothing is provisioned outside the repo,
so nothing needs cleanup.

**Live drill (V13), human-gated.**
- **Prerequisites:**
  - the hub is deployed with PR 2;
  - the drill machine runs PR 3's release, with `hive version` showing it;
  - a member login that is also a hive account;
  - throwaway tickets labelled `low` in a project the owner names for the drill: one `ready-for-agent`, one untriaged,
    and one already open whose title the session can be steered toward as a duplicate.
- **Human actions, in order:**
  1. Open Claude Code in that project's clone, in the terminal and once in the desktop app. Expect the start-up list,
     or "hub unreachable", in both.
  2. Ask "what's available?". Expect the order of work, with overlap flags.
  3. Ask to start the `ready-for-agent` drill ticket. Expect the label, the assignee, the `[CLAIM] … (human)` comment
     and the branch checked out.
     - **3a.** Describe a change that matches the existing duplicate ticket. Expect the session to offer that ticket
       instead of filing (US7).
     - **3b.** Describe a new change. Expect the session to triage it (priority, Touches, and `conflict-risk` or
       `needs-plan` if they apply), file it `ready-for-agent` with `hive file`, and ask "send it to the hive, or start it
       here?" (US6, US8, US10). Answer "send it". Expect the ticket left unclaimed, and the TM to assign it (US11).
     - **3c.** Repeat 3b and answer "start it here". Expect it claimed at once (US12).
     - **3d.** Claim the untriaged drill issue. Expect the session to triage it first, and only then the claim (US14).
       Ask for a change that needs a product call. Expect the session to ask you rather than file a Decision (US9).
  4. For 15 minutes, confirm in `hive status` and `daemon.log` that no session of the member's own account wakes for
     it.
  5. Push a draft PR, then mark it ready. Expect the TM to review it.
  6. Have the TM block it, by a real finding or a seeded one. Expect `hive watch` to wake the session, and the session
     to fix, push and watch again.
     - **6b.** Seed a finding that the member would reject (for example, one that contradicts the ticket). Expect the
       session to stop and ask, not push (US28).
     - **6c.** Seed a finding whose fix needs a product call. Expect the session to ask (US28).
     - **6d.** Deliver a block while the member has a long request in progress. Expect that request to finish before
       the fix starts (US29).
     - **6e.** Close the session while the PR is review-blocked and open a new one in the project. Expect the start-up
       list to lead with "your PR is review-blocked" (US33).
  7. Expect the merger to merge once the PR passes.
  8. Take-over: claim a second drill ticket that an account has started, with `--take-over`. Expect a hand-over pass,
     a `[HANDOVER]` comment, and the member continuing on the account's branch and PR.
  9. Run `hive release` on a third drill ticket. Expect the triagemaster to assign it, with no stall from the human
     `[CLAIM]` (A4).
  10. **ADR 0005, direction one (US43).** On a claimed drill ticket with a pushed branch and an open PR, run
      `hive release` while `hive watch` runs. Expect:
      - `watch` exits `released` and the session stops pushing;
      - the TM assigns the ticket;
      - the account pushes to **that** branch and keeps **that** PR, with no new branch, no new PR and no force-push
        (check this in the PR's commit list and timeline).
- **Post-check:** the drill tickets are closed or released and the branches deleted. `drill.md` is committed on a
  follow-up branch `docs/issue-488-drill`, whose PR says `Refs #488` (A15).

Each PR clears `test-results/` and commits only its own evidence. Evidence from an earlier PR stays in that PR's
history and is linked from the later PR (A15).

The 24 h and 48 h timings are proved by V7's fake clock. V7b proves the real GitHub and panel seams with short thresholds.

**Candidate evidence from planning** (baseline only, not criterion evidence):
- `npm --prefix core test` at `8276992`: 36 files and 674 tests passed (macOS, node 20.20.2).
- `npm --prefix hub test`: **BLOCKED** locally because `vitest` was not found (hub `node_modules` aren't installed;
  run `npm --prefix hub ci` first).

## 6. Rollout, rollback, security

- **Rollout order matters.**
  1. Run V3b, then merge PR 1 and **cut a release**. Every machine must skip claimed tickets before anyone can make a
     claim.
  2. Set the hub's `minRelease` to that tag, then merge PR 2, which the hub deploys itself. `claimsSafe` then
     **enforces** the gate: `hive claim` refuses until every machine with a fresh report runs PR 1's release (A10).
  3. Merge PR 3 and cut a release.

  Hives still on the old bash system can't honour claims. The gate doesn't see them because they don't report to the
  hub, so such a hive must not use human claims until it cuts over. The skill and the PR 3 notes say so.

  Until a machine runs PR 3, it has no claim CLI. The board CLI against an older hub answers 404 "the hub has no
  board: upgrade the hub".
- **Rollback.**
  - Pinning the previous release puts back the old core behaviour. A claimed ticket is then an ordinary assigned
    `ready-for-agent` ticket, so the member's own account could build it. Release open claims before rolling back PR 1
    (`hive release`, or remove the label).
  - Reverting PR 2 removes the routes and the lanes. The quiet clock stops, and claims stay on GitHub.
- **Security** (hub auth, tokens, git automation; a red-team is required by the policy):
  - The member's token goes only over HTTPS to the hive's own hub, never to disk, logs or argv. The hub caches the
    login under a hash of the token, as `/calls` does.
  - The board shows ticket titles and holders to members only. The cache file sits under `~/.claude-hive/cache`.
  - The only new write route is the RELEASE notice. It is member-checked, and it is bound to a fresh claim by the
    sender and to the ticket's earlier holder. It carries fixed text, and it is rate-limited and scrubbed.
  - Every claim, release, take-over and hand-over leaves a GitHub comment, which is the audit trail.
  - Pushing to another holder's branch stays forbidden, except in the two ADR 0005 cases.
  - No force-push on a shared branch, in the rules (§1.2) or in the member skill. The member plugin has no guard, so
    for members this rests on the skill's instruction.
  - The member plugin may load in a hive session that uses the default config dir, but it is inert there. Its hook and
    every write command refuse under `HIVE_SESSION`. The hive's guard and skills never load in members' sessions.
  - Claims are written only under a login the member confirmed (`--as` when that login is also a machine account).
- **Observability.** The hub logs each board refusal and each channel-route use (login, hive, ref; never the token)
  and each quiet-clock action. The CLI's errors name the hub URL and its HTTP status.

## 7. Red-team

Required: this is an epic, and it touches tokens and git automation (branch take-over, pushes to another holder's
branch).

- **Cycle 1:** BLOCKING, 6 findings (B1 to B6), plus 16 advisories. All six were revised. The advisories were folded in
  where they are cited by ID (A1 to A16).
- **Cycle 2:** a fresh reviewer found B1 to B5 RESOLVED and B6 partly resolved. It raised 3 new BLOCKING findings:
  - N1: the hand-over key's end condition had no data source;
  - N2: US28 and US29 were not drilled;
  - N3: the quiet clock had no check against real GitHub or the real panel.

  Each now has a revision: N1 in TD2, N2 in V13 steps 6b to 6e, N3 in V7b. Its advisories are folded in too: TD3
  wording, the back-off label, `released` and `--fresh`, `verifying` skipped, `hive file --issue` and the single-call
  `--claim`, the meaning of "started", and the table layout.
- **Status:** the two-cycle limit is reached. The cycle-2 revisions have **not** been reviewed independently. Before
  approval, the owner either asks for a third review cycle or accepts these revisions by an explicit decision.
