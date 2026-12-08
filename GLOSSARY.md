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
