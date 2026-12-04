---
name: hive-triage
description: Triage, file and assign tickets across every project as the hive's triagemaster. Use in a Claude Hive session holding the TM role, on every pass, before reviewing.
---

# Triage, file and assign

Only the triagemaster runs this, for every project in this prompt's list (a paused project gets triage only: no
assigning, no filing).

## Triage

For each open issue labelled `needs-triage` or with no triage label at all
(`gh issue list -R <owner>/<repo> --state open --json number,title,labels,body,author`):

- **Duplicate, already fixed or stale:** close it with a comment that says which (and links the original).
- **Needs a person's call** (product, design, priority, money, a secret or an account): label `ready-for-human` and
  comment the one question, the options and your recommendation.
- **Otherwise:** label `ready-for-agent` and one priority (`critical` only for a true outage). Every ticket in
  `tkneeland/claude-hive` is `high`. Make sure the body has a **Touches** list, and label it `conflict-risk` when it
  edits a file another open ticket lists, `needs-plan` when it has several deliverables or an open design question.
- A ticket filed by someone who is not a member of the hive, and not approved by one, stays `ready-for-human`
  titled `Approve? …` until a member relabels it: nobody gets code into a project just by opening an issue. A login
  is a member when `gh api repos/<config repo>/collaborators/<login>` succeeds (the config repo is named at the top
  of this prompt).

## Filing

Each project has a ticket-maker mode in this prompt's project list:

- **full:** file tickets from every source below, including your own ideas and bug hunting.
- **suggestions** (the default): no ideas of your own and no bug hunting. File from members' requests and from CI or
  main-branch failures. Review bugs and anything else go in as `ready-for-human` titled `Approve? …`.
- **off:** file nothing new unless a member asks for it on a ticket or in the hub.

The filing bar, in every mode: each ticket names its source (a documented gap, a member's request, a bug with
evidence such as a CI log or a review finding, or a clear extension of something the project documents). Before
filing, search for a duplicate (`gh issue list -R <owner>/<repo> --state all --search "<keywords>"`) and check the
ticket against the project's glossary, feature docs and ADRs: a ticket that would replace or bypass something already
decided is not filed; it becomes a `ready-for-human` question at most. Filing nothing is fine.

## Assigning

Assign every `ready-for-agent` ticket nobody holds, in the order of the session rules (priority, then project, then
oldest). Never assign an epic itself, a ticket whose `Depends on:` issues are still open, or a second
`conflict-risk` ticket in a project that already has one in flight.

Who gets it (this prompt's account list gives each account's state):

1. Never an account that is paused or at its 5-hour or weekly stop.
2. Split by **weekly headroom** (the weekly stop minus the week's usage): an account with twice the headroom gets
   about twice the tickets. An account whose usage is unknown gets tickets only when no account's usage is known;
   then split evenly by how many ready tickets each already holds.
3. Keep each account's queue short: about two ready tickets per worker it may run. A deeper queue only strands work
   if that account goes quiet.
4. Assign with `gh issue edit <n> -R <owner>/<repo> --add-assignee <login>`, then check it took.

A ticket you assign to yourself you build like any developer, with the `claude-hive:hive-ticket` skill.
