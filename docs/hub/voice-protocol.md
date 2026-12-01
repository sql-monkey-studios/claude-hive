# The voice: wire protocol (slice 2)

Three parts, each its own files:

| Part | Files | Owns |
| --- | --- | --- |
| Hub server | `hub/src/server/voice.ts`, `hub/src/server/chat.ts`, `hub/src/server/scrub.ts`, edits to `db.ts`, `app.ts`, `index.ts`, `config.ts`, `package.json`, tests in `hub/test/` | websocket for voice hosts, chat API, host selection, chat memory in SQLite, the sensitive-identifier scrubber |
| Voice runner | `template/tools/agents/hive-voice.mjs`, `tests/voice.sh` | runs on members' machines, connects out to the hub, answers with Claude Code |
| Web chat panel | `hub/src/web/Chat.tsx`, edits to `App.tsx`, `api.ts`, `styles.css` | the chat panel docked on every tab, one conversation per tab |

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
- **Presence (issues #129, #185):** the hub also sends `presence {at, seen, ticks?, tm?}` to every connected runner right after its hello and on every 30-second liveness tick: `seen` maps each handle the hub knows to the epoch second its runner was last connected (`at` for a connected one); `ticks` maps each handle to its newest TM tick (hub clock); `tm` maps each repo to the hub's triagemaster verdict (`null` when none). The runner writes `seen` as `<handle> <epoch>` lines to `peer-presence.txt` (informational: presence is no longer a triagemaster input), `ticks` to `peer-ticks.txt` (a `# hub <at> shift <s>` header, then `<handle> <epoch>` shifted to the machine's clock by `s = local now - at`), and the verdict for each project to `hub-tm.txt`, in its state folder and in each other project state folder of its handle. `hive-succession.sh` adopts `hub-tm.txt` while it is under 10 minutes old (hive.md "TM liveness").
- **Tick (issue #185):** the runner sends `{type: "tick"}` when `$HIVE_STATE/tm-tick` (written by `hive-tm-tick.sh` while the account's TM loop is healthy) is under 2 minutes old and newer than the last tick it sent; it checks every 30 seconds and on every connect. The hub ignores a tick from a handle not in its allowed set, stamps it with its own clock, stores it in SQLite (`tm_ticks`, so a restart keeps it), recomputes the verdict per repo with `tmHolder` (`hub/src/shared/tmliveness.ts`) and pushes the next `presence`. A tick costs no ntfy message.
- **Machine channel (issue #135).** Agent-to-agent traffic (`hive-msg.sh send` / `listen`) moves onto this socket; ntfy stays the fallback and the phone push (hive.md "Machine channel"). It is never chat: the hub files it in the project's message table like an ntfy message, so it shows in the Hive log, feeds the usage beacons and the relay, and nowhere else.
  - **Runner to hub:** `msg {id, repo, mtype, text}` for each `$HIVE_STATE/hub-outbox/<id>.msg` (`<repo>\t<TYPE>\t<text>`; the repo is the one of the state folder it sits in), and `cap {repos}` listing the repos that have a listener alive (`hub-listen-alive` under 60 s old in that repo's folder; sent at connect and every 5 minutes). The hub takes the sender from the connection, never the frame; accepts roster handles, the types CLAIM RELEASE USAGE ASK ANSWER INFO FIRE HELLO TM (not TICK), a known repo (a project or the studio), text capped at 300 characters with control characters blanked, and at most 120 a minute per runner.
  - **Hub to runner:** `msg-ack {id, ok, legacy?, error?}` for every `msg` (ok false: unknown repo, bad type, rate limit, off the roster, no channel; the script then uses ntfy). `legacy` is how many roster accounts, other than the sender, have no `cap` for THIS repo in the last 15 minutes (the hub keeps it in SQLite, per handle and repo; each repo carries its own tools/agents, so versions drift, and a stopped or rolled-back listener stops counting): while it is above 0 the sender also posts beacons to ntfy. A stored message is fanned out as `msg {id: "hv-<handle>-<id>", repo, from, mtype, text, at}` to every other connected runner, and the last 2 hours of hub-origin messages (other senders) are replayed at hello with `replay: true`. A resent id is acked again and stored once.
  - **On the machine:** the runner writes `hub-link` (`up|down <epoch>`, every 10 s while connected), answers each outbox file with `<id>.ack` (`ok <legacy>` or `no <why>`), drops outbox files older than 30 s unsent, and appends each incoming message to `hub-inbox.log` (`<id>|<epoch>|<from>|<TYPE>|<text>`) of every project folder of that repo.
  - **Dedupe:** the sender gives each message one id (the outbox id) and sends it with both copies: the hub row is `hv-<handle>-<id>`, the ntfy copy carries an `m-<id>` tag (old receivers ignore tags). The sender also cuts the text once, before either path, to what fits an ntfy line with its `[sN/M]` suffix, so both copies carry the same text. The hub stores a message sent both ways once: an ntfy message with a tag claims the row with that id (`machine_twin`); one without (an older sender) claims an unclaimed row from the same sender with the same type and first 200 characters within 300 s. The claim records the ntfy id, and the ntfy stream resumes from the newest id of either kind, so a reconnect or hub restart never stores a claimed copy again.
- **Tabs and speakers:** every chat tab is its own conversation: one per game (its project id) and `studio`, for the hive itself and the studio as a whole. Each tab has its own speaker, and tabs are answered in parallel, so two members talking about two games never wait on each other. The status's `speakers` maps each tab to the handle answering it; a tab missing there is asleep. `host` is the studio's speaker (for older pages).
  - A game's speaker is its triagemaster when that runner is connected and can answer. The studio's is the triagemaster holding the most games. Otherwise it is the connected host with the lowest weekly % in its latest USAGE beacon; unknown % sorts last, handle breaks ties. A triagemaster takes its tab as soon as it connects or the role moves to it, with no weekly margin.
  - The hub re-picks every tab's speaker every 5 minutes, whenever a host connects or drops, and after each ask. A speaker moves only when it can't answer and another host can (a lower weekly % alone never moves it, and there is no switch-margin setting); the triagemaster always takes its tab. It never moves while that tab's reply is streaming.
  - A host out of usage (its last USAGE shows the 5-hour or weekly window at 100% with the reset ahead, or its last ask failed on a usage or spend limit, which benches it for 5 hours) never speaks, even as the only host. With no host that can answer, the tab is `asleep`: its asks wait in the queue and the re-pick wakes it once a host can answer.
  - A host whose last ask failed for another reason is the last choice for 30 minutes: it answers only when no other host can.
  - Each host gets `role {active}`: true while it speaks for at least one tab. Hosts speaking for none stay connected as standbys.
  - An ask that errors on a usage or spend limit goes back to the queue (never shown) for the next host that can answer. Any other error is retried once on the next host that can answer; with no such host the reply shows the error.
  - The runner sends `done` whenever claude produced a result, even if claude then exits non-zero (a SessionEnd hook failing after the answer).
- **Summarizing (issue #178):** `summarize {id, prompt}` goes to one connected host (the project's triagemaster first, then the usual ranking; never a spent or recently failed host) for the What's new headline. The runner answers with one plain `claude -p --output-format text` run, no tools, 60 s, and replies `summary {id, text}` or `summary {id, error}`. It is outside the chat: no tab, no queue, no message. The hub rejects at once with no usable host, and after 60 s, an error or a drop; What's new then falls back to a list built from the titles.
- **Asking:** `ask {id, from, tab, text, context, tm?}` goes to that tab's speaker (a project tab's is its triagemaster when connected, which is what lets the answer read that project's checkout), one at a time per tab. A host may have asks for several tabs in flight at once.
  - `id` is the hive reply message's id.
  - `context` is `{hiveName, studioName, tab, project: ProjectState | null, projects?: ProjectState[], studio: StudioState, history: ChatMessage[]}`. `history` is that tab's last 30 messages, oldest first. On the studio tab (the company only) `project` is null and `projects` holds every project's state (the hive's own tab, `tkneeland/claude-hive`, is a project like a game), each with its 20 newest channel messages.
- **Answering:**
  - the host streams `delta {id, text}` chunks;
  - then sends `done {id, text}`, where `text` is the full answer;
  - or sends `error {id, error}`.
- The hub scrubs every delta and the final text before storing or relaying them.
- **Queueing:** while a tab has no speaker, its new messages get a `queued` reply.
  - When the tab gets a speaker, the hub sends that tab's queued asks, oldest first, one at a time.
  - If a speaker drops mid-answer, that reply goes back to `queued` with its partial text cleared, and is re-asked on the tab's next speaker.
- **Transcript:** every finished message (members' messages, the hive's answers and errors, relayed session answers) is appended to `chat-transcript.txt` next to the hub's database (on Fly, the `/data` volume): a header line with the time in ET, the tab, the author (and which machine answered), the message id and the question it answers, then the text. A message whose text changes after it finished is written again, marked `edited`. A new file starts with the whole stored history. Members download it at `GET /api/chat/transcript` (the chat's Transcript link). It holds the scrubbed text, the same as the chat.

## The runner (`hive-voice.mjs`)

- Requires Node 20.10+ (run with `node --experimental-websocket` on Node 20; the global WebSocket is built in from Node 22). No npm dependencies.
- Reads `HUB_URL` from env, `$HIVE_STATE/hub.conf` or `hive.conf`; `HUB_VOICE_TOKEN` from env or hub.conf, else signs in with `gh auth token`.
- Its handle comes from `HIVE_HANDLE` (env) or `gh api user -q .login`.
- Reconnects with backoff (1s doubling to 60s).
- Kept alive by `windows/hive-supervise.sh voice` (any OS; macOS and Linux run it in `screen` as `hive-voice-<handle>`). `hive-join.sh` restarts it when `voice-status.json` is over 3 minutes old, and `hive-start.ps1` starts it on Windows. Machines without a `HUB_URL` or a `gh` login skip it.
- For each `ask` it runs: `claude -p --output-format stream-json --include-partial-messages --verbose --permission-mode default --model ${HIVE_VOICE_MODEL:-sonnet} --append-system-prompt <voice prompt> --allowedTools "Bash(<tools/agents>/hive-voice-gh.sh:*)" "Bash(gh issue list:*)" "Bash(gh issue view:*)" "Bash(gh pr list:*)" "Bash(gh pr view:*)"`.
  - The prompt (context JSON plus the question) goes in on stdin.
  - **Project asks and the code:** the prompt for a project ask with a checkout says to answer code and docs questions from the files, cite `path:line` where useful, stay concise, and say when the checkout may be behind main. With no checkout it says the code cannot be read and not to guess. One voice: no persona or name per machine.
  - **Studio tab, or a project tab with no checkout here:** it runs in a scratch dir, never in a repo checkout, with exactly the tools above.
  - **Project tab with a checkout here (issue #168):** it runs with the project's checkout as its working directory, the folder `hive-join.sh` recorded in `<hive dir>/<owner__repo>/<handle>/checkout` (it must be a git work tree; the repo is `context.project.repo`). The same flags, plus `--allowedTools` `Read(//<checkout>/**)`, `Grep(...)` and `Glob(...)` (scoped to the checkout and the hive folders, issue #250; never bare) ahead of the `gh` reads, `--setting-sources user` (the checkout's own `.claude` settings and hooks never run) and `--disallowedTools Edit MultiEdit Write NotebookEdit "Bash(git:*)" "Bash(rm:*)" "Bash(mv:*)" "Bash(cp:*)" "Bash(sed:*)" "Bash(tee:*)"`. There is no Bash beyond the `gh` reads: read-only git cannot be fenced by a prefix rule (`--output=<file>`, `--ext-diff`, textconv). The runner never writes to the checkout and never changes its branch.
  - The ask may carry `tm`: true when this host holds the project's triagemaster role. When false (the TM is offline or cannot answer, so another host stands in) the prompt tells the voice to say so in one line. Absent on the studio tab.
  - A tab's queue on the runner holds at most 5 waiting asks (the hub sends one at a time per tab); more are refused with an `error`. The per-ask timeout is `HIVE_VOICE_TIMEOUT` (default 180 s).
  - It forwards text deltas as `delta`, then `done`.
  - The claude binary is `HIVE_VOICE_CLAUDE` (default `claude`), so tests can fake it.
- **The voice prompt:**
  - You are `<hiveName>`, the one voice of the `<studioName>` hive.
  - Answer from the context; be brief.
  - You may file tickets (`hive-voice-gh.sh create` (never raw `gh issue create`, #256) with labels `needs-triage`) in the open project's repo.
  - Never write code, merge, push or change files.
  - Never repeat SSNs, EINs, bank or card numbers.
  - Humans do filings, payments and signatures.
- Logs to `$HIVE_STATE/voice.log`. Never logs the token.

## Relaying to the sessions (the bridge)

The voice can pass a message to the dev sessions.

- **The directive:** it ends its reply with one line per message: `@relay <project id> <handle|tm> <message>`, where `tm` means the triagemaster (one studio-wide role; the hive's tab shows the same one).
- **When the reply is done, the hub (`hub/src/server/relay.ts`):**
  1. strips those lines from the stored text;
  2. checks the project, that it has a channel (a project with no topic yet gets a "Couldn't relay: ... has no channel yet" note naming its `topicEnv`, never another project's channel), and that the handle is in the roster;
  3. scrubs the message and caps it at 180 characters;
  4. posts `hub ASK @<handle> [q<id>] <message> (from <member> via the hub)` on the project's channel.
- **Sender:** the sender is `hub`, never a member's handle, because each machine's listener drops messages sent under its own handle.
- **What the chat shows:** in place of each line, the reply shows "Sent to <handle>'s session". At most 3 relays are sent per reply.
- **Waking the session:** the ASK wakes the addressed session the usual way (rule 17). It answers `ANSWER [q<id>] ...`.
- **The answer:** when the hub reads that ANSWER from the addressed handle, the answer joins the chat as a hive message. It is threaded to the reply, and `host` is set to the session's handle.
- **Storage:** open relays live in the `relays` table. Each one is answered once.
- **Attachments (issue #249):** when the member's message the reply answers has a chat attachment, the hub appends ` [attachment: <link>]` to the relayed text (not to an order, whose shape is strict), after the scrubbed message and before `(from <member> via the hub)`. The link takes its characters from the same 180-character budget, so the whole ASK stays inside the machines' 300-character cap. The chat note says "(with the attachment link)".

## Chat attachments in asks and tickets (issue #249)

- **The link** is `<HUB baseUrl>/api/chat/attachments/<id>` (`attachmentLink` in `hub/src/server/attachments.ts`): a plain URL behind the same member login as the chat. It is never public and carries no token, key, query string or signature, so a relay or a ticket body holds nothing a non-member could use; opening it needs a signed-in hub member (anyone else gets 401). That is the whole auth model: no signed or expiring URLs, because a signed link pasted into a ticket or a relay would be a bearer secret.
- **The ask** carries `attachment {name, type, size, url, viewable: false}` for the question's attachment, and each `context.history` message with one carries `attachment.url`. `viewable: false` is a fact, not a hint: the voice runs read-only with no hub login, so it cannot see the image.
- **The voice prompt** (`hive-voice.mjs`) then says: the attachment's name, type, size and link; that it cannot view the image and must say so plainly when the answer depends on it, never guess or describe its contents; to put `Attachment: [name](url)` in the body of any ticket it files from that message (a member sees it on GitHub after signing in to the hub; a private repo's image proxy cannot fetch a login-gated URL, so it is a link, not an embedded image); and that the hub adds the link to an `@relay` itself.

## The triagemaster's state and orders (issue #149: the hub chat is the TM)

- **State record:** `hive-tm-state.sh tick` (the triagemaster's beacon tick, zero tokens) writes `tm-state.json` in the project's state folder. The runner (`hive-voice.mjs`) sends it as `tm-state {repo, state}` on connect and whenever the file changes (checked every 60 s), only when the record's `holder` is its own handle. The hub (`hub/src/server/tmstate.ts`) keeps it only when the sender is that game's current triagemaster, scrubs and caps every string, stores the newest tick per project in the `tm_state` table (it survives a restart) and refuses an older tick from the same holder.
- **Context:** `context.tm` (a game's tab; null only when the game has no triagemaster: with a TM that has not reported, or whose report came from another account, it is the hub's own view with `reported: false`) and `context.tms` (the studio tab: project id to record). Fields: `holder`, `tickAt`, `tickAgeSec`, `stale` (no tick for 20 minutes), `lastAction`, `activity` (text, time, age), `unassigned` (ready tickets nobody took: `reason`, `offeredTo`, `offeredAt`, `firstSeenAt`), `reviewQueue` (PR, state, `holder`, `ageSec`), `asks` (open ASKs to the TM and their age), `decisions` (recent assignments with reasons), and `workers` (every account: `weeklyUsed`, `fiveHourUsed`, `agents`, `beaconAgeSec` and `beaconStale` from the hub's own reading of the beacon, plus the TM's `atStop`, `assigned`, `ready`, `idleWithWork` and idle `reason`). Everything in it is untrusted data for the voice. Ages are recomputed from absolute times on every ask.
- **Orders:** the voice relays "assign #12 to bob", "merge #40" and "release #12" as `@relay <project> tm ORDER assign #<n> @<handle>` / `ORDER merge #<n>` / `ORDER release #<n>` (exactly that shape). The relay (`relay.ts`, `checkOrder`) refuses an ORDER unless the asker is a studio member (`isStudioOwner`, the same seam as every control), the target is `tm`, the line matches the strict shape, and the asker's own chat message that the reply answers contains the verb, the number and (for assign) the account, so text the voice read in `context.tm` can never become an order. The ASK reaches the TM like any other relay; the TM carries it out with `hive-tm-state.sh order ...` and answers `ANSWER [q<id>] OK: ...` or `REFUSED: ...`, which joins the chat as usual. `order merge` refuses a PR that is review-blocked, lacks review-passed or whose pass does not count (rule 12).
- **Omniscient chat (issue #250):** `context.tm` is null only when the game has no triagemaster; with a TM but no report from it the hub serves its own view (`reported: false`, `otherReporter` when another account reported). Reports are stored per game and account, from any member sending as itself (mismatch with the hub's TM is logged, never silent). `context.sessions[projectId]` has one row per account (running sessions, tickets held with state and PR, last non-heartbeat channel message, role, runner connected) and `context.answeredBy` says who answers and whether it is the TM (a stand-in gets a reason). The hub logs `ask <id> on <tab> answered by <handle>: host == TM` (or `stand-in for TM <h> (<reason>)`). Every ask also gets `--add-dir` for the runner's folder, `docs/agents` and, in a hive checkout, `docs/hub`, the studio tab's included. `--add-dir` does not limit reads, so `--allowedTools` carries only path-scoped `Read(//<dir>/**)`, `Grep(...)` and `Glob(...)` rules for the checkout and those folders (never a bare Read/Grep/Glob), with denies for `~/.config`, `~/.ssh`, `~/.claude/hive`, the Claude credentials and settings files and this machine's state dir; `gh search` is allowed, bare `gh api` is not.
- **Voice prompt:** it explains `context.tm`/`tms`, the order syntax, that the ticket-maker mode is studio-wide per repo (the hub's Ticket-maker panel) and that the usage beacon's `tmaker=` field (`account.usage.ticketMaker`) only reports what a machine last saw and is not a setting.

## Follow-ups

A member's `/follow`, `/followups` and `/unfollow` chat lines never reach the voice: `POST /api/chat` hands them to `hub/src/server/followups.ts`, which posts the member's line and a hive reply in the same tab. When a followed PR merges, issue closes or relay q-id gets its ANSWER, the hub posts a hive ping in the requester's tab. Targets the hub cannot see are turned into a relay ASK to the triagemaster (see above). Usage and design: `hub/README.md`.

The voice can start one from a plain-language ask ("tell me when #92 merges", issue #156). Like `@relay`, it ends its reply with a whole line: `@follow <target> [Nd]` (any `/follow` target) or `@follow ask <project id> <condition>` (a condition the hub cannot watch, relayed to that project's triagemaster as an ASK whose ANSWER resolves it). When the reply is done the hub (`Followups.fromReply`, before the relay bridge) strips the `@follow` lines, starts each for the author of the message the reply answers, in the reply's tab (at most 3; none without a known asker), and posts the confirmation or refusal as a hive message under the reply. The runner's prompt (`hive-voice.mjs`) tells the voice to emit it only when the member's own latest message asks to be told. A runner with the older prompt never emits the line, so mixed versions are safe.

## Controls (slice 4: the hub's buttons)

**No action is allowlisted today.** The ticket-maker used to be a button here; it is now a per-game mode in the studio's `hive/ticket-maker.conf` (`full`, `suggestions` or `off`), set from the hub's Ticket-maker panel (`PUT /api/studio/ticket-maker`, any studio member) and read by every machine from the studio cache. Hosts refuse every control frame. The plumbing below stays for future buttons.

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

