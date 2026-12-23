---
name: hive-review
description: Review one PR as the hive's triagemaster and mark it review-passed or review-blocked for the merger. Use in a Claude Hive session holding the TM role, for every open PR without a review label and every review-blocked PR pushed to since its review, the TM's own PRs included.
---

# Review a PR for the hive

Only the triagemaster runs this. The merger merges a PR only once this review has marked it, so a PR nobody reviews
never ships.

1. **Read it.** `gh pr view <pr> -R <owner>/<repo> --json number,author,isDraft,state,baseRefName,headRefOid,mergeCommit,changedFiles,labels,closingIssuesReferences,body,comments`.
   Skip a draft (a member's draft too). A `[MERGER]` comment saying `review-passed` does not count says why: do not repeat that. A member's ready PR is reviewed like any other; the review only marks it, never edits it. Read the ticket it closes, and that ticket's epic when it has one.
2. **Pin what you review, then read it.** The commit under review is `<head sha>`: `headRefOid` from step 1. Check it out
   in a fresh worktree under `./work/<your login>/`, never in `./projects/`. The shell blocks below need bash (Git Bash on
   Windows, never PowerShell). From the hive folder:

   ```sh
   git -C projects/<owner>__<repo> fetch origin
   git -C projects/<owner>__<repo> fetch origin pull/<pr>/head
   git -C projects/<owner>__<repo> worktree remove --force "$PWD/work/<your login>/<owner>__<repo>/rv-<pr>" 2>/dev/null || true
   git -C projects/<owner>__<repo> worktree add --detach "$PWD/work/<your login>/<owner>__<repo>/rv-<pr>" <head sha>
   ```

   Then, in one shell call, list what changed, both ways:

   ```sh
   wt="$PWD/work/<your login>/<owner>__<repo>/rv-<pr>"
   git -C "$wt" rev-parse HEAD
   base=$(git -C "$wt" merge-base <base tip> <head sha>)
   echo "base $base"
   git -C "$wt" diff --no-renames --name-only -z "$base" <head sha> | tr '\0' '\n'
   diff <(git -C "$wt" diff --no-renames --name-only -z "$base" <head sha> | tr '\0' '\n' | sort) \
        <(gh api repos/<owner>/<repo>/pulls/<pr>/files --paginate --jq '.[] | .filename, (select(.status == "renamed") | .previous_filename)' | sort) && echo SAME
   ```

   The `git rev-parse HEAD` in it must print `<head sha>`: that is the commit under review.

   `<base tip>` is `origin/<baseRefName>`. For a PR already merged it is `<mergeCommit oid>^1`: the default branch now
   holds the PR, so against `origin/<baseRefName>` its diff is empty.
   **The list must end in `SAME`, with at least one file.** Anything else (another file, a missing one, nothing at all)
   means you are not looking at this PR: find out why (the head moved, the wrong repo or folder) before you read on.
   Only a PR past 3000 files, where GitHub's list stops short, may differ, and then only by `<` lines.

   **Read that diff yourself:** `git -C <worktree path> diff --no-ext-diff --no-textconv <base sha> <head sha>`, all of it. When it is too long to
   show at once, read it file by file (add `-- <path>`): a cut-off diff has not been read. `$wt` and `$base` do not last
   past their shell call, so spell out the worktree's absolute path and the printed `<base sha>`. Every file you open for
   context, listed or not, is under that path.
   **A file shown as `Binary files differ` has not been read.** The PR's own `.gitattributes` can make any file show that
   way: read it with `git diff --text` unless it truly holds an image, a sound or other data (check the content, not the
   name).
   Never run `/code-review`: it runs in a forked context that can read another folder or a neighbouring PR's worktree,
   and it is one more worker.
   - Always review correctness: for each hunk, read the code around it, the callers of what changed and its tests, and
     look for wrong logic, missed cases, error paths, lost behaviour and security holes. Confirm a finding before it
     blocks.
   - If this session wrote the PR, give the reading to one fresh worker when one is free: the worktree's path, both
     shas, the ticket and the rules in this step. Its report names the changed files it read: every file in the list
     above must be there.
   - Also run `mattpocock-skills:code-review` (standards, and spec against the ticket) when the ticket or PR is
     `critical`, `high`, `conflict-risk` or `needs-plan`. Give it `<base sha>` as the fixed point, and tell it and its
     sub-agents that the only diff is `git -C <worktree path> diff --no-ext-diff --no-textconv <base sha> <head sha>`: they
     start in another folder. Give them the `Binary files differ` rule above too.
     Its sub-agents are workers: with fewer than two free, check both axes yourself instead of starting them. Discard a
     report on another diff: one that says it found nothing to compare, or describes changes this diff does not hold.
   - A re-check after a `review-blocked` is a whole review of the PR again, run as above on the current head: the push that fixes the findings can carry other code, and `review-passed` covers all of it. Also check that each finding that blocked is fixed; a new finding is sorted by step 3 like any other.
3. **Sort what you found.**
   - Before a finding that needs a person's call (a product, design or priority question), search the settled log:
     `hive settled search <the question's key words> --project <owner/repo>` (hive.md section 2, item 10). A confirmed
     current entry that answers it settles the finding: cite it (`Settled: <ref>`) and check the PR against it instead of
     asking.
   - A confirmed correctness bug, or a miss against the ticket's spec, **blocks**. A breakage this PR causes counts
     wherever it shows, also in a file the PR does not touch.
   - Style and cleanup notes are advisory: say them, never block on them.
   - A confirmed bug outside the PR's scope is not fixed in this PR. Post it as `[REVIEW-BUG] <file:line> <one line>`
     on the PR. In `full` and `suggestions` ticket-maker mode, search for a duplicate, then file it (source: this PR): a
     cut-and-dry bug (the `claude-hive:hive-triage` skill, Filing) as `ready-for-agent` with a priority, without asking;
     any other as `ready-for-human`, titled `Approve? <one line>`, with its decision block (hive.md section 2, item 9).
     In `off` mode leave it on the PR.
4. **Post the findings** as one PR comment. Its first line is exactly `[HIVE-REVIEW]` and its second line is exactly
   `Head:` and the full `<head sha>` from step 2, the commit you reviewed. The third says what you read:

   ```
   [HIVE-REVIEW]
   Head: <full 40-character sha>
   Read: <number of files> files, base <base sha>
   <one line per finding, or: No blocking findings.>
   ```

   The merger merges only the commit named there, and otherwise takes `review-passed` off the PR. Every PR needs this
   comment.
5. **Mark it**, after the comment. First check that you read the right diff: step 2's list ended in `SAME` (or is the
   3000-file case) for this head, it holds at least the PR's `changedFiles` files (a rename is two), and you or your
   worker read the diff of each. If not, do not mark it: go back to step 2. Then read `headRefOid` and `baseRefName`
   again: if the head is not the sha in your comment, or the base branch is not the one you reviewed against, the PR
   moved while you reviewed, so start again from step 1 and never just change the sha.
   - Blocking findings: `gh pr edit <pr> -R <owner>/<repo> --add-label review-blocked`.
   - None: `gh pr edit <pr> -R <owner>/<repo> --add-label review-passed`.
   Remove the other of the two labels if the PR carries it (`--remove-label`). Create a missing label with `gh label create <name> -R <owner>/<repo>`. Never mark a PR you have not reviewed at
   its current head.
   The merger reads the label together with the comment: both come from the same account, comment first, and you do not
   edit the comment after marking (post nothing more under the `[HIVE-REVIEW]` marker either: that also voids the mark).
   A change of the PR's base branch voids it too: review again and post a new comment, never edit the old one.
   If the PR already carries `review-passed`, take it off first, then add it: adding a label that is already on makes no
   new event, so the comment would be newer than the label and the PR would be reviewed twice.
6. **Hand it on.** Remove the review worktree
   (`git -C projects/<owner>__<repo> worktree remove --force "$PWD/work/<your login>/<owner>__<repo>/rv-<pr>"`). The merger merges a passed PR once every check is green (it needs at least one; with none it says `[MERGER]` on the PR). When a blocked PR's author pushes a
   fix, re-check it (step 2's re-check rule); if the author has not pushed in 2 hours, comment saying so.
