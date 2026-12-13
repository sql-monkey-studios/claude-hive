# Call recorder (issue #483)

The studio's Discord bot (ClaudeChat, the hub's `DISCORD_BOT_TOKEN`) records a dev voice call when a member on the call
runs the recorder on their own machine. Each speaker is transcribed locally with Whisper, and the text goes to the hive.
The triagemaster's machine proposes the tickets and decisions the call produced, the hub files them as `needs-triage`
issues, and members approve or decline them in the site's Decisions panel. Nothing is auto-approved and nothing is hosted:
the recorder costs nothing to run.

## Decisions (grill with agage-JG, 2026-12-11)

| Question | Decision |
| --- | --- |
| Which bot | ClaudeChat, the bot already in the server, same token. No new Discord application. |
| Where it runs | **Locally, on the machine of a member who is on the call** ("one of us will always be on this call"). No server and no Fly app: the bot is online only while someone's recorder runs. Revised from an always-on Fly app once the ~$15/month machine came up. |
| Speech-to-text | Local Whisper (whisper.cpp) on that machine. Free; audio never leaves it. |
| Start, stop, opt out | The member runs a local command (it joins the voice channel they are in) and stops it with Ctrl+C. Auto-stop: nobody left for 2 minutes, or 3 hours. The bot's notice says to react 🚫 to be left out; the hub remembers that for every member's recorder. No slash commands (they only work while someone's recorder runs, and two recorders would both answer). |
| Who files tickets | The elected triagemaster's machine reads the transcript through a **no-tools** ask and proposes the items and their repos as JSON; the hub files them (revised after the red-team: a chat ask caps filing at two tickets, holds wide write powers and its reply is parsed for `@relay` commands, so spoken words could steer it). |
| Transcript storage | One "Call notes" issue in a **private** repo (`sql-monkey-studios/sqlmonkey-hive` for this instance; revised after the red-team found `studio` and every game repo public). The hub refuses to file when the repo is public. Raw audio is deleted as soon as each utterance is transcribed. |
| Hub sign-in | The recorder signs in to the hub with the member's own GitHub token (`gh auth token`), checked as a member of the site's hive, the way hive machines sign in. No shared secret to hand around. |
| Bot token | Fetched from the hub (`GET /calls/bot`, members only) and kept in memory by the recorder; it stays a Fly secret, never committed (not even to the private config repo) and never on a member's disk. |
| Posting on Discord (#273) | A narrow, documented exception for ClaudeChat while a member's recorder runs: the start notice, the stop notice, and one link to the call-notes issue. Hive agents and hive scripts still never post. |
| Delivery | Two PRs under #483: PR 1 the hub side (testable offline), PR 2 the recorder. |

## Flow

1. A member on the call runs the recorder. ClaudeChat logs in, joins that member's voice channel, posts the notice in the
   channel's text chat ("recording started by X; react 🚫 to be left out") and changes its nickname to "🔴 Recording".
   People on the hub's opt-out list, and anyone who reacts 🚫, are never subscribed to.
2. For each utterance (a speaker's audio up to 800 ms of silence) the recorder decodes Opus to 16 kHz mono WAV, runs
   whisper.cpp on it, keeps `{speaker, start, end, text}` and deletes the WAV.
3. On stop it drains the queue and `POST`s the call to the hub's `/calls` with `Authorization: GitHub <the member's token>`.
4. The hub checks the notes repo is private, creates the call-notes issue (idempotent on the recorder's call id, and
   noting whose machine recorded it) and replies `{issue, url}`. The recorder posts that link in the channel and leaves.
5. The hub sends the transcript to the elected TM's machine as a no-tools, one-turn ask (`voice.summarize`, the same kind
   What's new uses), in parts of at most 26 000 characters (the prompt is a command-line argument, and Windows caps those
   near 32 000). The answer is JSON: a summary and up to 10 items, each `ticket` or `decision` with its project repo.
6. The hub checks the answer (repos must be the hive's projects; quotes must really be in the transcript), files each item
   as `needs-triage` with body line one `Call notes: <owner/repo>#<n>` and a `Source:` line, links likely duplicates, then
   comments the summary and the filed list on the call-notes issue and closes it.
7. The Decisions panel lists those issues (it reads the `Call notes:` first line, as it reads `Discord message:` for
   intake). A member's Approve makes one `ready-for-agent`; Deny closes it. The triagemaster leaves them alone until then
   (`hive-triage` skill, `hive.md` rule 18).
   A `decision` item (#537) also carries a decision block (the model's question, context, options and recommendation; a
   plain "record this decision" block when it gave none), written as the LAST thing in the issue body. The panel shows it
   as a normal decision card: Yes accepts the recommendation, each option is a button, Something else is free text; the
   answer is a `Decision (via site, <login>)` comment and the issue becomes `ready-for-agent`. A `ticket` item stays an
   Approve / Decline card. Both cards show who raised the item, the transcript lines it came from and a call-notes link.
   A public repo gets no block and no quotes (spoken words can hold a secret): its card shows the title only.

## PR 1: hub side (as built)

- **Config.** `hub.config.json` gains optional `calls: { "repo": "owner/name", "tab": "studio" }`; `tab` defaults to
  `studio`. Without it, or when the hub serves no site hive to check members against, `/calls` answers 404 and nothing
  runs. Nothing studio-specific is hard-coded in claude-hive.
- **Sign-in.** `Authorization: GitHub <token>` (or `Bearer <token>`): the hub asks GitHub whose token it is (cached 10
  minutes by a hash of the token, never the token) and checks that login is a collaborator on the site's hive config repo
  (the site's own cached check). 401 no or bad token, 403 not a member, 503 membership could not be checked. Checked
  before any body is read.
- **`POST /calls`** (`hub/src/server/calls.ts`). Body limit 1 MB (the real cap); strict validation: call id
  `[A-Za-z0-9_-]{1,64}`, ISO times, a call of at most 4 hours, at most 50 speakers and 20 000 segments, segment text at
  most 2 000 characters. Names are reduced to letters, digits, spaces and `._'-`. Every line is run through `scrub()`,
  which removes written secrets but cannot catch one said aloud: that is why the notes repo must be private.
- **`GET /calls/optouts`, `POST /calls/optouts`** `{"user": "<Discord user id>", "out": true|false}`: the opt-out list,
  shared by every member's recorder. Stored by Discord user id with the member whose recorder saw the 🚫.
- **Call-notes issue.** Title `Call notes <ET time> in #<channel> (<duration>)`. Body: a `Call recording: <id>` marker
  (deliberately not `Call notes:`), a `Source:` line naming whose machine recorded it, who was recorded, "summary
  pending", then the transcript as `[mm:ss] Name: text` in a `~~~` code block inside `<details>` (no @mentions, #links or
  HTML; runs of three backticks or tildes in speech are cut to two). A long transcript continues in comments. No labels.
- **Ledger.** `call_notes` (status creating, filed, proposed, done or failed; the parsed call kept only until done),
  `call_items` (each filed item) and `call_optouts` in the hub DB. A repeated POST returns the same issue, two at once get
  one 200 and one 409, a GitHub failure on the notes frees the id for a retry. A proposal that fails (no TM machine, a
  timeout, JSON that does not parse, GitHub down) is retried every 15 minutes for a day, then noted on the call-notes
  issue; items already filed are never filed again.
- **Filed items.** At most 10; the rest, and items with no matching project, are listed on the call-notes issue. Quotes
  go only into private repos; a public repo's issue gets the description and the link. `@` is split in model text.
- **Decisions panel.** `decisionItems` treats an open `needs-triage` issue (not approved, not ready-for-agent) whose body
  *starts* with `Call notes: <owner/repo>#<n>` as a suggestion; author and channel come from its `Source:` line. When the body
  also holds a decision block it is a `question` with that block (#537); `callSource` reads the quoted lines and notes link.
- **Docs.** `hub/README.md` (setup and the API), `template/docs/agents/hive.md` rule 18 and the core's `hive-triage` skill
  (call items wait for a member).
- **Tests** (`hub/test/calls.test.ts`): sign-in (none, bad, outsider, oversize unauthenticated, member; 503; off when
  unconfigured), the opt-out list, validation, cleaning and code-block safety, chunking, prompt size, proposal parsing
  (invented quotes, unknown repos, @mentions), the private-repo guard, idempotency and the concurrent race, retry and
  give-up, partial filing, the 10-item cap, multi-part reads, and `decisionItems` for the marker.

### Red-team (2026-12-11) and what changed

Verdict FAIL with two blockers, both fixed before code: the studio repo is public (notes now go to a private repo,
checked per call), and a chat ask could not do the job safely (the TM's machine now only reads, with no tools; the hub
files). Also taken: one run per call and nothing filed twice, the `Call notes:` marker anchored to line one, sign-in
checked before the body, consistent size caps, no claim that scrub catches speech. Moving the recorder onto members'
machines later removed the shared recorder secret altogether. Left for PR 2: extend `discord-post-guard.sh` to
`recorder/` with an allowlist of its three posts.

## PR 2: recorder

- A `recorder/` Node package in claude-hive with its own `package.json`, run on a member's machine (macOS, Windows,
  Linux): `discord.js`, `@discordjs/voice` with DAVE support, and a pure-JavaScript Opus decoder (`opusscript`), so
  nothing has to compile on Windows. whisper.cpp's `whisper-cli` on the PATH, with a model file (`base.en` by default;
  `small.en` is more accurate and fine on a laptop).
- One command: `npm run record` in `recorder/` (or a `hive` subcommand later). It signs in to the hub with `gh auth
  token` and fetches the bot token and server id from `GET /calls/bot`, keeping them in memory only (decision: the
  token is never committed, not even to the private config repo, and never stored on a member's disk). A small local
  config file holds only the member's own Discord user id (to find their voice channel), the hub URL and the Whisper
  model path.
- One recording per server at a time: a bot can be in only one voice channel per server, so the recorder refuses to start
  when ClaudeChat is already in one.
- Auto-stop: nobody but bots left for 2 minutes, or 3 hours. Ctrl+C stops and still sends what was recorded.
- If the hub cannot be reached at the end, the transcript is saved locally and sent again on the next start.
- Tests: utterance windowing, opt-out filtering (list and 🚫), auto-stop timers, the single-channel guard and the payload
  shape, with Discord, Whisper and the hub faked. `discord-post-guard.sh` scans `recorder/` with an allowlist.

### PR 2 as built

`recorder/` (see its `README.md` for setup): `src/session.mjs` (a recording: presence, opt-outs, the 2-minute and 3-hour timers, the
payload, saving a call the hub could not take), `src/audio.mjs` (48 kHz stereo to 16 kHz mono, WAV, cutting at 30 s, dropping
sounds under 400 ms), `src/whisper.mjs` (`whisper-cli` with an argument list, temp WAV deleted at once), `src/hub.mjs` (sign-in
with `gh auth token`, the bot, opt-outs, `POST /calls`), `src/pending.mjs`, `src/config.mjs`, `src/discord.mjs` (the only part
that needs a live Discord: login, the member's channel, voice receive with `AfterSilence` 800 ms, no privileged intents) and
`src/notices.mjs` (every Discord write: the start notice with its 🚫 reaction and nickname, the stop notice, one link).
`discord-post-guard.sh` fails if another recorder file writes to Discord and pins notices.mjs to exactly those writes. CI runs
`node --test` in `recorder/`. A 🚫 mid-call also throws away what was already recorded from that person. A call with nothing
transcribed is not sent (the channel is told). The recorder was not run against a live Discord in this PR (it needs the bot
re-invited and a model file); the first real call is the live check.

## Human prerequisites

- On ClaudeChat's application page (Discord Developer Portal, OAuth2), re-invite it with the `bot` scope and the View
  Channel, Connect, Send Messages, Add Reactions, Read Message History and Change Nickname permissions. No privileged
  intents.
- `"calls": {"repo": "sql-monkey-studios/sqlmonkey-hive"}` in the hub's `HUB_CONFIG_JSON`. The hub's `GITHUB_TOKEN` must
  be able to create issues there and in every project repo.
- Each member who will run the recorder: whisper.cpp installed (`brew install whisper-cpp` on a Mac, the release zip on
  Windows) plus a model file, Node 22.12+ (`@discordjs/voice` needs it) and `gh` signed in. Nothing secret: the bot token comes from the hub.
- Post a recording notice in the server (for example in the rules channel): calls may be recorded on request, how the
  bot announces it, and that reacting 🚫 keeps you out.

## Risks

- **Two sessions on one token.** The hub uses REST only and the hive machines poll REST, so a running recorder holds the
  only gateway session. Two recorders at once would both be logged in; the single-channel guard keeps only one recording.
- **The recorder's machine leaves.** If the member running it drops off the call or their machine sleeps, recording
  stops; what was transcribed so far is sent when it reconnects or next starts.
- **Whisper speed.** `base.en` runs faster than real time on a recent laptop. A backlog only delays the notes.
- **No TM online.** `voice.summarize` falls back to another connected member's machine, else fails at once; the hub
  retries every 15 minutes for a day. The call-notes issue already exists, so nothing is lost.
- **Prompt size on Windows.** A summary ask's prompt is a command-line argument on the machine; parts are kept under
  26 000 characters for Windows' ~32 000 limit.
