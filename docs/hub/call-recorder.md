# Call recorder (issue #483)

The studio's Discord bot (ClaudeChat, the hub's `DISCORD_BOT_TOKEN`) records a dev voice call when a member on the call
runs the recorder on their own machine. Each speaker is transcribed locally with Whisper, and the text goes to the hive.
The triagemaster's machine proposes the tickets and decisions the call produced, the hub files them as `needs-triage`
issues, and members approve or decline them in the site's Decisions panel. Nothing it proposes is auto-approved and nothing is hosted:
the recorder costs nothing to run. The bot also answers out loud when someone asks it with its wake phrase ("Answering
out loud (#635)" below).

## Decisions (grill with agage-JG, 2026-12-11)

| Question | Decision |
| --- | --- |
| Which bot | ClaudeChat, the bot already in the server, same token. No new Discord application. |
| Where it runs | **Locally, on the machine of a member who is on the call** ("one of us will always be on this call"). No server and no Fly app: the bot is online only while someone's recorder or helper (#701) runs. Revised from an always-on Fly app once the ~$15/month machine came up. |
| Speech-to-text | Local Whisper (whisper.cpp) on that machine. Free; audio never leaves it. |
| Start, stop, opt out | `/record` on Discord starts it on the computer of the member who typed it, in the voice channel they are in; `/stop` or the start notice's **Stop** button ends it, for anyone in that channel (#701, "Start and stop from Discord" below). In a terminal: `npm run record` and Ctrl+C. Auto-stop: nobody left for 2 minutes, or 3 hours. The bot's notice says to react 🚫 to be left out; the hub remembers that for every member's recorder. Revised by #701 from "no slash commands" (they only worked while someone's recorder ran, and two recorders would both answer): each member's helper is there from login on, and answers its own member only. |
| Who files tickets | The elected triagemaster's machine reads the transcript through a **no-tools** ask and proposes the items and their repos as JSON; the hub files them (revised after the red-team: a chat ask caps filing at two tickets, holds wide write powers and its reply is parsed for `@relay` commands, so spoken words could steer it). |
| Transcript storage | One "Call notes" issue in a **private** repo (`sql-monkey-studios/sqlmonkey-hive` for this instance; revised after the red-team found `studio` and every game repo public). The hub refuses to file when the repo is public. Raw audio is deleted as soon as each utterance is transcribed. |
| Hub sign-in | The recorder signs in to the hub with the member's own GitHub token (`gh auth token`), checked as a member of the site's hive, the way hive machines sign in. No shared secret to hand around. |
| Bot token | Fetched from the hub (`GET /calls/bot`, members only) and kept in memory by the recorder; it stays a Fly secret, never committed (not even to the private config repo) and never on a member's disk. |
| Posting on Discord (#273) | A narrow, documented exception for ClaudeChat while a member's recorder runs: the start notice, the stop notice, and one link to the call-notes issue. Hive agents and hive scripts still never post. #635 widens it to speaking in the voice channel when spoken to. #701 adds the Stop button on the start notice, the commands `/record` and `/stop` themselves, and answers to them that only the person who used them sees; these also while only a helper runs. |
| Delivery | Two PRs under #483: PR 1 the hub side (testable offline), PR 2 the recorder. |

## Start and stop from Discord (#701)

Two processes on the member's computer, both logged in with the bot's token from `GET /calls/bot`, in memory only:

- **The helper** (`recorder/src/helper.mjs`), in the background from login on; `npm run helper:install` sets it up and `npm run helper:remove`
  removes it (`service.mjs`: launchd, systemd, Task Scheduler). It never records and reads no messages. Every helper gets every
  `/record`; only the one of the member who typed it acts, and starts `main.mjs` as a process of its own, which goes on when the
  helper ends. If that helper is off, another member's helper says so.
- **The recorder** (`main.mjs`) answers `/stop` and its own Stop button, so a recording started in a terminal can be stopped from
  Discord too. Only people in the recorded channel can.

What must stay true:

- The service's names have no "hive" in them: check M01 wants exactly one `dev.claude-hive.*` agent, and the M03 scan removes other
  things called hive.
- Discord allows the bot 1000 logins a day, for everyone together, and changes the token when they are used up. So a helper counts its
  logins on disk, waits 30 s to 10 min after failures, and does not log in when fewer than 300 are left.
- On macOS the helper has its own Screen Recording permission, listed as `node`. Without it the call is recorded, but the bot cannot see
  the game; `/record` answers that, and the bot says it in the call. Windows has no such permission (#711).

## Flow

1. A member on the call runs the recorder. ClaudeChat logs in, joins that member's voice channel, posts the notice in the
   channel's text chat ("recording started by X; react 🚫 to be left out") and changes its nickname to "🔴 Recording".
   When the hub has registered the call for game state (#536), the notice ends with "Testing a game? Enter call code
   `ABC123` in the game's Feedback panel to add its game state (not your voice or screen) to these notes." Without a
   code (an older hub, or no answer within 5 seconds) that sentence is left out and the recording goes ahead as before.
   People on the hub's opt-out list, and anyone who reacts 🚫, are never subscribed to.
2. For each utterance (a speaker's audio up to 800 ms of silence) the recorder decodes Opus to 16 kHz mono WAV, runs
   whisper.cpp on it, keeps `{speaker, start, end, text}` and deletes the WAV.
3. On stop it ends what is being said (at most 5 seconds) and the bot hangs up: it posts the stop notice ("the call notes are
   on their way"), takes its old nickname back and leaves the voice channel. Those writes are best effort, and the bot leaves
   after 5 seconds even if they hang. It stays logged in while Whisper reads the backlog, which can take minutes, so a 🚫
   still counts. Then it `POST`s the call to the hub's `/calls` with `Authorization: GitHub <the member's token>`.
4. The hub checks the notes repo is private, creates the call-notes issue (idempotent on the recorder's call id, and
   noting whose machine recorded it) and replies `{issue, url}`. The recorder posts that link in the
   channel (or why there are no notes), logs out and exits.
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

## Answering out loud (#635)

The bot speaks **only** when someone uses the wake phrase, never unprompted. Plan:
`docs/plans/635-call-bot-answers.md` (its section 3 is the full list of rules).

**Decisions (owner, 2026-12-23).**

| Question | Decision |
| --- | --- |
| Wake phrase | **"Listen up, Claude"**, at the start of a sentence. Close mishearings such as "cloud" count, and so does a full stop between "up" and the name, but both only when a pause follows the name: "listen up, cloud saves are broken" does nothing. "Claude" or "hey Claude" alone do nothing. |
| Whose voice | The recording computer's own: macOS `say`, Windows speech, `espeak-ng` on Linux. No account, and no audio leaves the computer. |
| Filing tickets mid-call (owner, 2026-12-24) | **On the spot, when asked out loud.** Filed as `needs-triage` like one a member files by hand, its text also in a public repo (someone asked for exactly that) but never who asked, with no approval in the Decisions panel. The recorder's code, not the model, decides that the spoken words ask for one. The notes list what was filed, and the triagemaster is told not to propose it again. An opt-out afterwards does not take a filed ticket back. |
| What it may know (widened by the owner, 2026-12-24) | The last 5 minutes of what people said (never its own earlier answers); the live state of the games joined with the call code; pictures of the game's window on the recording computer, with anyone's question; and the code, docs, latest commits and open tickets (with their text) of the hive's **public** repos. It can read and search those files and nothing else: no private repo, no commands, no writes. Anyone in the voice channel hears the answer. |
| Default | **On**, and said in the start notice. `"answers": false` in a member's recorder config turns it off. |

**Flow.**

1. Someone says "Listen up, Claude, how many open tickets are high priority?" and stops. The phrase is found in Whisper's
   text; there is no separate listener. With the phrase alone, the same person's next words are the question when they start
   within 10 seconds.
2. The bot plays "One sec.", and the recorder sends the question and the recent lines to the hub (`POST /calls/ask`,
   `hub/README.md`).
3. The hub adds the ticket list and asks the triagemaster's machine (or its usual fallback) through the no-tools
   `voice.summarize`. It stores nothing and logs only who asked, how long it took and how it ended. Claude Code on the
   answering machine keeps its usual local session file, with the question and those lines in it, as for call-notes asks.
4. The recorder turns the answer into speech, plays it, and adds it to the transcript as `Claude bot`. Nothing is proposed from
   the bot's lines alone.
5. On any failure it says "Sorry, I could not get an answer." and the recording is unaffected.

**Where the answer is made (2026-12-24).** Steps 2 and 3 are the fallback. When the recording computer has checkouts of the
hive's public repos (`~/.claude-hive/hives/*/projects/*`, kept on main by the hive, or `"code"` in the recorder's config), it answers
itself, on the member's own Claude account:

- `src/knowledge.mjs` keeps the repos GitHub reports as public, copies what is committed on their main branch into a temp folder (a
  checkout also has files that never were, such as export passwords), and reads their tickets and commits every 5 minutes.
- `src/brain.mjs` runs one `claude -p` per question with only Read, Grep and Glob, limited to those copies and the tickets and commits beside them. It loads
  no settings, hooks, plugins or MCP servers, and keeps no session file. It is started before the question comes, because starting is most of a
  short answer's time. Each process answers one question, so nothing said is carried into a later answer (the opt-out rule).
- The live game state comes from the hub (`GET /calls/live/:id/game`), at most 1.5 s; without it the answer goes on.
- `src/screen.mjs` (macOS and, since #711, Windows) watches the game: a picture of its window on the recording computer every 2.5 s, the
  last 12 in memory and none on disk (macOS writes each to a temp file and deletes it at once). Any question gets the newest, the one from when it began and one from 8 s before. Only a window that is a studio game's, or a
  stream popped out of Discord while somebody in the call shares one; never Discord's main window or the whole screen. When it cannot
  see the game, the bot is told why and says so, and the log says it when it happens. The start notice says all this. On by default
  (owner, 2026-12-24); `"screen": false` turns it off. The video testers record is not used: it reaches the hub a minute late.
- The system gives `screen.mjs` two things, the window list and a picture of one window; the rest is shared. On Windows
  (`src/screen-windows.mjs` and `.ps1`, #711) one hidden PowerShell process stays running and answers in JSON lines, and is ended and
  started again when it does not answer. It pictures a window with `PrintWindow` (`PW_RENDERFULLCONTENT`), never a copy of the screen, so
  a window over the game is not in the picture; it checks the window's process and title before and after, so a changed tab is dropped. A
  minimized window is not pictured. A black picture, or one where the window's content is all one colour, is a failure: Chrome and Edge do
  not draw a page while they think it is hidden, so a browser window that others wholly cover is not pictured and the bot says so. Edge writes the
  profile's name into the window's title, so the recorder reads those names from Edge's own `Local State`; no other text there is taken.
- `src/tickets.mjs`: when the spoken words ask for a ticket, the model words it and the hub files it (`POST /calls/tickets`). The bot then says
  the number the hub gave, never the model's own claim.
- When it fails, the hub is asked and the log says that the answer had no code or live state. When it takes over 25 s the bot apologises.

On macOS one speech synthesizer is kept running (`say` takes about 2 s to start), and every system plays an answer sentence by
sentence, the first while the next is made. Two real checks without Discord, in `recorder/`: `node tools/local-answer-check.mjs` (code, tickets
and voice, with an invented game state) and `node tools/game-view-check.mjs` (the pictures, of a dummy game; macOS or Windows).

**What keeps it quiet and honest.** One question at a time; a question heard while the bot speaks, or within 2 seconds after,
is ignored, but "Listen up, Claude, shut up" (or "stop", "never mind") from anyone ends the answer at once, also while it is being made; a question read more than 20 seconds late is dropped. What a microphone hears back of the bot is dropped from
the transcript; anything else said meanwhile is kept, marked `(while the bot spoke)`, and never sent. A 🚫 from anyone whose
words went into a question cancels the answer, stops it, or removes it from the notes.

**When it is off.** Before the notice is posted, the recorder turns answers off (with a log line, and without the sentence)
when the config says so, the bot lacks Speak, or this computer cannot make the cue and encode it. A hub without the route
(404) or a player that fails turns them off for the rest of the call.

**Discord.** The bot joins unmuted and needs **Speak** in the voice channel. All playing is in `recorder/src/play.mjs`; the
guard test `template/tools/agents/tests/discord-post-guard.sh` fails if another recorder file plays audio. No new message is
written.

## Game state (#536)

A tester who plays a public build of a studio game (match3 on itch.io) can add the game's own state to the call notes, so
the triagemaster's summary reads what the player was looking at next to what was said. Issue #536 first asked for the
Discord screen share; the technical plan is `docs/plans/536-call-telemetry.md`. Recording the tester's screen outside
Discord is "Screen recording (#536)" below.

**Flow.**

1. After the recorder's start checks pass and the recording exists, and before it posts the start notice, it asks the hub
   to register the call (`POST /calls/live`, signed in like `/calls`) and gets a 6-character call code. It waits at most 5
   seconds and carries on without a code on a 404, a timeout or any other error: game state never blocks a recording. A
   refused start opens no code. The start notice shows the code. The number of Discord writes is unchanged.
2. A tester types the code, and a name, into the game's Feedback panel. The game then sends its state to the hub
   (`POST /calls/game/<code>`) every few seconds until the tester leaves or the call ends.
3. When the call ends, the hub joins the game lines to the transcript by time and files them in the call-notes issue with
   the speech, as `[mm:ss] [game] <player>: <state>` lines. The recorder's call id and clock are the only link between the
   two: the hub stores the difference between its clock and the recorder's when the code is opened, and the game's own
   clock is corrected from the time it sent each batch.
4. At stop, before transcription starts, the recorder closes the code (`POST /calls/live/<id>/close`, best effort), so a
   tester's game stops sending state and video while the notes are made. The hub still takes a segment that started before
   the close for 3 minutes, and joins from a closed code. A pending call that is resent within 7 days still gets its game
   lines.

**Decisions (owner, #536).**

| Question | Decision |
| --- | --- |
| OD1: screen share or telemetry | **Both.** A bot can't receive Discord Go Live video (no bot API; the only libraries are self-bots on a person's user token, which Discord forbids and the hive's no-personal-token rule rules out), so game telemetry is built first. Recording the tester's screen outside Discord is planned separately. |
| OD2: which game session belongs to which call | **A call code** the recorder gets from the hub and shows in the start notice. Entering it in the game is the tester's consent, and only those testers' game state is recorded. A 🚫 on the notice (voice opt-out) does not stop game state: only the tester's Leave does. |
| OD3: what is sent | **Game state only, nothing personal**: build, scene, run progress (ante, round), gold, moves, score and target, the win condition, the boss and the jokers, with an event kind. No free text, no device or browser data, no IP address stored. The player label is a name the tester types beside the code. |
| OD4: where it appears | **Interleaved in the transcript**, in the same code block of the private call-notes issue, so the summary ask reads the game state next to what was said. |

**Routes** (full detail in `hub/README.md`).

- `POST /calls/live` (recorder sign-in) with `{id, clientNow}` answers `{code, expiresAt}`. It is idempotent on the call id
  for the same login (a retry gets the same code; another login gets 409). The code is 6 characters from
  `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, unique among open calls.
- `POST /calls/live/<id>/close` (same login, idempotent) closes the code without a call. The game then gets 410.
- `POST /calls/game/<code>` is **public** (like `/feedback/<project>`, with CORS); the code is the only gate. Body, at most
  16 KB: `{game, version, player, sentAt, events: [{at, kind, state}]}`, at most 50 events per batch.
  - `sentAt` and `at` are epoch ms on the game's clock. An event older than 10 minutes before `sentAt`, or after it, is
    dropped. A batch whose `sentAt` is more than 12 hours from the hub's clock gets 400.
  - `kind` is any lowercase word of 1-24 letters or `_`. The kinds match3 sends are `join`, `scene`, `round_start`,
    `round_end`, `buy`, `boss`, `snapshot` and `leave`; any other kind is stored and shown, as the lowest priority.
  - `state` has at most 16 keys (lowercase, at most 24 characters); each value is a number, a boolean, a string of at
    most 80 characters or a list of at most 10 such strings. Anything else is dropped. The fields match the game's run
    snapshot: `build scene ante round gold moves score target win boss jokers`.
  - Answers: 200 `{ok, accepted}`, 404 a code that is not open now and was not used in the last 7 days, 410 a call that has ended (the game stops),
    413 too large, 429 with `Retry-After` (the game keeps its queue). Limits: per IP 1 batch every 2 seconds (burst 5)
    and 20 wrong codes in 10 minutes; per call 10 players and 3,000 events, and at most 1,000 events from one player
    name (so one name flooding cannot starve the other testers).
- The game text added to a call is limited (6,000 characters per started 10 minutes of call) and thinned evenly over the
  call and between players, so a flood cannot bury the speech.

**Retention.** Until the call ends, game events sit only in the hub's SQLite database on its Fly volume. When the
call-notes issue is created the joined lines are kept in that private notes issue (the repo's privacy is checked on every
call), and also in the hub's database copy of the call until the notes proposal is done. Rows for a call that never arrives are deleted 7 days after the code opened. A call resent after
more than 7 days is filed without game lines. No game line is posted to Discord or to a public repo. An older recorder
against this hub, or this recorder against an older hub, records exactly as before.

## Screen recording (#536)

The owner asked for telemetry **and** the tester's screen. The game records its own picture, outside Discord, and the hub
keeps it for members. Plan: `docs/plans/536-call-telemetry.md`, Part II (decisions SD1 to SD6, all accepted by the owner).

**What a tester agrees to (SD1, SD4).** Beside the call code the game shows a separate, unticked box, "Also record the game
screen (only the game, no sound)". Only the game's own canvas is recorded: nothing else on the screen, no sound, no other
windows. While it records the game shows `● REC` with a Stop button. The start notice says the same (members can watch it for
30 days). A member deletes a tester's footage on request, at once.

**What the hub does.**

- `POST /calls/screen/<code>` is **public** like `/calls/game/<code>` (CORS, the code is the gate). One segment of video
  per request, at most 6 MB, with `Content-Length` required and the query `session` (32 hex, made by the game when the box is
  ticked), `seq` (0 to 999), `at` and `sentAt` (the game's `Date.now()`), `dur` (ms, at most 180000) and `player`. Everything that
  can be refused is refused before the body is read; the file is typed from its bytes (WebM or MP4), stored under a random
  name in `/data/screen`, and its size was reserved first. A retry of the same `(call, session, seq)` replaces the earlier
  upload. Limits (SD5): at most 4 recording at once per call and 12 sessions, 2 GB per call, 8 GB in all, 1,000 segments per
  session, 1 segment every 20 seconds per client (burst 4), and the volume keeps 1 GB free whatever the sums say. Answers:
  200, 400, 404, 410, 411, 413, 429 with `Retry-After`, 507 (a limit or full disk: the game stops the video).
- At `POST /calls` each segment gets its place on the call's clock and its expiry, 30 days after the notes are filed (SD3). A
  segment outside the call is deleted. The transcript gets `[mm:ss] [screen] <player·abcd>: recording` where a session's
  recording starts and `... stopped` where it ends or a gap of more than 90 seconds begins; these are marks, not what was on screen. The
  notes issue gets a **Screen recordings** section with, per player, the span and a link that opens the video at any
  transcript time (change `t`) and a link to the manage page.
- **Members only**, under `/api/calls/...`: the same hub sign-in as the chat attachments (signed out or not a member: 401).
  - `GET /api/calls/<callId>/screen?session=<32 hex>&t=<time>`: `t` is `h:mm:ss`, `mm:ss` (minutes may pass 59) or seconds. It
    answers 302 to the segment holding that moment, with `#t=<seconds into it>`; in a gap it goes to the next segment's start.
  - `GET /api/calls/screen/<id>`: the video, with `Range` (206) so a browser can seek, `Content-Security-Policy: sandbox` and `nosniff`.
  - `GET /api/calls/<callId>/screen/manage` and `POST /api/calls/<callId>/screen/delete` (`{session}`, or `{all: true}` for the
    whole call, and a body with neither is a 400; a form from the manage page works too): delete at once, logged with the member's login.
- The hub's own sweep deletes footage 30 days after the notes are filed and 7 days after the code opened for a call that
  never arrived, and any half-written upload or file with no row an hour after it appeared. A full store refuses new video (507); it never
  deletes old video by itself. A segment accepted after the notes were filed (the 3-minute grace) is kept and watchable, but its `[screen]` line is not
  added to the filed transcript.

**Who can watch.** Signed-in hub members: the people the hive's config repo lets in. That is not exactly the set of people
with access to the private notes repo; in this studio both are the studio members.

**Volume.** The video lives on the hub's Fly volume, grown from 1 GB to 10 GB before this deploys (about $1.35 a month more):
`fly volumes extend vol_40oyqnwoqnm7wmn4 -a hive-hub -s 10`, then `fly ssh console -a hive-hub -C "df -h /data"` shows about
9.8G. A volume can grow but not shrink, and the extend may restart the hub's machine. Rollback: `DROP TABLE call_screen;` and
`rm -rf /data/screen` on the hub.

**The game side** is a separate ticket in the game's repo. A browser build records its canvas itself (match3); its reference
for the wire format is this section and `hub/test/fixtures/screen-clock.html`. A desktop build copies in the recorder below.

### Desktop games (#640)

Godot cannot record video while a game runs, so `game-recorder/` in this repo holds one recorder that each desktop game copies
in as a pinned release. `game-recorder/README.md` is the "add this to a game" guide; the plan, with the measurements and why
this method, is `docs/plans/640-desktop-call-recorder.md`. **The hub is the same** for desktop and browser video: the same
route, limits, answers, notes and links.

- **What is recorded.** The game's own picture, read from its own texture: no other windows, no desktop, no system pointer
  (a ring marks where it is, except while the game has the mouse captured), no sound and no audio track.
  The computer asks for no screen-recording permission.
- **Consent.** As above: the call code, confirmed by the hub, and the separate unticked box. Neither is saved. Before both,
  the game's picture is never read; ticking the box only warms the encoder up on a blank picture.
- **Format.** H.264 in MP4 from the system's own encoder, fitted within 854x480 at 15 frames a second and 500 kbit/s, in
  segments of 60 seconds with a key frame every 2 seconds. A minimized window is a gap.
- **Uploads** go one at a time at no more than 1 Mbit/s, so they do not fill the line an online match uses. A game may hold
  them during a round: two finished segments wait, and a session's first is sent at once so that the notes can link it.
- **Dropped footage.** A segment is deleted when uploaded, after 2 minutes of failing, at 9 minutes old, when more than 4
  wait, and when the game quits. 404, 410 and 507 delete what that call recorded. Testers behind one router share the hub's
  rate limit and may lose their last segment.
- **Slow computers** get 7 frames a second, then no video; game state goes on. A recording that ends by itself says why on
  the screen for 10 seconds, unless the game hides the badge. On an AMD card under ANGLE the picture is read through shared
  memory, so that a large window does not count as a slow computer (#659, `docs/plans/659-recorder-large-window.md`).
- **Not available** on Linux, the web export of a desktop game, Windows on ANGLE, Windows without Media Foundation and
  headless runs: the box is disabled and says so.
- **Not yet known:** what recording costs on Windows (the plan's step 1).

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
  one 200 and one 409, a GitHub failure on the notes frees the id for a retry. An answer with a typo between its parts is
  read item by item, and one with a stray curly bracket is read with that bracket left out; one that cannot be read is asked for again at once, three times in all. A proposal that fails (no TM machine, a
  timeout, no JSON in three asks, GitHub down) is retried every 15 minutes for a day, then noted on the call-notes
  issue; closing that issue by hand before anything was filed stops the retries; items already filed are never filed again.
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
  Linux): `discord.js`, `@discordjs/voice` with DAVE support, and a WebAssembly Opus decoder with its own memory per speaker (`opus-decoder`), so
  nothing has to compile on Windows. whisper.cpp's `whisper-cli` on the PATH, with a model file (`base.en` by default;
  `small.en` is more accurate and fine on a laptop).
- One command: `npm run record` in `recorder/` (or a `hive` subcommand later). It signs in to the hub with `gh auth
  token` and fetches the bot token and server id from `GET /calls/bot`, keeping them in memory only (decision: the
  token is never committed, not even to the private config repo, and never stored on a member's disk). A small local
  config file holds only the member's own Discord user id (to find their voice channel), the hub URL and the Whisper
  model path.
- One recording per server at a time: a bot can be in only one voice channel per server, so the recorder refuses to start
  when ClaudeChat is already in one. A recorder that has hung up and only transcribes does not count, so the next call can be
  recorded meanwhile. That is why the nickname goes back **before** the bot leaves: put back later, it would undo the next
  recorder's "🔴 Recording". The only thing the first one still writes is its notes link.
- Auto-stop: nobody but bots left for 2 minutes, or 3 hours. Ctrl+C stops and still sends what was recorded.
- If the hub cannot be reached at the end, the transcript is saved locally and sent again on the next start.
- Tests: utterance windowing, opt-out filtering (list and 🚫), auto-stop timers, the single-channel guard and the payload
  shape, with Discord, Whisper and the hub faked. `discord-post-guard.sh` scans `recorder/` with an allowlist.

### PR 2 as built

`recorder/` (see its `README.md` for setup): `src/session.mjs` (a recording: presence, opt-outs, the 2-minute and 3-hour timers, the
payload, saving a call the hub could not take), `src/audio.mjs` (48 kHz stereo to 16 kHz mono, WAV, cutting at 30 s, dropping
sounds under 400 ms), `src/opus.mjs` (one Opus decoder per speaker, on `opus-decoder`; the start fails when none can be loaded),
`src/utterances.mjs` (the utterances still being spoken, ended and waited for at a stop), `src/whisper.mjs` (`whisper-cli` with an argument list, temp WAV deleted at once), `src/hub.mjs` (sign-in
with `gh auth token`, the bot, opt-outs, `POST /calls`), `src/pending.mjs`, `src/config.mjs`, `src/discord.mjs` (the only part
that needs a live Discord: login, the member's channel, voice receive with `AfterSilence` 800 ms, no privileged intents),
`src/finish.mjs` (the stop: hang up first, then transcribe and send) and `src/notices.mjs` (every Discord write: the start
notice with its 🚫 reaction and nickname, the stop notice, one link or why there is none).
`discord-post-guard.sh` fails if another recorder file writes to Discord and pins notices.mjs to exactly those writes. CI runs
`node --test` in `recorder/`. A 🚫 mid-call also throws away what was already recorded from that person. A call with nothing
transcribed is not sent (the channel is told). The recorder was not run against a live Discord in this PR (it needs the bot
re-invited and a model file); the first real call is the live check.

## Human prerequisites

- On ClaudeChat's application page (Discord Developer Portal, OAuth2), re-invite it with the `bot` scope and the View
  Channel, Connect, Speak (to answer out loud, #635), Send Messages, Add Reactions, Read Message History and Change
  Nickname permissions. No privileged intents.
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
- **Whisper speed.** `base.en` runs faster than real time on a recent laptop. A backlog only delays the notes: the bot has
  already left the call.
- **No TM online.** `voice.summarize` falls back to another connected member's machine, else fails at once; the hub
  retries every 15 minutes for a day. The call-notes issue already exists, so nothing is lost.
- **Prompt size on Windows.** A summary ask's prompt is a command-line argument on the machine; parts are kept under
  26 000 characters for Windows' ~32 000 limit.
