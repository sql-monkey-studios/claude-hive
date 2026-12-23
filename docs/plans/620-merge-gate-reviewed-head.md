# The merge gate merges only the head that was reviewed: technical plan (issue #620)

Status: **draft**, planned at `a1682ef` (main, with #621 merged, as the triage comment asked).
The stable contract is issue #620. This plan does not restate it; it says how the reviewed head is pinned, what changes,
in what order, and how each part is proved. No decision is left for a member.

## 1. Design

**The pin.** The findings comment names the commit that was reviewed. Its first line stays exactly `[HIVE-REVIEW]`
(`isReviewComment` is unchanged); the next non-blank line is `Head: <full 40-character sha>`.

**The rule.** For every PR, conflict-risk or not, a `review-passed` label counts only when all of these hold:

1. **Who.** The account that last added the label is not the PR's author, unless the author is the account the merger
   runs as (the triagemaster's own PR, as today).
2. **Which review.** That same account has a `[HIVE-REVIEW]` comment on the PR; its newest one is used. Tying the comment
   to the labeller is what makes the comment trustworthy: anybody can comment on a public repo, only an account with
   triage access can label.
3. **Which head.** That comment's `Head:` equals the head the merger is about to merge (`--match-head-commit` then pins it).
4. **Order.** That comment was last edited no later than the label went on (equal seconds count: real reviews comment one
   second before they label). This stops two merges: a label left from an earlier pass being read together with a newer
   comment whose blocking label is not on yet, and a comment whose `Head:` was edited after the verdict.

| Case | Verdict | Why |
|---|---|---|
| A read fails, or the answer is not JSON | `skip` | Fails closed, retried next pass, as today |
| `review-passed` has no labeled event | `skip` | As today |
| Any of rules 1 to 4 fails, or the labeller is unknown | `stale` with its own reason | The merger takes `review-passed` off |

**Why `stale` and not `skip` for a self-pass.** The triagemaster wakes only for a PR with no review label (`wake.ts`). A
skip would leave the label on and park the PR for good. That matters more now that the rule covers every PR: a
triagemaster's own passed PR, still waiting on checks when the role moves to another account, would otherwise never merge.
This changes today's conflict-risk self-pass from `skip` to `stale`.

**What goes away.** The committer-date test (`headCommittedAt`): an exact sha match replaces it, and it also misjudged a
commit with a future date. The conflict-risk branch of the gate (`conflictRisk`, `findingsPosted`, `branchIssue`): the
new rule asks of every PR more than that branch asked of conflict-risk ones, so it can never decide anything. The
`conflict-risk` label itself, its triage rules and check P03 stay. Grill R2 item 6 (the triagemaster's own PR passes with
its findings posted) still holds, for all its PRs.

**Not chosen.**
- `headPushedAt` for the gate: GitHub gives no push time, and it falls back to the commit date with no check suites.
- GitHub's own PR reviews (`commit_id`): GitHub refuses an approval of one's own PR, so the triagemaster's own PRs could not pass.
- Trusting `author_association` on the comment: weaker than matching the labeller, and one more thing to read.

## 2. Scope

| File | Change |
|---|---|
| `core/src/tracker.ts` | Add `reviewedHead(body)` beside `isReviewComment` |
| `core/src/merge.ts` | New rule in `judge`; `GateReads` becomes `reviewPassed` and `newestReview(by)`; dead reads removed |
| `core/plugin/skills/hive-review/SKILL.md` | Steps 2, 4 and 5: take, write and compare the sha |
| `core/plugin/rules/hive.md` | Section 1 item 2 (the gate); section 4 item 3 (a self-pass is taken off) |
| `docs/spec/core.md` | Module 15 row: the gate names the reviewed head; drop "conflict-risk hold" |
| `core/test/merge.test.ts`, `tracker.test.ts`, `guard.test.ts` | Section 5 |
| `test-results/620/` | Evidence |

**Excluded.**
- The re-check wake (`pushedSinceBlock`, `headPushedAt`). Its gap (a commit older than the verdict in a repo with no check
  suites) cannot merge anything: the PR is `review-blocked`, has no checks, and the 2-hour stall wake still brings the
  triagemaster to it. Comparing `Head:` there would also wake the triagemaster on a `review-blocked` a member put on by
  hand after a newer push, and its re-check could take that block off.
- The retired `template/` (rules, scripts, tests) and `tests/`. `planning.md` asks for a template edit when the template's
  rules or scripts change; the live rules are `core/plugin/rules/hive.md`. #615 and #621 did the same.
- An account with write access that sets out to forge a review: it can already merge. The gate guards against mistakes.
- A ticket's holder who did not open its PR (a taken-over branch) passing it: the gate compares the labeller with the PR's
  author only, as #620 asks. The rule text forbids it (step 5).
- A PR whose base branch is changed after its review: the head is still the one reviewed. Unchanged from today.

## 3. Steps

One deliverable, in this order, one PR (`Closes #620`). Test-first: write step 1's tests, see them fail, then the code.

1. **Tests that reproduce both** in `core/test/merge.test.ts` (section 5, V1 and V2). Make the base fixture's `headSha` a
   40-character sha, with a review comment by `carol` naming it. The merge-pass world must answer
   `issues/9/comments` with that comment (`user.login`, `created_at`, `updated_at`), and the #613 `comments()` helper must
   keep it in front of the bodies it adds, or those tests stop at `stale` before the check rules they test. New heads used
   in #613 tests need a review of their own. The #613 case "a comment that could not be read" needs a call-counting
   answer: the gate's own comment read works, the next read (`tellNoChecks`) gives HTTP 502, and the recovery answer holds
   the review. Do not delete it: it is the only test of that failure. Keep the `repos/<repo>/commits/` answer with its
   early date in V1's pass, with a comment saying why: without it the old code would not have merged there.
2. **`reviewedHead`** in `tracker.ts`:

   ```ts
   /** the commit a findings comment says it reviewed: `Head: <40-character sha>` on the first non-blank line after the marker; null when it names none (#620) */
   export function reviewedHead(body: string): string | null
   ```

   Returns null unless `isReviewComment(body)`. Accepts CRLF, blank lines after the marker, backticks round the sha and
   upper case (returned in lower case). A short sha, or a `Head:` line further down, is null.
3. **The gate** in `merge.ts`:

   ```ts
   export interface GateReads {
     reviewPassed(): Promise<Result<{ at: string; by: string } | null>>;
     /** the newest REVIEW_MARKER comment by this login: the head it names and when it was last edited; null when there is none */
     newestReview(by: string): Promise<Result<{ head: string | null; at: string } | null>>;
   }
   ```

   - `newestReview` reads `issues/<n>/comments --paginate --slurp`, keeps `isReviewComment` bodies by that login, takes the
     newest by `created_at`, and returns `at` from `updated_at`. A comment with no user never matches.
   - Compare logins without case. Write the order test so an unreadable date fails it:
     `!(Date.parse(review.at) <= Date.parse(passed.at))` is stale.
   - Keep the order of the gate: draft, head, conflict, mergeable, labels, then rules 1 to 4, then checks. The self-pass
     test comes before the comment read. The #613 grace and `tell` are unchanged.
   - Each stale reason says what was wrong (self-pass, no comment, no `Head:`, other head with both short shas, comment
     newer than the label), because it is the merger's log line.
   - Delete `headCommittedAt`, `conflictRisk`, `findingsPosted`, `branchIssue` and their tests; rewrite the comments on
     `judge` and on the `stale` verdict.
4. **The skill** (`hive-review/SKILL.md`):
   - Step 2: after `gh pr checkout`, note `git rev-parse HEAD`: that is the commit under review.
   - Step 4: first line exactly `[HIVE-REVIEW]`, second line exactly `Head: <that full sha>`, then the findings or
     `No blocking findings.`, shown as a literal template. Say why: the merger merges only the commit named there, and takes
     `review-passed` off otherwise. It applies to every PR (the "needs this comment for the TM's own conflict-risk PRs" sentence goes).
   - Step 5: before marking, read `headRefOid` again; if it is not the sha in the comment, start again at the new head and
     never just change the sha. Comment and label come from the same account, comment first; do not edit the comment
     after marking (post nothing more under the marker either: that also voids the mark).
   - Step 5: if the PR already carries `review-passed`, take it off first, then add it. Adding a label that is already on
     makes no new event, so the comment would be newer than the label and the PR would be reviewed twice.
   - Keep the #612 sentences that `guard.test.ts` pins.
5. **The rules** (`hive.md`): section 1 item 2 says the gate needs `review-passed` added by an account other than the PR's
   author (the triagemaster's own PR excepted), together with that account's `[HIVE-REVIEW]` comment naming the PR's
   current head; otherwise the merger takes the label off and the PR is reviewed again. Section 4 item 3: after "Never
   review or label your own PR", add that this covers a PR you hold whoever opened it, and that the merger takes off a
   `review-passed` its author added. In section 1 item 2 also drop "and conflict-risk work in order": the merger has never
   ordered anything; ordering is the triagemaster's (section 3).
6. **Spec row**, then full verification and evidence.

**Added after the code review.** When the merger takes `review-passed` off, it says why in a `[MERGER]` comment on the
PR (once per head and reason), so a reviewer whose comment the gate refused can see what to fix.

## 4. Rollout

- Merger, skill and rules ship in one release, so a machine moves to all three together.
- A PR passed before the upgrade and not yet merged has no `Head:` line: the merger takes its label off and it is reviewed
  once more. The same happens to a review written by a session that started on the old release. No data to migrate.
- A review that keeps leaving out `Head:` would be reviewed again and again. It shows as the merger's log line and as a
  red P07 (a PR waiting on the gate over 2 hours); V6 pins the skill text against it.
- A member who adds `review-passed` by hand with no review comment no longer gets a merge; the triagemaster reviews the PR.
  That is what #620 asks for.
- Rollback: move the release pin back. The older gate ignores the `Head:` line.

## 5. Verification

Run surface: local, with read-only calls to the real GitHub, then the live hive after release. Clear `test-results/`
first (`testing.md`), then save output in `test-results/620/evidence.md`.
Commands run from the repo root: `npm --prefix core ci`, then `npm --prefix core test`, `npm --prefix core run typecheck`,
`npm --prefix core run build`. While working: `cd core && npx vitest run test/merge.test.ts test/tracker.test.ts test/guard.test.ts`.

| ID | Covers | Check | Expected | Earliest | Invalidated by |
|---|---|---|---|---|---|
| V1 | Done-when 1 and 3 | `merge.test.ts`: review names head A, label after it; the PR's head is B, committed before the label. In `judge` and in a whole `mergePass` | `stale`; the pass runs `--remove-label review-passed` and no `gh pr merge` | step 3 | `merge.ts`, `tracker.ts` |
| V2 | Done-when 2 and 3 | `merge.test.ts`: author adds the label on a plain PR, with and without their own review comment naming the head; the triagemaster's own PR with a comment, and without | author: `stale` both times; triagemaster: `merge`, then `stale` | step 3 | `merge.ts` |
| V3 | Rules 2 and 4, fail closed | `merge.test.ts`: comment only by a third account; comment edited after the label; newer comment after the label; same second; unreadable date; unknown labeller; each read failing or not JSON; login in other case | only "same second" and "other case" merge; failed reads `skip`; the rest `stale` | step 3 | `merge.ts` |
| V4 | The parser | `tracker.test.ts`: every accepted and refused form in step 2 | as listed | step 2 | `reviewedHead` |
| V5 | No regression | Existing gate, #560, #561, #613, #432 tests, whole core suite, typecheck, build | all pass | step 6 | any `core/` change |
| V6 | The skill writes it | `guard.test.ts`: the skill holds the two-line template and the "take it off first" rule, and `reviewedHead` reads the sha from it once the placeholder is filled in; `hive.md` says the head must match | pass | step 4 | skill, rules, parser |
| V7 | Real GitHub answers | With the built core and the real `gh`, call `githubReads(...)` for merged PRs #621 and #615. Reads only: never call `mergePass` | `reviewPassed` gives `tommykneeland` and `tkneeland`; `newestReview` for that login gives `head: null` and a time not after the label's. Then put `Head: <#621's headRefOid>` in as line 2 of its real comment, in memory, and run that answer through `githubReads` and `judge` with a hand-built open, green `Pr` for that head: `merge`; with another head: `stale` | step 3 | `githubReads` |
| V8 | Live, after release | On the first PR merged by the new release: its `[HIVE-REVIEW]` comment, `headRefOid` and the merger's log | the `Head:` line equals the merged head | after release | a later release |

V8 cannot be done before the merge. No human action is needed: releases are automatic, and whoever holds the ticket then
reads the first merged PR. No fixtures, accounts or cleanup.

**Candidate evidence from planning** (commit `a1682ef`, node on macOS, 2026-12-22; invalidated by any change to `merge.ts`)
- Both gaps reproduce: a throwaway test calling `judge()` with an early commit date and a later label, by `tm` and then by
  the author on a PR that is not conflict-risk, got `merge` both times.
- Baseline: `merge`, `tracker`, `guard` and `wake` tests, 198 passed.
- Real data for V7: on #621, #619 and #615 the review comment and the label come from the same account, comment one second
  before the label, `updated_at` equal to `created_at`.

## 6. Review

Red team: required (automation that merges). Run once on 2026-12-22 by a fresh reviewer: **passed**, no blocking finding,
five warnings, all taken into the plan above after the review:

| Warning | Where it went |
|---|---|
| The #613 "could not be read" test cannot pass as written | Step 1 |
| Marking a PR that still carries `review-passed` makes no label event, so it is reviewed twice | Step 4, V6 |
| `hive.md` would still say the merger orders conflict-risk work | Step 5 |
| A holder who did not open the PR can still pass it | Excluded, step 5 |
| V1 and V7 proved less than they seemed to | Step 1, V7 |

It also checked real data: on the last 40 merged PRs the account that added `review-passed` always had a `[HIVE-REVIEW]`
comment at least one second older than the label and never edited, and on the last 100 PRs the head the merger reads
equalled `headRefOid`.
