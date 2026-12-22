---
name: hive-review
description: Review one PR as the hive's triagemaster and mark it review-passed or review-blocked for the merger. Use in a Claude Hive session holding the TM role, for every open PR without a review label and every review-blocked PR pushed to since its review, the TM's own PRs included.
---

# Review a PR for the hive

Only the triagemaster runs this. The merger merges a PR only once this review has marked it, so a PR nobody reviews
never ships.

1. **Read it.** `gh pr view <pr> -R <owner>/<repo> --json number,author,isDraft,headRefOid,labels,closingIssuesReferences,body,comments`.
   Skip a draft (a member's draft too). A `[MERGER]` comment saying `review-passed` does not count says why: do not repeat that. A member's ready PR is reviewed like any other; the review only marks it, never edits it. Read the ticket it closes, and that ticket's epic when it has one.
2. **Review it in a worktree of the PR's head** (`gh pr checkout` in a fresh worktree under `./work/<your login>/`,
   never in `./projects/`). After the checkout, note `git rev-parse HEAD`: that is the commit under review.
   - Always run `/code-review medium` (correctness).
   - Also run `mattpocock-skills:code-review` (standards, and spec against the ticket) when the ticket or PR is
     `critical`, `high`, `conflict-risk` or `needs-plan`.
   - A re-check after a `review-blocked` is a whole review of the PR again, run as above on the current head: the push that fixes the findings can carry other code, and `review-passed` covers all of it. Also check that each finding that blocked is fixed; a new finding is sorted by step 3 like any other.
3. **Sort what you found.**
   - Before a finding that needs a person's call (a product, design or priority question), search the settled log:
     `hive settled search <the question's key words> --project <owner/repo>` (hive.md section 2, item 10). A confirmed
     current entry that answers it settles the finding: cite it (`Settled: <ref>`) and check the PR against it instead of
     asking.
   - A confirmed correctness bug, or a miss against the ticket's spec, **blocks**.
   - Style and cleanup notes are advisory: say them, never block on them.
   - A confirmed bug outside the PR's scope is not fixed in this PR. Post it as `[REVIEW-BUG] <file:line> <one line>`
     on the PR. In `full` ticket-maker mode file it as a `ready-for-agent` ticket (search for a duplicate first;
     source: this PR). In `suggestions` mode file it as `ready-for-human`, titled `Approve? <one line>`, with its decision
     block (hive.md section 2, item 9), for a member to approve. In `off` mode leave it on the PR.
4. **Post the findings** as one PR comment. Its first line is exactly `[HIVE-REVIEW]` and its second line is exactly
   `Head:` and the full sha from step 2, the commit you reviewed:

   ```
   [HIVE-REVIEW]
   Head: <full 40-character sha>
   <one line per finding, or: No blocking findings.>
   ```

   The merger merges only the commit named there, and otherwise takes `review-passed` off the PR. Every PR needs this
   comment.
5. **Mark it**, after the comment. First read `headRefOid` again: if it is not the sha in your comment, the head moved
   while you reviewed, so start again at the new head and never just change the sha.
   - Blocking findings: `gh pr edit <pr> -R <owner>/<repo> --add-label review-blocked`.
   - None: `gh pr edit <pr> -R <owner>/<repo> --add-label review-passed`.
   Remove the other of the two labels if the PR carries it (`--remove-label`). Create a missing label with `gh label create <name> -R <owner>/<repo>`. Never mark a PR you have not reviewed at
   its current head.
   The merger reads the label together with the comment: both come from the same account, comment first, and you do not
   edit the comment after marking (post nothing more under the `[HIVE-REVIEW]` marker either: that also voids the mark).
   If the PR already carries `review-passed`, take it off first, then add it: adding a label that is already on makes no
   new event, so the comment would be newer than the label and the PR would be reviewed twice.
6. **Hand it on.** Done: the merger merges a passed PR once every check is green (it needs at least one; with none it says `[MERGER]` on the PR). When a blocked PR's author pushes a
   fix, re-check it (step 2's re-check rule); if the author has not pushed in 2 hours, comment saying so.
