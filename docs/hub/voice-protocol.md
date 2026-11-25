# The voice: wire protocol (slice 2)

Three parts, each its own files:

| Part | Files | Owns |
| --- | --- | --- |
| Hub server | `hub/src/server/voice.ts`, `hub/src/server/chat.ts`, `hub/src/server/scrub.ts`, edits to `db.ts`, `app.ts`, `index.ts`, `config.ts`, `package.json`, tests in `hub/test/` | websocket for voice hosts, chat API, host selection, chat memory in SQLite, the sensitive-identifier scrubber |
| Voice runner | `template/tools/agents/hive-voice.mjs`, `tests/voice.sh` | runs on members' machines, connects out to the hub, answers with Claude Code |
| Web chat panel | `hub/src/web/Chat.tsx`, edits to `App.tsx`, `api.ts`, `styles.css` | one shared chat panel beside every tab |

Shared types are in `hub/src/shared/types.ts` (`ChatMessage`, `VoiceStatus`, `ChatState`, and the `HostToHub` / `HubToHost` unions). Nobody changes them without updating this doc.

## Browser ⇄ hub (session cookie, like the rest of `/api`)

- `GET /api/chat/events`: SSE.
  - On connect, it sends one `event: chat` with a `ChatState` (the last 200 messages plus the voice status).
  - After that it sends:
    - `event: message` with a `ChatMessage` whenever a message is added or changes status;
    - `event: delta` with `{id, text}`, which appends `text` to message `id`'s text while it streams;
    - `event: voice` with a `VoiceStatus`;
    - `event: ping` every 25s.
- `POST /api/chat` with body `{text: string, tab: string}`. `tab` is the open tab: a project id or `"studio"`.
  - Returns `{message: ChatMessage, reply: ChatMessage}`.
  - The reply is a hive message with status `queued` (no host) or `answering`.
  - The text is scrubbed before it is stored. If anything was redacted, `message.redacted` is true and the stored text shows `[redacted]`.

## Voice host ⇄ hub (websocket `GET /voice/ws`)

- Auth, either:
  - `Authorization: GitHub <token>`: the member's own `gh auth token`. The hub asks GitHub's `/user` whose it is (cached 10 minutes by its hash, never stored or logged), accepts roster logins only, and the hello must name that login. This is the default: nothing secret is copied between machines.
  - `Authorization: Bearer <HUB_VOICE_TOKEN>`: a shared secret in the hub env and `$HIVE_STATE/hub.conf`. Optional, for hubs that set it.
- After hello the runner may send `{type: "topics", topics: {"owner/game": "<ntfy topic>"}}`, read from each `~/.claude/hive/<owner>__<game>/<handle>/msg.conf`. The hub adopts a topic only for a project that has none (its env topic and the first report win), stores it in SQLite and starts reading that channel. Topics are never logged or shown.
  - A wrong or missing token is refused (401) before the upgrade.
- JSON text frames. The `type` field picks the shape in `HostToHub` / `HubToHost`.
- The host sends `hello {handle, version}` first. The hub replies `role {active}`.
- **Picking the active host:** exactly one connected host is active.
  - It's the host whose handle has the lowest weekly % in its latest USAGE beacon across all projects. Unknown % sorts last; handle breaks ties.
  - A host that can't answer sorts after every host that can, whatever its %. That means its latest USAGE shows the 5-hour or weekly window at 100% with the reset still ahead, or its last ask errored in the past 30 minutes.
  - Inactive hosts stay connected as standbys.
  - When the active host disconnects or stops answering pings (30s), the next best becomes active and gets `role {active: true}`.
  - The hub re-ranks every 5 minutes, whenever a host connects, and after a failed ask. It moves the role when the active host can't answer and the best standby can, or when the active host's weekly % is 10 points worse than the best standby's. It never moves while a reply is streaming.
  - The triagemaster speaks: the hub ranks the connected hosts by the triagemaster order (the account holding the role on the most projects first), then by weekly %. A triagemaster's runner takes the role as soon as it connects or the role moves to it, with no weekly margin; a host outside that order only speaks when no triagemaster's runner can answer.
  - A host out of usage (its last USAGE shows the 5-hour or weekly window at 100%, or its last ask failed on a usage or spend limit, which benches it for 5 hours) never holds the role, even as the only host. With no host that can answer, the active host steps down and the voice is `asleep`; asks wait in the queue and the re-rank wakes it once a host can answer.
  - An ask that errors on a usage or spend limit goes back to the queue (never shown) for the next host that can answer. Any other error is retried once on the next host that can answer, which takes the role; with no such host the reply shows the error.
  - The runner sends `done` whenever claude produced a result, even if claude then exits non-zero (a SessionEnd hook failing after the answer).
- **Asking:** `ask {id, from, tab, text, context}` goes only to the active host.
  - `id` is the hive reply message's id.
  - `context` is `{hiveName, studioName, tab, project: ProjectState | null, studio: StudioState, history: ChatMessage[]}`, where `history` is the last 30 messages, oldest first.
- **Answering:**
  - the host streams `delta {id, text}` chunks;
  - then sends `done {id, text}`, where `text` is the full answer;
  - or sends `error {id, error}`.
- The hub scrubs every delta and the final text before storing or relaying them.
- **Queueing:** while no host is active, new messages get a `queued` reply and the voice status is `asleep`.
  - When a host becomes active, the hub sends every queued ask, oldest first, one at a time.
  - If the active host drops mid-answer, that reply goes back to `queued` with its partial text cleared, and is re-asked on the next active host.
- One ask at a time per host. The next ask goes out after `done` or `error`.

## The runner (`hive-voice.mjs`)

- Requires Node 20.10+ (run with `node --experimental-websocket` on Node 20; the global WebSocket is built in from Node 22). No npm dependencies.
- Reads `HUB_URL` from env, `$HIVE_STATE/hub.conf` or `hive.conf`; `HUB_VOICE_TOKEN` from env or hub.conf, else signs in with `gh auth token`.
- Its handle comes from `HIVE_HANDLE` (env) or `gh api user -q .login`.
- Reconnects with backoff (1s doubling to 60s).
- Kept alive by `windows/hive-supervise.sh voice` (any OS; macOS and Linux run it in `screen` as `hive-voice-<handle>`). `hive-join.sh` restarts it when `voice-status.json` is over 3 minutes old, and `hive-start.ps1` starts it on Windows. Machines without a `HUB_URL` or a `gh` login skip it.
- For each `ask` it runs: `claude -p --output-format stream-json --include-partial-messages --verbose --model ${HIVE_VOICE_MODEL:-sonnet} --append-system-prompt <voice prompt> --allowedTools "Bash(gh issue create:*)" "Bash(gh issue list:*)" "Bash(gh issue view:*)" "Bash(gh pr list:*)" "Bash(gh pr view:*)"`.
  - The prompt (context JSON plus the question) goes in on stdin.
  - It runs in a scratch dir, never in a repo checkout.
  - It forwards text deltas as `delta`, then `done`.
  - The claude binary is `HIVE_VOICE_CLAUDE` (default `claude`), so tests can fake it.
- **The voice prompt:**
  - You are `<hiveName>`, the one voice of the `<studioName>` hive.
  - Answer from the context; be brief.
  - You may file tickets (`gh issue create` with labels `needs-triage`) in the open project's repo.
  - Never write code, merge, push or change files.
  - Never repeat SSNs, EINs, bank or card numbers.
  - Humans do filings, payments and signatures.
- Logs to `$HIVE_STATE/voice.log`. Never logs the token.

## Relaying to the sessions (the bridge)

The voice can pass a message to the dev sessions.

- **The directive:** it ends its reply with one line per message: `@relay <project id> <handle|tm> <message>`, where `tm` means that project's current triagemaster.
- **When the reply is done, the hub (`hub/src/server/relay.ts`):**
  1. strips those lines from the stored text;
  2. checks the project and that the handle is in the roster;
  3. scrubs the message and caps it at 180 characters;
  4. posts `hub ASK @<handle> [q<id>] <message> (from <member> via the hub)` on the project's channel.
- **Sender:** the sender is `hub`, never a member's handle, because each machine's listener drops messages sent under its own handle.
- **What the chat shows:** in place of each line, the reply shows "Sent to <handle>'s session". At most 3 relays are sent per reply.
- **Waking the session:** the ASK wakes the addressed session the usual way (rule 17). It answers `ANSWER [q<id>] ...`.
- **The answer:** when the hub reads that ANSWER from the addressed handle, the answer joins the chat as a hive message. It is threaded to the reply, and `host` is set to the session's handle.
- **Storage:** open relays live in the `relays` table. Each one is answered once.

## Controls (slice 4: the hub's buttons)

**No action is allowlisted today.** The ticket-maker used to be a button here; it is now a per-game mode in the studio's `hive/ticket-maker.conf` (`full`, `suggestions` or `off`), set from the hub's Ticket-maker panel (`PUT /api/studio/ticket-maker`, studio owner only) and read by every machine from the studio cache. Hosts refuse every control frame. The plumbing below stays for future buttons.

Buttons run on members' machines over the same authenticated socket. There is no second secret and no signing scheme: the bearer token already proves the hub, and only the hub can send on the socket.

- **Press:** `POST /api/projects/:id/control` with `{action, value}` returns 202 with the `Control`.
  - There is no AT/MT button: whether an account works on its own is the studio's in/out switch (`hive/accounts-active.conf`).
  - Anything else is refused with 400 and never reaches a machine.
- **Hub → host:** `control {id, repo, action, value}` goes to the connected runner with the target's handle, active or standby.
  - With no runner for that handle, the press is `queued` and sent on that handle's next `hello`.
  - A press still waiting after 24 hours is `expired`. A newer press for the same switch marks the older one `replaced`.
- **Host → hub:** `control-result {id, ok, state?, error?}`, where `state` is the `hive-control.sh state` output (`{ticketmaker: <mode>}`). The hub ignores a result from any handle other than the target.
- **The runner** checks the verb and value against the same allowlist. It runs `bash <checkout>/hive-control.sh <action> <value>` with `HIVE_ACCOUNT=<handle>` and without the hub token.
  - `<checkout>` is the runner's own project, or the `tools/agents` path that `hive-join.sh` writes to `<hive dir>/<owner__repo>/<handle>/checkout` whenever a session opens in that project.
  - With no checkout, the result is `no <repo> checkout on this machine`.
- **`hive-control.sh`** only answers `state` (`{ticketmaker: <mode>}`). The USAGE beacon carries `tmaker=<mode>`, so a member's card shows a game whose ticket-maker is not full.
- **The chat:** every press is one chat line from the member who pressed it, for example "Sam pressed <button> on Pickfight." The hub revises that line as the press is sent, done, failed, dropped or replaced.
- **Project state:** `ProjectState.controls` lists the presses still waiting plus those finished in the last 10 minutes.

