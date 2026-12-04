# Claude Hive puts nothing into project repos

Until 2026-12 the installer copied the hive's scripts, docs and hooks into every project repo (`tools/agents/**` plus
a MANIFEST). Those copies drifted from `main` on every machine and were only refreshed when that project's own merger
merged something. The #320 audit found pickfight and match3 running old versions. From the rebuild on, the hive runs
from the machine's install and the hive's config repo, and hive rules are injected at session start. A project repo
keeps only what its team owns: its `CLAUDE.md`, its Atlas setup and its code. Labels and branch protection are set
through the GitHub API. Atlas stays in the project because it is a separate product with its own installer and drift
control, and it serves people and sessions working without the hive; the hive only checks Atlas's settings.
(Grill rounds 8 and 11.)
