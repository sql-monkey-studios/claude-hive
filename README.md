# Claude Hive

Claude Hive turns your team's Claude Code accounts into one team that works your GitHub tickets. Each computer in the hive
picks up tickets, builds them, opens pull requests, reviews them and merges what passes. When it needs a person, it asks.

You watch and steer it from one web page, the **hub**. It shows who is building what, asks you the decisions only a person
can make, and has a chat that can answer questions about any machine.

## Quick start

Open Claude Code and paste this in:

```
Set me up on Claude Hive. Read https://raw.githubusercontent.com/sql-monkey-studios/claude-hive/main/docs/SETUP.md and walk me through it one step at a time.
```

Claude checks your tools, gets you into the hive, opens the hub, and (if you want) adds your computer. It runs the commands
for you and tells you when it needs you to do something.

Joining someone's hive? First ask them to add your GitHub username to the hive. That is the only invitation there is.

## Words you'll see

- **Hive**: your team's accounts, computers and projects, working together.
- **Hub**: the hive's web page. It offers a short tour the first time you sign in.
- **Decision**: a question the hive needs a person to answer. Decisions show on each project's tab.
- **Account**: one person's Claude subscription. The hive only spends what you allow in Settings.

## What's in this repo

| Folder | What it is |
| --- | --- |
| `core/` | The program each computer runs (`hive install`, `hive join`, the background daemon) |
| `hub/` | The hub web app |
| `recorder/` | Records and transcribes team voice calls for the hive |
| `game-recorder/` | The screen recorder a desktop game copies in for those calls ([add it to a game](game-recorder/README.md)) |
| `docs/` | Setup guide, design specs and decisions |
| `template/` | The retired first version of the hive ([docs/legacy-template.md](docs/legacy-template.md)) |

Run the tests with `npm test` in `core/` and `hub/`, and `bash game-recorder/tests/run.sh` (Godot 4.6).

<!-- atlas-v3:readme:start -->
## Atlas

This repo uses Atlas, a Claude Code plugin that acts as a shared path for AI-assisted development — generated, customizable policies, guidelines, and guardrails that keep agent-driven work safe and consistent without locking teams into one rigid workflow. Read [`docs/atlas-operators-guide.md`](./docs/atlas-operators-guide.md) for how to work in this repo, in plain language, and the **Atlas** section in [`CLAUDE.md`](./CLAUDE.md) for the policy the agents follow.

Everything Atlas generated here — hooks, the `CLAUDE.md` section, `docs/agents/` — is a **base recommendation**, not fixed policy. Adapt it to this project's actual needs and processes.
<!-- atlas-v3:readme:end -->
