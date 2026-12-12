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
| Who files tickets | The hive's elected triagemaster's machine reads the transcript through a **no-tools** ask and proposes the items and their repos as JSON; the hub files them (revised after the red-team: a chat ask caps filing at two tickets, holds wide write powers and its reply is parsed for `@relay` commands, so spoken words could steer it). |
| Transcript storage | One "Call notes" issue in a **private** repo (`sql-monkey-studios/sqlmonkey-hive` for this instance; revised after the red-team found `studio` and every game repo public). The hub refuses to file when the repo is public. Transcript in a collapsed code block. Raw audio is deleted as soon as each utterance is transcribed. |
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
4. The hub checks the notes repo is private, creates the call-notes issue (idempotent on the recorder's call id) and
   replies `{issue, url}`. The recorder posts that link in the channel and leaves.
5. The hub sends the transcript to the elected TM's machine as a no-tools, one-turn ask (`voice.summarize`, the same kind
   What's new uses), in parts of at most 26 000 characters (the prompt is a command-line argument, and Windows caps those
   near 32 000). The answer is JSON: a summary and up to 10 items, each `ticket` or `decision` with its project repo.
6. The hub checks the answer (repos must be the hive's projects; quotes must really be in the transcript), files each item
   as `needs-triage` with body line one `Call notes: <owner/repo>#<n>` and a `Source:` line, links likely duplicates, then
   comments the summary and the filed list on the call-notes issue and closes it.
7. The Decisions panel lists those issues (it reads the `Call notes:` first line, as it reads `Discord message:` for
   intake). A member's Approve makes one `ready-for-agent`; Deny closes it. The triagemaster leaves them alone until then
   (`hive-triage` skill, `hive.md` rule 18).

## PR 1: hub side (as built)

- **Config.** `hub.config.json` gains optional `calls: { "repo": "owner/name", "tab": "studio" }`; `tab` defaults to
  `studio`. The secret `HUB_RECORDER_TOKEN` (Fly secret) is the recorder's bearer token. Without both, `/calls` answers
  404 and nothing runs. Nothing studio-specific is hard-coded in claude-hive.
- **`POST /calls`** (`hub/src/server/calls.ts`, routed in `app.ts` outside the member session check). The bearer token is
  checked (both sides hashed, constant time) before the body is read; body limit 1 MB (the real cap); strict validation:
  call id `[A-Za-z0-9_-]{1,64}`, ISO times, a call of at most 4 hours, at most 50 speakers and 20 000 segments, segment
  text at most 2 000 characters. Names are reduced to letters, digits, spaces and `._'-`. Every line is run through
  `scrub()`, which removes written secrets but cannot catch one said aloud: that is why the notes repo must be private.
- **Call-notes issue.** Title `Call notes <ET time> in #<channel> (<duration>)`. Body: a `Call recording: <id>` marker
  (deliberately not `Call notes:`), a `Source:` line, who was recorded, "summary pending", then the transcript as
  `[mm:ss] Name: text` in a `~~~` code block inside `<details>` (no @mentions, #links or HTML; runs of three backticks or
  tildes in speech are cut to two). A long transcript continues in comments. No labels.
- **Ledger.** `call_notes` (status creating, filed, proposed, done or failed; the parsed call kept only until done) and
  `call_items` (each filed item) in the hub DB. A repeated POST returns the same issue, two at once get one 200 and one
  409, a GitHub failure on the notes frees the id for a retry. A proposal that fails (no TM machine, a timeout, JSON that
  does not parse, GitHub down) is retried every 15 minutes for a day, then noted on the call-notes issue; items already
  filed are never filed again.
- **Filed items.** At most 10; the rest, and items with no matching project, are listed on the call-notes issue. Quotes
  go only into private repos; a public repo's issue gets the description and the link. `@` is split in model text.
- **Decisions panel.** `decisionItems` treats an open `needs-triage` issue (not approved, not ready-for-agent) whose body
  *starts* with `Call notes: <owner/repo>#<n>` as a suggestion; author and channel come from its `Source:` line.
- **Docs.** `hub/README.md` (setup and the API), `template/docs/agents/hive.md` rule 18 and the core's `hive-triage` skill
  (call items wait for a member).
- **Tests** (`hub/test/calls.test.ts`, 23): auth (missing, wrong, oversize unauthenticated, right; off when unconfigured),
  validation, cleaning and code-block safety, chunking, prompt size, proposal parsing (invented quotes, unknown repos,
  @mentions), the private-repo guard, idempotency and the concurrent race, retry and give-up, partial filing, the 10-item
  cap, multi-part reads, and `decisionItems` for the marker.

### Red-team (2026-12-11) and what changed

Verdict FAIL with two blockers, both fixed before code: the studio repo is public (notes now go to a private repo,
checked per call), and a chat ask could not do the job safely (the TM's machine now only reads, with no tools; the hub
files). Also taken: one run per call and nothing filed twice, the `Call notes:` marker anchored to line one, the token
checked before the body, consistent size caps, no claim that scrub catches speech. Left for PR 2: extend
`discord-post-guard.sh` to `recorder/` with an allowlist of its three posts, and tag speakers without the Dev role.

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
- `fly secrets set HUB_RECORDER_TOKEN=...` on the hub and the recorder; `"calls": {"repo": "sql-monkey-studios/sqlmonkey-hive"}`
  in `HUB_CONFIG_JSON`. The hub's `GITHUB_TOKEN` must be able to create issues there and in every project repo.
- Create the `hive-recorder` Fly app and its deploy token.
- Post a recording notice in the server (for example in the rules channel): calls may be recorded on request, how the
  bot announces it, and how to opt out.

## Risks

- **Two sessions on one token.** The hub uses REST only and the hive machines poll REST, so the recorder holds the only
  gateway session. If anything else opens one, slash-command interactions could go to it.
- **Whisper speed.** `base.en` on two shared vCPUs runs at roughly real time for short utterances. A backlog only delays
  the notes; `WHISPER_MODEL=tiny.en` is the fallback.
- **No TM online.** `voice.summarize` falls back to another connected member's machine, else fails at once; the hub
  retries every 15 minutes for a day. The call-notes issue already exists, so nothing is lost.
- **Prompt size on Windows.** A summary ask's prompt is a command-line argument on the machine; parts are kept under
  26 000 characters for Windows' ~32 000 limit.
