# Claude Hive

Claude Hive runs teams of Claude Code accounts that triage, build and merge work across a team's GitHub repos. This
glossary fixes the words for the team model agreed in the 2026-12-03 grill (`docs/grill-decisions.md`, round 8).

## Language

### Instances and repos

**Claude Hive**:
The generic, installable product in the `claude-hive` repo. It holds no team's data.
_Avoid_: the hive (when you mean the product), hive repo

**Hive**:
One team's instance of Claude Hive, with a name the team chooses. A person can be a member of several hives.
_Avoid_: studio, hive instance

**Config repo**:
The private repo that stores one hive's data: its settings, roster, project list and decisions. It is not a project.
_Avoid_: studio repo, home repo, studio

**Project**:
A repo a hive manages, added through the hub. Claude Hive puts nothing into a project's repo.
_Avoid_: stacked repo, game, hive repo

### People and machines

**Account**:
One GitHub login with its Claude subscription. The roster, limits, succession and permissions apply to accounts.
One person may own several accounts, and the hive does not track who owns which.
_Avoid_: member (when you mean the roster unit), user, handle

**Member**:
An account that is a collaborator on a hive's config repo. Membership is exactly that collaborator access.
_Avoid_: owner list, allowed logins

**Long-lived sign-in**:
A year-long Claude token made by `hive token` (`claude setup-token`) for one account and kept on one machine only. Sessions and chat run on it, so the account's normal Claude login expiring never stops the hive. Check A07 warns 14 days before its estimated end.
_Avoid_: API key, login token

**Machine**:
A computer with Claude Hive installed once. It serves the hives its accounts choose.
_Avoid_: box, host

**Hub**:
The running web app a hive uses for chat, controls and the health light. One hub deployment can serve several
hives, and the person who deploys it runs it.
_Avoid_: site, dashboard, the website

**Studio**:
The company a hive's people run together. Its company-wide work (legal entity, store partner accounts) is a project like any game, never part of the config repo or a game's repo.
_Avoid_: studio (when you mean the hive or its config repo), company tab

### Work

**Decision**:
Something in a project that only a member can settle: an open question the hive raised for a human, or a reported suggestion waiting for approval. Problems the hive handles itself are not decisions.
_Avoid_: needs a human, needs you, approval queue

**Settled decision**:
An answer a member gave to a Decision, or another product or policy call a member made, recorded in the hive's settled log with who decided, when, its source, and what replaced it. It is current until a newer entry supersedes it or a member retracts it. Once a Decision is answered it is a settled decision.
_Avoid_: owner decisions, decision memory, team memory (when you mean an answer)

**Settled log**:
All of a hive's settled decisions, one file per project and one for the hive, in the config repo's `decisions/`. The hub writes it; sessions search it (`hive settled search`) before they raise a Decision.
_Avoid_: decisions log (the folder is `decisions/`, but in speech it is the settled log, so it is never confused with the Decisions panel)

**Team memory**:
A hive's standing preferences for how it works, one dated line each naming who said it, in the config repo's `memory.md`, carried in every session's prompt. Sessions change it only through `hive memory`; the hub writes it.
_Avoid_: settled decision (an answer goes in the settled log), memory PR

**Human claim**:
A member holding a ticket to build it themselves, outside the hive. While it lasts no account is given the ticket or builds it; the member's own session also answers its review. It ends when the member releases it or when it goes quiet.
_Avoid_: assigned to a human, ready for human (that is a decision), manual ticket

**In development**:
A ticket an account or a person holds that is queued, being worked, or blocked in review. A ticket waiting on the triagemaster's review or on the merger is not in development.
_Avoid_: in flight, active, WIP

### Call recording

**Recording session**:
One tester's unbroken stretch of screen recording in one call, from the moment their game starts recording until it stops. The game gives it a random 32-hex id and numbers its segments from 0. Ticking the box again, or joining another call, starts a new one.
_Avoid_: session (alone, when you could mean a Claude Code session), recording (when you mean one video file)

**Segment**:
One video file of about a minute of a recording session, uploaded on its own with its sequence number, start time and length. Time with no segment (a minimized window, a dropped upload) is a gap.
_Avoid_: chunk, clip, part
