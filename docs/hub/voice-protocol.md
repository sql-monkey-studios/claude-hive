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

- Auth: header `Authorization: Bearer <HUB_VOICE_TOKEN>`. The hub env holds the token; on each machine it's in `$HIVE_STATE/hub.conf` as `HUB_VOICE_TOKEN=`, next to `HUB_URL=`.
  - A wrong or missing token is refused (401) before the upgrade.
- JSON text frames. The `type` field picks the shape in `HostToHub` / `HubToHost`.
- The host sends `hello {handle, version}` first. The hub replies `role {active}`.
- **Picking the active host:** exactly one connected host is active.
  - It's the host whose handle has the lowest weekly % in its latest USAGE beacon across all projects. Unknown % sorts last; handle breaks ties.
  - Inactive hosts stay connected as standbys.
  - When the active host disconnects or stops answering pings (30s), the next best becomes active and gets `role {active: true}`.
  - Every 5 minutes the hub re-ranks. It moves the role only when the active host's weekly % is 10 points worse than the best standby's, and never while a reply is streaming.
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
- Reads `HUB_URL` and `HUB_VOICE_TOKEN` from `$HIVE_STATE/hub.conf` (or env).
- Its handle comes from `HIVE_HANDLE` (env) or `gh api user -q .login`.
- Reconnects with backoff (1s doubling to 60s).
- Kept alive by `windows/hive-supervise.sh voice` (any OS; macOS and Linux run it in `screen` as `hive-voice-<handle>`). `hive-join.sh` restarts it when `voice-status.json` is over 3 minutes old, and `hive-start.ps1` starts it on Windows. Machines without a `hub.conf` skip it.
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
