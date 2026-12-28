---
name: hive-ticket
description: Build one assigned hive ticket from claim to open PR. Use in a Claude Hive session when starting work on a ready-for-agent ticket assigned to your account.
---

# Build a hive ticket

For one `ready-for-agent` ticket assigned to your account, in project `<owner>/<repo>`, issue `<n>`.

1. **Check it is yours and free.** `gh issue view <n> -R <owner>/<repo> --json assignees,labels,state,comments`.
   Stop if it is closed, not assigned to you, or carries a `[CLAIM]` comment from another account in the last 24
   hours. That claim no longer stops you when a newer comment's first line starts `[RELEASE] <claimer's login>:`, naming
   the account that claimed, and that account or any account in this prompt's accounts list wrote it: continue from the
   old branch's work on your own branch. A PR the claimer left there is a draft: once your own PR is open, close it with a
   comment linking yours. Check its `Depends on:` line: stop if any of those issues is still open. A plain `#N` is in this repo;
   `owner/repo#N` is in another, so check it with `gh issue view <N> -R <owner>/<repo> --json state` (closed means done).
   If it cannot be read, treat it as still open.
2. **Claim it.** `gh issue comment <n> -R <owner>/<repo> --body "[CLAIM] <your login>"`.
   **Taking over from a member.** A `[CLAIM]` from another account stops you (but for the `[RELEASE]` in step 1); a released human claim, or a ticket the TM
   has given you after a member's work on it, does not (the TM's assignment is the hand-over). If a member already has a
   branch and PR for the ticket (named `<n>-<slug>` or `<type>/issue-<n>-<slug>`, in the project repo, never a fork), do
   not branch off and open a new PR (ADR 0005): check that branch out in the worktree (`git worktree add <path> <branch>`
   after the fetch), continue on it, push to it, and keep its PR; if the PR is still a draft run `gh pr ready` when your
   work is done, so it is reviewed. Say in a PR comment that you took it over. This is the one case where you push to
   another account's branch; a branch of another account's (not a member's) is never yours to push to.
   **Handing over.** If the wake says a member took the ticket over (`claimed-by-human`, assigned to someone else), push
   your work-in-progress branch to your own branch, then comment on the ticket, first line exactly `[HANDOVER]`, with where it got
   to, and stop. The comment ends the wake; never touch the member's branch or PR.
   **No workflow scope.** When your account is on this prompt's "No workflow scope" line and the work turns out to need a
   change under `.github/workflows/`, or a push is refused for the `workflow` scope, or the triagemaster asks you to give
   the ticket up for it, give it up at once: stop the ticket's worker and your own work on it. Push only commits that
   change nothing under `.github/workflows/` (GitHub refuses a whole push holding one that does). Make an open PR of yours
   for the ticket a draft (`gh pr ready --undo <pr> -R <owner>/<repo>`), or its new owner is never woken for it. Add the
   workflow file to the ticket's **Touches**, comment on the ticket, first line exactly
   `[RELEASE] <your login>: no workflow scope`, with where it got to and the workflow change still to make, remove
   yourself as assignee (`gh issue edit <n> -R <owner>/<repo> --remove-assignee <your login>`) and send
   `hive msg send RELEASE "#<n>"`. Never open a PR that leaves the workflow change out.
3. **Make a worktree** from the project's checkout, never working in the checkout itself. From the session's folder
   (the hive folder, where `projects/` and `work/` are):
   `git -C projects/<owner>__<repo> fetch origin` then
   `git -C projects/<owner>__<repo> worktree add "$PWD/work/<your login>/<owner>__<repo>/<n>" -b <type>/issue-<n>-<short-slug> origin/<default branch>`,
   where `<type>` is `feat`, `fix`, `docs`, `chore`, `test` or `refactor`. The branch name always has a `/`: a name
   without one can match a repository's `*` branch protection rule, and then every push after the first is refused.
4. **Build it** in that worktree in the hive's build mode (session rules, section 2, item 3): with `/atlas-implement`
   in Atlas mode, test-first with a fresh-context self-review in plain mode. The project's own `CLAUDE.md` (and in
   Atlas mode its Atlas setup) applies there.

   **Change into the worktree first.** Atlas finds its workspace (`.atlas/manifest.json`) from the session's current
   directory and its ancestors only, never from the hive folder, so run from the hive folder `/atlas-implement` stops
   with `ATLAS_SETUP_REQUIRED`. Before any `/atlas-*` command, `cd` into the worktree by its absolute path (the hive
   folder is where step 3 ran, so not `$PWD` a second time) and confirm it in the same call:
   `cd <hive folder>/work/<your login>/<owner>__<repo>/<n> && pwd && ls .atlas/manifest.json`. A worker you start
   begins in the session's current directory, and a `cd` made inside the worker does not persist, so the session
   changes into the worktree first and then starts the worker; build one ticket with Atlas at a time.
   The worktree holds the manifest only when the project tracks `.atlas/manifest.json`. If the `ls` finds none, run no
   `/atlas-*` command: comment on the ticket that the project has no tracked Atlas setup, build as plain mode says
   (session rules, section 2, item 3: its plan for an epic or a `needs-plan` ticket, test-first, the fresh-context
   review, and on risky work the second, attacking review), and say in the PR body that it was built without Atlas.

   **Change back when the build is done.** Steps 3 and 8 use `git -C projects/...` and `"$PWD/work/..."`, which only
   resolve from the hive folder, and the `cd` above persists. After the build, `cd <hive folder>` by its absolute path
   before the next ticket, a new worktree (step 3) or the clean-up (step 8); or write those paths absolute.

   Before you ask a member anything, or stop on a call only a person can make, search the settled log (`hive settled
   search <the question's key words> --project <owner/repo>`, session rules section 2, item 10): a confirmed current
   entry is the answer, so act on it and cite it on the ticket (`Settled: <ref>`).
5. **Open the PR**: push the branch, then `gh pr create -R <owner>/<repo>` with a body that says `Closes #<n>`,
   summarises the change, and lists how it was verified. A PR that only partly fixes the ticket says `Refs #<n>`
   instead and the ticket stays open.
6. **Hand over.** Do not review, label or merge it. The TM reviews it and the merger merges it. Watch it on later
   passes: fix what a `review-blocked` review found, push, and say in a PR comment what you fixed; rebase when an
   `[INTEGRATOR]` comment asks.
7. **Waiting on live verification.** If every PR for the ticket has merged and the ticket stays open only until the
   fix is seen working live (its PRs said `Refs #<n>`, or it says "closes once …"), label it `verifying`:
   `gh issue edit <n> -R <owner>/<repo> --add-label verifying`, and write on the ticket what it waits for (the check, or
   an event such as the next dev call). The wake gate then gives you no pass to work it. The hub closes it once the
   fix runs everywhere and the `Live check: <check id>` named in the ticket (add that line to the ticket body) has passed
   for 24 hours, or at once when it runs everywhere if no check is named. That closing is for the hive's own repo: in any
   other project the hub cannot check the fix live (no `Live check:` line is read). A ticket the hub cannot judge for 24
   hours (7 days when it has asked before) goes to the triagemaster (`needs-triage`, keeping `verifying`); a member is
   never asked whether it is done. Take the label off if more code work turns up.
8. **Clean up** after it merges: `git -C projects/<owner>__<repo> worktree remove "$PWD/work/<your login>/<owner>__<repo>/<n>"`.
