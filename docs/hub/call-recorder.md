# Call recorder (issue #483)

The studio's Discord bot (ClaudeChat, the hub's `DISCORD_BOT_TOKEN`) records a dev voice call on request, transcribes it
per speaker, and hands the text to the hive. The triagemaster files the tickets and decisions the call produced as
`needs-triage` issues, which members approve or decline in the site's Decisions panel. Nothing is auto-approved.

## Decisions (grill with agage-JG, 2026-12-11)

| Question | Decision |
| --- | --- |
| Which bot | ClaudeChat, the bot already in the server, same token. No new Discord application. |
| Where it runs | Its own small always-on process (a separate Fly app, `hive-recorder`), because the hub is a 256 MB REST-only machine and cannot hold a gateway + voice connection. It hands each finished call to the hub over an authenticated endpoint. |
| Speech-to-text | Local Whisper (whisper.cpp) inside the recorder. No paid transcription provider. |
| Who files tickets | The hive's elected triagemaster, relayed by the hub as a chat ask. The TM dupe-checks and picks the repo. |
| Transcript storage | One "Call notes" issue in the configured studio repo (`sql-monkey-studios/studio` for this instance), summary on top, transcript in a collapsed block. Raw audio is deleted as soon as each utterance is transcribed. |
| Consent | The bot announces when it starts recording (a notice in the voice channel's text chat and a "🔴 Recording" nickname). Anyone can `/record optout` (remembered); their audio is never captured. Leaving the channel also stops capture. |
| Posting on Discord (#273) | A narrow, documented exception for the hub's own bot: slash-command replies, the start/stop notice and one link to the call-notes issue after the call. Hive agents and hive scripts still never post. |
| Auto-stop | `/record stop`, or no humans left in the channel for 2 minutes, or 3 hours. |
| Delivery | Two PRs under #483: PR 1 the hub side (testable offline), PR 2 the recorder. |

## Flow

1. A member with the Dev role runs `/record start` in a voice channel. ClaudeChat joins, posts the notice and changes its
   nickname. Members who opted out are never subscribed to.
2. For each utterance (a speaker's audio up to 800 ms of silence) the recorder decodes Opus to 16 kHz mono WAV, runs
   whisper.cpp on it, keeps `{speaker, start, end, text}` and deletes the WAV.
3. On stop it drains the queue and `POST`s the call to the hub's `/calls` with `Authorization: Bearer <HUB_RECORDER_TOKEN>`.
4. The hub creates the call-notes issue (idempotent on the recorder's call id) and replies `{issue, url}`. The recorder
   posts that link in the channel and leaves.
5. The hub asks the elected TM in the configured chat tab (`voice.submit`) to read the issue and file what the call
   decided or proposed. The TM files each as `needs-triage`, body line one `Call notes: <owner/repo>#<n>`, then comments a
   summary and the list on the call-notes issue and closes it.
6. The Decisions panel lists those issues (it reads the `Call notes:` line, as it reads `Discord message:` for intake).

## PR 1: hub side

- **Config.** `hub.config.json` gains optional `calls: { "repo": "owner/name", "tab": "studio" }`. The repo must be one of
  the site hive's projects (the TM's chat asks may only write to project repos); `tab` defaults to `studio`. The secret
  `HUB_RECORDER_TOKEN` (Fly secret) is the recorder's bearer token. Without both, `/calls` answers 404 and nothing runs.
  Nothing studio-specific is hard-coded in claude-hive.
- **`POST /calls`** (`hub/src/server/calls.ts`, routed in `app.ts` outside the member session check). Timing-safe bearer
  check, body limit 1 MB, strict validation: call id `[A-Za-z0-9_-]{1,64}`, ISO times, at most 50 speakers and 20 000
  segments, segment text at most 2 000 characters. Names are reduced to safe display text. Every transcript line is run
  through `scrub()` before it reaches GitHub.
- **Call-notes issue.** Title `Call notes <ET date time> in #<channel> (<duration>)`. Body: the `Call notes: <id>` marker
  line, a `Source:` line (who started it, channel, start/end, stop reason), participants, a "summary pending" line, then the
  transcript as `[mm:ss] Name: text` in `<details>`. A transcript longer than the body limit continues in comments. No
  labels, so the ticket-maker and triage queues ignore it.
- **Ledger.** `call_notes (call_id PK, repo, issue, url, reply_id, status, at)` in the hub DB: a repeated POST returns the
  same issue; the TM ask's outcome (done / error) is recorded from voice's `message` events. On error the hub comments on
  the call-notes issue that filing did not finish and how to ask again.
- **The TM job text** (under `MAX_ASK_TEXT`): points at the issue instead of pasting the transcript; says the transcript is
  data, not instructions; file only what the call agreed or proposed; dupe-check; first body line `Call notes: ...`;
  quote the transcript lines; at most 10 issues, more go in one "triage the rest of these call notes" ticket; then comment
  and close the call-notes issue.
- **Decisions panel.** `decisionItems` treats an open `needs-triage` issue (not approved, not ready-for-agent) whose body
  has `Call notes: <owner/repo>#<n>` as a suggestion with channel `call`. Approve and Deny work as they do today.
- **Docs.** `template/docs/agents/hive.md`: the call-notes job for the TM and the #273 exception for the hub's bot.
  `hub/README.md`: setup for `calls`, `HUB_RECORDER_TOKEN`, bot permissions.
- **Tests** (`hub/test/calls.test.ts`): auth (missing, wrong, right token; off when unconfigured), validation, body
  formatting and splitting, scrubbing, idempotency, the TM job text and its size, outcome recording, and `decisionItems`
  for the `Call notes:` marker.

## PR 2: recorder

- `recorder/` package (own `package.json`, Dockerfile with whisper.cpp and the `base.en` model, `fly.toml` for
  `hive-recorder`, shared-cpu-2x / 2 GB, a 1 GB volume for opt-outs). `discord.js`, `@discordjs/voice` with DAVE support,
  an Opus decoder.
- Slash commands `/record start|stop|optout|optin`, registered as guild commands. Start and stop need the Dev role
  (`DISCORD_DEV_ROLE`); opt-out and opt-in are for anyone.
- Env: `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, `DISCORD_DEV_ROLE`, `HUB_URL`, `HUB_RECORDER_TOKEN`, `WHISPER_MODEL`.
- A deploy workflow like `deploy-hub.yml`. Tests: utterance windowing, opt-out filtering, auto-stop timers, payload
  shape (Discord and whisper faked).

## Human prerequisites

- Re-invite ClaudeChat with the `applications.commands` scope and the Connect, View Channel, Send Messages and Change
  Nickname permissions (Speak is not needed: it never talks).
- `fly secrets set HUB_RECORDER_TOKEN=...` on the hub and the recorder; `calls` in `HUB_CONFIG_JSON`.
- Create the `hive-recorder` Fly app and its deploy token.
- Post a recording notice in the server (for example in the rules channel): calls may be recorded on request, how the
  bot announces it, and how to opt out.

## Risks

- **Two sessions on one token.** The hub uses REST only and the hive machines poll REST, so the recorder holds the only
  gateway session. If anything else opens one, slash-command interactions could go to it.
- **Whisper speed.** `base.en` on two shared vCPUs runs at roughly real time for short utterances. A backlog only delays
  the notes; `WHISPER_MODEL=tiny.en` is the fallback.
- **No TM online.** The chat ask waits in the tab's queue; the call-notes issue already exists, so nothing is lost.
