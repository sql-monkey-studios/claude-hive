# Work that changes hands continues on the existing branch and PR

When a human claim ends (released, or two quiet days), the account the triagemaster gives the ticket to pushes to the
member's branch and keeps the member's PR. When a member takes over a ticket an account had started, the member does
the same with the account's. This is the one exception to the hive rule that an account never pushes to another
account's branch. We rejected branching off and opening a fresh PR because it splits review history and re-runs review
from nothing. Two things follow: a human claim's branch must live in the project repo (not a fork) and be named
for the ticket, `<type>/issue-<ticket>-<slug>` like every hive branch, so the hive can tie it to the ticket, and whoever
holds the ticket holds its PR. The holder, not the PR's author, is woken for its blocks, conflicts and rebases.
(Human-claim grill, 2026-12-11.)

Corrected 2026-12-11 (plan OD1, #504): the grill named the branch `<ticket>-<slug>`. But a bare `<n>-<slug>` branch
matched match3's `*` branch protection, which refused every push after the first (match3#252), and the merger can't
read that form.
