# The hive hub: PRD

Status: agreed in a grilling session, 2026-11-19. Instance: SQL Monkey Studios. Build plan: [slices.md](slices.md).

## Problem

The people who run the hive (for SQL Monkey Studios: three account owners) talk to it and watch it through terminals and a
Discord dev channel. Four things hurt:

- **Visibility.** There is no at-a-glance view of what the hive is doing across projects. `hive.sh status` and the outbox
  are terminal-only and per repo.
- **Collisions.** Chatting with Claude in your own terminal competes with the background AT session on the same account.
- **Speed.** The Discord dev channel is slow: `hive-discord.sh watch` polls every 30 s, then a busy session must wake and
  think. Talking to the hive should feel as fast as a terminal.
- **Fragmentation.** Each game has its own Discord server and its own hive install, and studio business (roadmaps, the LLC)
  has no home at all. The hive should feel like one being.

## Goal

One hosted web app where everyone on the team sees the whole hive and talks to it in a shared, fast conversation, for every
game and for studio business. The hive speaks as one voice with one memory. Its name is set per instance; this instance is
**the hive** (renamed from "the SQL Monkey" on 2026-11-20).

## Non-goals

- Driving an account's terminal session remotely. The hive is one being, not a set of sessions you pick from.
- Replacing GitHub as the source of truth, or replacing the public Discord report channels.
- Multi-tenant SaaS. That is a possible future (see "Later"), not v1.
- Private chats. One shared stream only.
- The voice writing code, merging, or acting on external sites (filings, payments).

## Users

Every account owner in the hive's roster (`accounts/<handle>.conf` in any hive repo). Everyone has equal powers.

## Decisions

### Architecture

- **A hosted hub**: one small always-on server per hive instance (Fly.io, about $5/month, owned by the instance owner),
  serving the web app and holding the shared stream. TypeScript end to end: a Node or Bun server, SQLite, a React front
  end that works on phone screens from the start.
- **Login with GitHub.** Allowed if your handle has an `accounts/<handle>.conf` in the studio roster (see One studio hive).
- **GitHub stays the source of truth.** Tickets stay issues, digest answers are written back to the decisions issue, the
  outbox stays a file. With the hub down the hive keeps working and the terminal plus `hive.sh status` stay valid.
- **The hub's secrets**: a fine-grained GitHub token scoped to the instance's repos (read, plus issue comments so the voice
  can file tickets) and each project's private ntfy topic. They live in the hub's env, never in a repo.
- **One hub per instance**, with every instance-specific value (name, roster, projects, secrets) in one config, so a later
  multi-tenant version is a refactor, not a rewrite.
- **The code lives in claude-hive**: `hub/` for the server and web app, the control listener and voice runner shipped to
  every machine with the other hive scripts in `template/tools/agents/`, set up by `install.sh` with `HUB=1`.

### The voice

- A **front-of-house agent**, separate from every AT session. It answers questions from hive state (GitHub, outboxes, usage
  beacons, status) and hands work to the AT sessions through the existing channels (tickets, inbox, private channel). It
  never writes code or merges, so it never collides with a worker.
- It runs on **members' own subscriptions** through Claude Code, on whichever live account has the most weekly headroom
  (from the usage beacons), and hands off when that account runs low or goes silent, like failover.
- The voice host opens an **outbound websocket** to the hub and streams replies token by token. No inbound ports on anyone's
  machine.
- Its **memory lives on the hub** (past conversations, who asked what), so it survives handoffs. `team-memory.md` stays in
  the repos for hive rules.
- It always knows **which tab the speaker has open**, so "the save bug" means the save bug in that game.
- **When no machine can host it** (every laptop asleep), the dashboard still works because the hub reads GitHub and ntfy
  itself; chat says the hive is asleep and queues the message for the next voice host, which answers it first.

### The machine channel (grill rounds 5 and 6, issue #135)

- **Agents talk over the hub, not ntfy.** `ASK`, `ANSWER`, `CLAIM`, `RELEASE`, `USAGE`, `HELLO`, `INFO`, `FIRE` and `TM` between
  the machines' Claude sessions travel the websocket each voice runner already holds. `hive-msg.sh send` and `listen` keep their
  interface; only the transport changed.
- **Humans see it in the Hive log only.** The hub files machine traffic in the project's message table, so the Hive log, the
  usage beacons and the relay read it, and hub chat never does. Chat stays one tab per project plus the studio tab; the
  channel is not a chat for people.
- **ntfy is the fallback and the phone push.** When a machine cannot reach the hub (no link, a refusal, no answer in 4 s) the
  message goes over ntfy as before and nothing is lost. `FIRE` always also goes to ntfy so the owners' phones ring.
- **The quota win is the beacons.** `USAGE` and `HELLO` are most of the traffic; they go hub-only once every roster account
  reads the hub channel, until then to both, so machines on older scripts keep hearing them. The other types go to both for
  now. A message that arrives by both paths is delivered once, on the machines and in the hub's own log.
- **Same login as the voice.** The runner's `gh` token or `HUB_VOICE_TOKEN`; the hub takes the sender from the connection.

### One studio hive (decided 2026-11-20)

- **One roster for the whole studio**, in the private `studio` repo as `accounts/<handle>.conf`. The game repos stop
  holding their own account confs. The hub and every machine read this one list.
- **Any account works on any project.** Each account runs one hive session with checkouts of every game repo, and takes
  the next ticket across projects. The pace governor stays per account, because limits belong to the subscription.
- **One triagemaster, one private channel and one succession order** for the studio, not one per game.
- **Opt out and back in.** Any member can switch an account off (to focus on something else) and back on later, with one
  toggle in the app. It's shared state: everyone sees who's in and who's out. A switched-off account finishes or hands
  back its claims and starts nothing new.
- **The member order is the triagemaster queue.** Any member can reorder the members in the app. The triagemaster is
  the highest account that is in and viable: its machine checked in within the hour and it has 5-hour and weekly usage
  left. When the holder stops being viable the role passes down the list, so someone viable always holds it; with
  nobody viable, the top account that is in keeps it. (Machine side: #58.)
- **Project priority stack.** The order projects get work in is a stack any member can reorder in the app (drag to
  reorder). Workers pick tickets by priority first (critical/high/medium/low), then by project rank (#131).
- **Both live in the `studio` repo** (`hive/accounts-active.conf`, `hive/projects.conf`), and the hub writes them by
  commit with its token. GitHub stays the source of truth, so the hive honours them with the hub down, and every change
  is announced in the shared stream ("Sam moved Pickfight to the top").
- **claude-hive is the source of truth for the hive.** Hive script changes and hive epics live here, in the template, and reach the games through `install.sh`. A game never changes its hive scripts first (#59 brings all three games onto the template).
  Until that lands, the hub reads the union of the game repos' rosters.

### Controls

- **Deterministic actions get buttons; chat is for chatting.** Examples: ticket-maker on/off, switching an account in or
  out. There is no AT/MT button: an account that is in works on its own, one that is out does not and gets no work.
- The toggles are files in each machine's `$HIVE_STATE`, so the hub cannot flip them itself.
  - The **voice runner** on each machine (kept alive by `hive-supervise.sh voice`) takes allowlisted commands from the hub over its authenticated socket. It runs `hive-control.sh`, which calls the matching `hive-*.sh` script, and posts the result back.
  - A project tab's chat question is answered on the project's triagemaster host, with that project's checkout as the working directory and read-only tools (Read, Grep, Glob), so it answers about the code and docs from the files; with no checkout it falls back to the hub state and says so (issue #168). Every ask can also read the hive's own scripts and docs, and the context carries every account's live sessions and a non-null triagemaster record while a TM exists (issue #250).
  - The scripts stay the single source of truth.
  - This replaced the earlier plan of signed commands over the private channel: the socket is already authenticated, so there is no second secret to share.
  - Wire details are in [voice-protocol.md](voice-protocol.md#controls-slice-4-the-hubs-buttons).
- Buttons queue like chat when the target machine is offline.
- **Every action is announced in the shared stream** ("Sam paused the ticket-maker on Pickfight").

### Layout

- **A tab per game**, each showing:
  - the triagemaster, each account's AT/MT mode, and usage and pace (5-hour and weekly)
  - tickets in flight: which agent holds each and its state
  - PRs: review-passed, review-blocked, awaiting merge
  - fires and the outbox stream
  - pending digest decisions, answered inline
    (cards: option chips, recommendation, "then" line, a "Why you are asked" rule footer; settled items collapse into "Decided (n)"; format in template/docs/agents/hive.md, "Ask or decide")
  - incoming Discord reports
  - recent merges and history
  - a **Roadmap** panel (game-specific business: Steam page, release date, marketing beats)
- **A Studio tab** for studio-wide business: the LLC, finances, branding, the business plan.
- **One chat panel** docked on every tab, holding that tab's own conversation: each game's chat is about that game, the hive (claude-hive) has its own tab like a game, with its own tickets, PRs and channel, and the studio tab's is about the company only, with every project in view (owner, 2026-11-25; hive tab #93/#97, 2026-11-26).

### Business

- Studio business lives in a private **`studio` repo**: markdown docs (business plan, LLC checklist) plus issues for
  business tasks. It is a hive project with workers and the ticket-maker off. Each game's roadmap is its epics (issues labelled `epic`, with
  `Depends on: #N`) in that game's repo, shown in the hub as a dependency tree.
- The voice **discusses, plans, drafts and tracks**. Humans do every filing, payment and signature. Legal and tax drafts
  (the operating agreement, how a three-member LLC is taxed) are starting points for an accountant or lawyer.
- **No sensitive identifiers, ever**: no SSNs, EINs, bank or card numbers, in the hub DB, the voice's memory or any repo.
  The hub enforces this with a pattern scrubber (like `hive-msg-leakcheck.sh`), not only a prompt rule. A checklist says
  "EIN obtained ✓", never the EIN.

### Discord and the terminal

- Discord keeps the **public feedback channels only**. Their reports show up in the app. The dev channel retires once the
  app covers it.
- Running `hive-outbox-wait.sh` in your main terminal becomes optional; the app is the default place for outbox lines and
  fires. The terminal stays for hands-on coding in your own session.

## Prerequisite

Remove day/night mode in favour of pace, as a separate claude-hive PR before app work starts, so the app never builds widgets
for it.

## Later

- Shipping the hive as a hosted product where each company gets its own workspace, like a Slack server. If customers' voices
  run on their own Claude subscriptions, check Anthropic's terms for that use at the time.
- A desktop wrapper (Tauri or Electron) if a dock icon is wanted.
