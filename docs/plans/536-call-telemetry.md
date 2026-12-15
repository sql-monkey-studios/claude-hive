# Game state beside the call transcript: technical plan (issue #536)

Status: **draft.** OD1 is answered (2026-12-14, below): telemetry **and** screen recording. Part I (§0 to §7, the
telemetry, planned at `dc35cc5`) stands. Part II (§8 to §14, the screen recording outside Discord, planned at `8e37da3`)
awaits the owner's decisions SD1 to SD6 (§8)
and a call on its unreviewed cycle-4 revisions (§14).
The stable contract is issue #536 (labels `needs-plan`, `ready-for-agent`, `high`; filed from the call notes
`sql-monkey-studios/sqlmonkey-hive#3`, line `[01:45]`). It asks for a plan that answers four questions: can the studio
bot capture the Discord screen share; if not, what telemetry the game would emit; where that is stored (private, like
the transcript); and how it joins the transcript's timestamps. This plan answers those four questions, then says how to
build the answer, in what order, and how each part is proved. It does not restate the call recorder's design
(`docs/hub/call-recorder.md`).

## 0. Decisions this plan needs from the owner before `/atlas-implement`

| ID | Question | Recommended | Why it needs a person |
| --- | --- | --- | --- |
| OD1 | The call asks for screen-share capture first and telemetry only "if the Discord thing is unfeasible". Is screen-share capture ruled out (see §1, F1 to F4), so that telemetry is the route? | **Yes, telemetry.** A bot can't receive Go Live video. The only libraries that touch it are self-bots that run on a person's user token, which Discord's terms forbid. Recording the recording member's own screen would work, but it captures whatever that member's screen shows, sees only one stream at a time, needs a vision model to read the game state back out, and stores video. | The call named screen capture as the preferred route. Dropping it is the owner's call. |
| OD2 | How does the hub know which game session belongs to which call? The game is public on itch.io, so anyone can be playing. | **A call code.** When a recording starts, the recorder asks the hub for a 6-character code and puts it in the start notice. A tester who types the code into the game joins that call. Entering the code is the tester's consent, and only those testers' game state is recorded. | It adds a step for testers, and it changes the consent text of the start notice (call-recorder.md, "Start, stop, opt out"). |
| OD3 | Which game state is sent? | **Game state only, and nothing personal.** The fields are build, scene, run progress (ante, round), gold, moves, score and target, the win condition, the boss and the jokers. Each sample carries an event kind (TD3). There is no free text, no device or browser data, and no IP address is stored. The player label is a name the tester types beside the code. | It sets what testers are asked to share. |
| OD4 | Where do game lines appear? | **Interleaved in the transcript**, as `[mm:ss] [game] <player>: <state>` lines in the same code block on the private call-notes issue. The triagemaster's summary ask then reads the game state next to what was said. | It changes how the call-notes issue reads, and it changes what the summary ask is given. |
| OD5 | The game side lives in `tkneeland/match3`. Should this plan's approval also file the match3 ticket (§3, D4), so that the triagemaster triages it there? | **Yes, file it once the hub part is deployed**, as `needs-triage` with a `Depends on:` line that links this issue's PR. | It files work in another repo. |

**OD1 answer** (tkneeland on #536, 2026-12-14): "i think we need telemtry AND screen. so we need a way to get the user's
screen recorded, then, outside of discord." So telemetry (this part, OD2 to OD5 as recommended) is kept, Discord
screen-share capture stays ruled out (F1 to F4), and the tester's screen is recorded outside Discord. Part II (§8) plans
that. The one sentence in this part that changes is the exclusion "Any screen, video or screenshot capture" in §3, which
Part II replaces.

## 1. Facts this plan rests on (found while planning)

**Is screen-share capture feasible? (OD1)**

- **F1. The recorder receives audio only.** `recorder/src/discord.mjs` joins with `@discordjs/voice` 0.19.2 and reads
  `connection.receiver.subscribe(userId)`. That stream is Opus audio for each speaker, with DAVE end-to-end encryption.
  The library has no video receive and no Go Live (stream) connection.
- **F2. Discord has no bot API for Go Live.** A Go Live stream is a separate media connection that Discord relays only
  to a viewer who is watching it
  ([Discord engineering, "How it all goes live"](https://discord.com/blog/how-it-all-goes-live-an-overview-of-discords-streaming-technology)).
  No documented bot endpoint joins as a viewer. The request for bot Go Live support is open on Discord's own feedback
  site ([support.discord.com community post](https://support.discord.com/hc/nl/community/posts/360050473371-Now-that-Go-Live-is-an-official-feature-I-would-love-if-bots-could-use-the-feature)).
- **F3. The only workaround is a self-bot.** The packages that drive Go Live (`@dank074/discord-video-stream` and its
  forks, on [npm](https://npmjs.com/package/@dank074/discord-video-stream)) run on `discord.js-selfbot-v13` with a
  person's user token. They also only send video, they don't receive it. Self-bots break Discord's terms and put that
  person's account at risk, and the hive has a standing rule that no person's token is handled by the hive
  (call-recorder.md, "Bot token").
- **F4. Local screen recording would work, but at a cost.** The recording member's machine could record its own screen
  while it watches the share. That records whatever is on that screen, other windows included. It sees only the one
  stream that member is watching, needs the OS screen-recording permission (on macOS, Windows and Linux, three different
  ways), produces about 1 GB an hour of video, and still needs a vision model to turn pixels into game state. The
  recorder's promise that "audio never leaves the machine" has no equivalent for video. Rejected under OD1.

**What the game already has**

- **F5. match3 is a Godot 4 web build on itch.io** (`deploy-web.yml`: `butler push build/web pookman4/match3:web`).
  Testers play it in their own browser, on their own machine. The recording member's machine can't see their game.
- **F6. The game already talks to the hub.** `scripts/FeedbackOverlay.gd` (an autoload, so it is in every scene) posts
  JSON with `HTTPRequest` to `https://hive-hub.fly.dev/feedback/match3`, and the hub answers CORS
  (`hub/src/server/app.ts`, `/feedback/:project`). So a cross-origin POST from the web build to the hub already works in
  production.
- **F7. The game already builds a run-state snapshot.** `FeedbackOverlay._build_context()` reads build, scene, ante and
  round, gold, swaps left, the win condition and target, this round's stats, the boss and the jokers from `RunData`. It
  doesn't throw. The telemetry is that same set of fields as a flat dictionary instead of text.
- **F8. The call that asked for this contains a moment it would have explained:** `[13:39]` "I completed a level … clicked
  next to go to the shop … it sent me back to the welcome menu … my game state was erased." A `scene` event would have
  pinned it down.

**Timestamps today**

- **F9. Transcript times are relative to the recorder's clock.** `Recording.utterance` stores `start = startAt -
  startedAt`, in ms. `startAt` is `Date.now()` on the recorder's machine when the first packet of the utterance arrived,
  and the end of an utterance is 800 ms of silence. The hub receives `startedAt` as an ISO time
  (`calls.ts parseCall`) and prints `[mm:ss]` from `start` (`stamp`). Nothing records the recorder's clock skew.
- **F10. The call goes to the hub only when it ends** (`POST /calls`, idempotent on the call id). The hub stores the
  parsed call in `call_notes.call` until the proposal is done, then sets it to NULL. A call the hub couldn't take is
  saved on the recorder's disk and resent at the next start (`pending.mjs`), which may be days later.
- **F11. The recorder talks to the hub before it posts anything.** `main.mjs` calls `hub.bot()` and `hub.optouts()` and
  only then posts the start notice (`begin.mjs`: notice first, then join). There is room to register the call with the
  hub in that window.
- **F12. The Discord post guard pins the recorder's writes.** `template/tools/agents/tests/discord-post-guard.sh`
  requires `notices.mjs` to make exactly `send x3, react x1, setNickname x2`. Changing the start notice's **text** keeps
  those counts. Adding a post would not.
- **F13. Every repo the summary ask can file into is checked for privacy.** `itemBody` puts quotes only into private
  repos (`isPrivate`), and the notes repo must be private or the hub refuses the call (503). match3 is public, so its
  filed items get the title and a link, never quotes.

## 2. Technical decisions resolved in this plan

These are mechanics the issue leaves open. TD1 and TD2 follow from OD2, TD3 from OD3, and TD5 from OD4.

- **TD1. The live call and its code: `POST /calls/live` (recorder sign-in, like `/calls`).**
  - Body `{id, clientNow}`: the recorder's call id and its `Date.now()`. Answer `{code, expiresAt}`.
  - The hub stores a row in `call_live` (call id, code, login, `skew_ms = hubNow - clientNow`, opened, closed). It's
    idempotent on the call id for the same login, so a retry gets the same code. A different login gets 409.
  - The code is 6 characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ` (no 0/O or 1/I/L). It is unique among open calls.
  - A code is open from registration until the call's `POST /calls` arrives, until the recorder closes it, or for at
    most 4 hours (the hub's call cap).
  - **Close without a call (N2): `POST /calls/live/:id/close`** (recorder sign-in, same login; idempotent). The recorder
    calls it, best effort, on every stop that didn't end in an accepted `POST /calls`: nothing transcribed (`empty`), a
    refusal, or a call saved to disk as pending. A closed code answers the game with 410 at once. A pending call that is
    resent within 7 days still joins its game lines from the closed row (TD5).
  - The skew bias is the one-way latency of that request (under 1 s). It is the only clock correction the recorder
    needs, because the transcript is relative to `startedAt` on the same clock.
- **TD2. The game's route: `POST /calls/game/:code` (public, CORS, like `/feedback/:project`).**
  - Body `{game, version, player, sentAt, events: [{at, kind, state}]}`, at most 16 KB.
  - Validation:
    - `game` must be one of the site hive's project ids, and is used only as a label.
    - `player` is cleaned with `cleanName`, at most 40 characters, and defaults to `player`.
    - `sentAt` and each `at` are epoch ms on the game's clock. An event outside `sentAt - 10 min <= at <= sentAt` is
      **dropped**, and the rest of the batch is kept, the same way bad `state` values are dropped (A2).
    - The game's clock may be off by up to 12 h: a batch with `|hubNow - sentAt|` over 12 h gets 400 (A3).
    - At most 50 events in a batch.
    - `kind` matches `^[a-z_]{1,24}$`.
    - `state` has at most 16 keys, each matching `^[a-z][a-z0-9_]{0,23}$`. Each value is a finite number, a boolean, a
      string of at most 80 characters (run through `cleanText`), or a list of at most 10 such strings. Anything else is
      dropped, not stored.
  - Clock: each event's hub time is `at + (hubReceive - sentAt)`. One request corrects its own batch, within the 12 h
    bound above.
  - Answers:
    - 200 `{ok, accepted}`;
    - 404 for a code that is not open now and never was;
    - 410 for a code whose call has closed, which tells the game to stop. A 410 does confirm that the code once
      existed, but that is of no use once the call is over (A4). A lookup prefers the open row, because a code is unique
      only among open calls and can be issued again;
    - 413 too large;
    - 429 with `Retry-After`.
  - Limits:
    - per client IP (`fly-client-ip`), 1 batch every 2 s with a burst of 5, and 20 code misses (404) in 10 minutes then
      429 for 10 minutes. Three or more testers behind one NAT can go over the steady rate. They are only delayed,
      because the game keeps its queue on 429 (TD3, A8);
    - per call, at most 10 players and 3,000 events, after which the route answers 200 with `accepted: 0`;
    - a batch is stored as one SQLite transaction.
  - The hub stores one row per event in `call_game_events` (call id, player, hub time, kind, state JSON). Two events in
    a row with the same player, kind and state are stored once. Lines are rendered only at the join (TD5).
- **TD3. What match3 sends (the contract for D4; OD3).**
  - Event kinds: `join` (on entering the code), `scene` (every scene change, including to `StartMenu`, which is F8's
    crash), `round_start`, `round_end` (with `result=won|lost` and the final score), `buy` (shop purchase, with
    `item=<id>`), `boss` (a boss round starts), `snapshot` (every 30 s, but only if the state changed) and `leave`.
  - `state` holds the `_build_context` fields as keys: `build scene ante round gold moves score target win boss jokers`.
  - The game queues events and sends them every 5 s, and at once on `scene` and `round_end`.
  - How the game handles each answer (A2):
    - 200: the sent events leave the queue.
    - 404 on the `join` batch: it shows "call code not found, check it" and stays out of the call (N5).
    - 404 or 410 later on: it stops, empties the queue and shows "call ended".
    - 429: it keeps the queue and waits for `Retry-After`.
    - Network error or 5xx: it keeps the queue and retries with backoff, up to 60 s.
    - 400 or 413: it drops that batch and goes on.
    - The queue holds at most 200 events. Before each send, the game drops events older than 9 minutes, so a throttled
      or offline tab never trips the hub's 10-minute window.
- **TD4. The recorder registers the call and shows the code.**
  - `main.mjs` calls `hub.live(rec.o.id, Date.now())` after `startProblem` passes and `new Recording` exists, and before
    `beginRecording`. A refused start therefore never opens a code (A5).
  - A 404 (an older hub, or `/calls` off), a timeout (5 s), or any other error is logged. The recording then goes ahead
    **without** a code: telemetry never blocks a recording, and it delays the start notice by at most 5 s.
  - `startText(who, code)` adds one sentence when there is a code: "Testing a game? Enter call code `ABC123` in the
    game's Feedback panel to add its game state (not your voice or screen) to these notes."
  - The number of Discord writes is unchanged (F12).
- **TD5. The join happens at `POST /calls`, in the hub (OD4).**
  - **Where in `submit` (A1).** `takeFor` runs after the privacy check and **before** the `INSERT OR IGNORE` that claims
    the call id, because that INSERT stores the call JSON that `step()` later reads. It works on a `call_live` row with
    the caller's login whether the row is open or already closed, as long as the row is within the 7-day retention. A
    retry after a 502, a 409 or a crash therefore still finds the events. It closes an open row.
  - The `call_game_events` rows are deleted only after the `UPDATE … status = 'posting'`, so they are deleted once the
    notes issue exists. The early return for a call that is already filed (`known`) doesn't touch them.
  - Each event's call time is `hubTime - (call.startedAt + skew_ms)`. Events before 0 or after `endedAt + 5 s` are
    dropped.
  - **The game text has a budget that grows with the call, and it is thinned evenly over time (B1, N1).**
    - **Budget.** `G_max = 6_000` characters for every started 10 minutes of the call (`endedAt - startedAt`). That is
      36,000 an hour, and at most 144,000 for the 4-hour cap. The budget counts whole printed lines, including the
      `[mm:ss] [game] <player>: ` prefix (N3). A normal session does **not** fit whole when measured at full state
      (cycle-3 review): a full-state line is about 150 to 200 characters, so a player-round with its scenes, buy and
      snapshots is about 1,500, and 3 testers come to about 90,000 an hour against 36,000. Tier 1 alone is about 600 per
      player-round, so at 3 testers it is right at the edge
      (36,000 an hour) and with more testers it is thinned too. Tiers 2 and 3 are thinned evenly. That is the intended
      behaviour; V3b asserts coverage, not "nothing left out".
    - **Selection, before rendering.** Lines are chosen in three tiers:
      1. `join`, `leave`, `scene`, `round_end` and `boss`;
      2. `round_start` and `buy`;
      3. `snapshot` that changed something.

      A tier that fits is kept whole. A tier that doesn't fit is thinned: the remaining budget is split equally between
      players, and each player keeps lines spaced evenly across the whole call, so later moments are kept as often as
      earlier ones. A lower tier is considered only once every higher tier is whole. Selection measures each line at its
      full-state length, so the rendered text never comes out longer.
    - **Rendering, after selection (N4).**
      - A player's first kept line and each kept `round_start` carry the full state.
      - Every other kept line carries only the keys that changed since that player's previous **kept** line, so a reader
        never sees a delta against a line they can't see. A line with no changed key prints only its kind.
      - The format is `kind key=value …`, and each line is cut to 200 characters.
    - When anything was left out, one final line `[game] (N game lines left out to keep the notes short)` is added.
    - **Bound on summary asks (N3).** `transcriptChunks` packs greedily, and no line is longer than `L = 2_100`
      characters (a 2,000-character segment plus its prefix). So every part except the last holds more than
      `26_000 - L` characters, and `parts ≤ floor((S + G) / (26_000 - L)) + 1`, where S is the speech text and G ≤
      `G_max` is the game text. This bounds the **total**: a one-hour call with an hour of speech has at most
      `floor((S + 36_000) / 23_900) + 1` parts. It does not bound the increase over a speech-only call, which can be 3
      when speech happened to pack tightly (cycle-3 review, N3).
  - The events become `CallReport.game: {player, start, text}[]`, which is stored in `call_notes.call` with the rest.
  - `transcriptChunks` merges speech and game lines by `start`. Speech sorts first on a tie.
  - A game line prints as `[mm:ss] [game] <player>: <line>`. Speech can't fake one: a speaker name passes `cleanName`,
    which removes `[` and `]`.
  - A call that comes from an older recorder (no `call_live` row) has no game lines and prints exactly as today.
  - `callBody`'s header gains "Game state from: <players>" when there are game lines.
  - The proposal prompt gains one sentence: "Lines marked `[game]` are the game's own state report from a player's
    build at that moment, not speech; use them to tell what the player was looking at." `parseProposal` already accepts
    any real transcript line as a quote, so a game line can be quoted. F13 keeps it out of public repos.
- **TD6. Storage and retention (the "private, like the transcript" question).**
  - Until the call ends, game events sit only in the hub's SQLite database on its Fly volume, which is reachable only by
    the hub.
  - The joined lines then live only in the call-notes issue in the private notes repo (F13). The repo's privacy is
    rechecked on every call, as today.
  - Rows for a call that never arrives are deleted 7 days after the code opened. Seven days, not 24 hours, because of
    F10: a call saved on the recorder's disk is resent at the next start. The sweep runs on the `CallNotes.tick` timer.
    A call resent after more than 7 days is filed without its game lines, and D3 documents that (A6).
  - No game line is ever posted to Discord or to a public repo.
- **TD7. One new hub module, `hub/src/server/call-game.ts` (`CallGame`).** It owns the two tables, the code, the game
  route's validation and limits, the line rendering, `takeFor(callId, login, startedAt, endedAt)` and the sweep.
  `calls.ts` calls `takeFor` from `submit`. `calls.ts` is already 648 lines, and the game route is public while
  `/calls` is members-only, so the code is kept apart.

## 3. Deliverables and order

There is one claude-hive PR (D1 to D3), plus one match3 ticket (D4) filed after that PR deploys.

### PR 1: claude-hive (the hub deploys on merge; the recorder runs from a member's checkout)

- **D1, hub** (TD1, TD2, TD5, TD6, TD7). It touches:
  - `hub/src/server/call-game.ts` (new);
  - `hub/src/server/calls.ts` (`CallReport.game`, `submit` calls `takeFor`, `transcriptChunks`, `callBody`,
    `proposalPrompt`);
  - `hub/src/server/app.ts` (`POST /calls/live` and `POST /calls/live/:id/close` behind `recorder`; `OPTIONS` and `POST /calls/game/:code` with CORS and
    a 16 KB `bodyLimit`);
  - `hub/src/server/index.ts` (wiring);
  - `hub/test/call-game.test.ts` (new) and `hub/test/calls.test.ts`.

  Steps:
  1. Add the tables and the code.
  2. Add the game route: validation, rendering and limits.
  3. Add `takeFor` and the merge into the transcript.
  4. Add the sweep.
  5. Add the prompt sentence.
- **D2, recorder** (TD4). It touches:
  - `recorder/src/hub.mjs` (`live()` with a 5 s timeout and `null` on 404, and `closeLive()`);
  - `recorder/src/main.mjs` (registers the call before `beginRecording`, and closes the code in `finish` unless the post was accepted);
  - `recorder/src/notices.mjs` (`startText(who, code)`);
  - `recorder/src/begin.mjs` (passes the code);
  - `recorder/test/io.test.mjs` and `recorder/test/session.test.mjs`.
- **D3, docs.**
  - `docs/hub/call-recorder.md` gains a "Game state (#536)" section (flow step, decisions OD1 to OD4, the route, and
    retention), and its Flow step 1 notice text is updated.
  - `hub/README.md` documents the two routes.
  - `recorder/README.md` notes the code in the notice.
  - `template/docs/agents/hive.md` is not touched. No hive rule or script behaviour changes, so planning.md's "same PR"
    policy doesn't apply.

Order: D1 first, then D2, since the recorder handles a 404 anyway. D3 goes alongside. The files expected to collide are
`calls.ts` (D1 only) and `notices.mjs` (D2 only), so a single worker can do it all in order.

### After PR 1 deploys

- **D4, the match3 ticket (OD5).** File it in `tkneeland/match3` as `needs-triage`, titled "Send game state to a recorded
  dev call (call code)". The body has:
  - the TD2 wire format and the TD3 event list;
  - the UI: a "Join a call" code and name field in the Feedback modal; while joined, a small `● Call ABC123` label with
    Leave; stop on 404 or 410;
  - `Depends on:` this issue's PR;
  - a `Touches` list (`scripts/FeedbackOverlay.gd`, `scripts/Main.gd`, `scripts/Shop.gd`, `scripts/RunData.gd`) for the
    triagemaster to confirm.

  Its own plan and tests belong to match3.

### Explicit exclusions

- Any screen, video or screenshot capture in PR 1. Part II (§8 to §14) plans it as PR 2 and match3 ticket D7.
- Mapping a player name to a Discord speaker automatically. The tester types the name, and the reader matches them up.
- A 🚫 voice opt-out does not stop game state. Only the tester's Leave does, since entering the code is the consent.
- Any game but match3 in D4. The hub route is game-agnostic (any site hive project id).
- Changes to the Decisions panel, filing, or the 10-item cap.

## 4. Coverage of the contract

| Issue #536 asks | Answered in | Built by | Proof (§5) |
| --- | --- | --- | --- |
| Is screen-share capture by the ClaudeChat bot feasible? | §1 F1 to F4, OD1 | none (a finding) | V0 (owner decision recorded) |
| What telemetry the game would emit | OD3, TD3 | D1 (accepts), D4 (emits) | V2, V7 |
| Where it is stored, private like the transcript | TD6 | D1 | V4, V6 |
| How it joins transcript timestamps | TD1, TD2, TD5, F9 | D1, D2 | V3, V3b, V4, V6 |
| Touches the call-recording code and docs | §3 | D1, D2, D3 | V1, V5, V8 |
| A telemetry hook in match3 as a separate ticket | OD5, D4 | D4 | V7 |

## 5. Verification map

Run surface: **local + deployed**. Evidence root: `test-results/` (clear it before capturing, and commit it on the
feature branch). Captured output goes to `test-results/call-telemetry/<check>.txt`, sanitized: no GitHub token, no bot
token, no call code from a real call, and no transcript text.

| ID | Criterion | Command or action | Real dependency | Expected | Evidence | Earliest checkpoint | Invalidated by |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V0 | The owner has settled OD1 to OD5 | the owner's answer on #536 or in the Decisions panel | none | a recorded answer per OD | the issue comment link in the PR | before `/atlas-implement` | a later change of answer |
| V1 | `POST /calls/live` and `POST /calls/live/:id/close`: <ul><li>401, 403 or 503 as for `/calls`;</li><li>404 when calls are off;</li><li>a code from the alphabet;</li><li>the same code on retry by the same login, and 409 for another login;</li><li>`skew_ms` stored;</li><li>close is idempotent and refused for another login;</li><li>the game gets 410 right after close.</li></ul> | `npm --prefix hub test -- call-game calls` | none (in-memory SQLite, fake clock) | tests pass | `test-results/call-telemetry/hub-test.txt` | D1 step 1 | `call-game.ts`, `app.ts` |
| V2 | The game route: CORS on OPTIONS and POST; each validation rule in TD2 (unknown keys and bad values dropped, a bad `at` window or `sentAt` refused); 404 for an unknown code with the same body as a never-made one; 410 after close and after 4 h; 413; the IP and miss limits with `Retry-After`; the player and event caps; repeated identical states stored once; a rendered line at most 300 characters | same | none | tests pass | same | D1 step 2 | `call-game.ts`, `app.ts` |
| V3 | The join: <ul><li>with a recorder skew of +90 s and a game clock skew of −3 h, a game event and a speech segment made at the same real instant print the same `[mm:ss]`;</li><li>events outside the call are dropped;</li><li>speech sorts first on a tie;</li><li>`[game]` lines can't be forged by a speaker name;</li><li>a call with no `call_live` row prints exactly as before (a snapshot test on today's output);</li><li>the prompt holds the `[game]` sentence.</li></ul> | same | none | tests pass | same | D1 step 3 | `calls.ts transcriptChunks`, `callBody`, `proposalPrompt`, `call-game.ts takeFor` |
| V3b | The game-text budget (B1, N1 to N4): <ul><li>**flood**: 10 players at the 3,000-event cap, each line differing, in a 20-minute call: the game text is at most 12,000 characters, the "left out" line is present, and the merged part count satisfies the TD5 formula;</li><li>**normal session**: 60 minutes, 3 testers, a round every 3 minutes with scene, buy and snapshot events, at realistic full-state line lengths (stated in the fixture). Every 10-minute window of the call has game lines for each tester, and the game text is within budget (coverage only: whether tier 1 fits whole is at the edge, TD5);</li><li>**over budget, thinned evenly**: the same session at 8 testers. Tier 1 is itself thinned evenly per player, tiers 2 and 3 are dropped, and each tester's kept lines in the last 10 minutes number at least half of those in the first 10;</li><li>**deltas against kept lines**: after thinning, each delta line's keys differ from that player's previous kept line;</li><li>a `snapshot` with no change is skipped.</li></ul> | same | none | tests pass | same | D1 step 3 | `call-game.ts` selection and rendering, `G_max` |
| V4 | Retention and retries: <ul><li>rows are deleted once the notes issue exists;</li><li>a call that never arrives is swept after 7 days;</li><li>a pending call resent within 7 days still gets its game lines;</li><li>a `createIssue` failure (502) followed by a retry still gets them, from a closed `call_live` row (A1);</li><li>a `known` early return leaves rows untouched.</li></ul> | same | none | tests pass | same | D1 step 4 | `call-game.ts` sweep and `takeFor`, `calls.ts submit` |
| V5 | Recorder: <ul><li>`live()` sends the id and `clientNow` with the sign-in header;</li><li>404 or a 5 s timeout gives `null`, and recording goes ahead;</li><li>a refused start (`startProblem`) opens no code;</li><li>the notice holds the code only when there is one;</li><li>`close` is called on an empty, refused or saved stop, and not after an accepted post (N2);</li><li>Discord write counts are unchanged.</li></ul> | `cd recorder && node --test`; `bash template/tools/agents/tests/discord-post-guard.sh` | none (fake hub and Discord) | both pass; the guard prints `send x3, react x1, setNickname x2` | `test-results/call-telemetry/recorder-test.txt`, `post-guard.txt` | D2 done | `recorder/src/**` |
| V6 | **Live join on the deployed hub** (human-gated, below): a real recorded call whose game lines line up with speech to within 2 s, on a private notes issue | below | real Discord, the deployed hub, real GitHub | as below | `test-results/call-telemetry/live.md` (times and offsets only, no transcript text) | after PR 1 deploys | any change to TD1, TD2 or TD5 code, or to `discord.mjs` timing |
| V7 | The match3 ticket is filed with the TD2 and TD3 contract and `Depends on:` | `gh issue view <n> -R tkneeland/match3` | real GitHub | the body has the wire format, the event kinds and the dependency | the issue link in the PR or the closeout | after PR 1 deploys | a change to TD2 or TD3 |
| V8 | Deployed smoke: `OPTIONS /calls/game/XXXXXX` answers 204 with CORS; `POST` with a never-issued code answers 404; `POST /calls/live` with no token answers 401 | `curl -s -o /dev/null -w '%{http_code}' -X OPTIONS <hub>/calls/game/ZZZZZZ`, and the same for the other two | the deployed hub | 204, 404, 401 | `test-results/call-telemetry/deployed-smoke.txt` | after PR 1 deploys | a hub redeploy touching `app.ts` or `call-game.ts` |
| DoD | `npm --prefix hub run typecheck`, `npm --prefix hub test`, `npm --prefix hub run build`, `node --test` in `recorder/`, and `bash template/tools/agents/tests/discord-post-guard.sh` all pass on the PR's head | those commands | none | exit 0 | the PR description and `test-results/call-telemetry/*.txt` | the PR | any later commit on the PR |

**Fixtures.** The hub tests use an in-memory better-sqlite3, an injected `now`, and the fake GitHub objects already in
`calls.test.ts`. Requests go through `app.request()` as in `app.test.ts` and `feedback.test.ts`. The recorder tests use
the injected `fetchFn` and fake timers already in `io.test.mjs`. Nothing is provisioned outside the repo, so nothing
needs cleanup.

**Live join (V6), human-gated.**
- **Prerequisites:**
  - PR 1 is deployed (V8 passes);
  - a member with a working recorder (whisper.cpp, model, `gh` signed in) is on a voice call with one other person who
    agreed to a test recording;
  - `curl` is available on the second person's machine. The match3 side doesn't exist yet, so `curl` stands in for the
    game.
- **Human actions:**
  1. The member runs `npm run record`. Expect the start notice to show a call code.
  2. The second person stays silent for about 2 s, so the utterance starts at the marker (F9, A7). They then post one
     batch, saying "marker one" aloud at the moment they press Enter:
     `curl -s -X POST <hub>/calls/game/<code> -H 'Content-Type: application/json' -d '{"game":"match3","version":"test","player":"Tester","sentAt":<ms>,"events":[{"at":<ms>,"kind":"scene","state":{"scene":"Shop"}}]}'`,
     where `<ms>` is `$(($(date +%s)*1000))`. Expect 200 `accepted: 1`.
  3. They repeat this about a minute later with "marker two" and `"scene":"Main"`.
  4. The member stops the recorder. Expect the call-notes link.
  5. Once stopped, the same `curl` answers 410.
- **Expected:** the private call-notes issue's transcript has two `[game] Tester:` lines, each within 2 s of the
  `[mm:ss]` of the line where "marker one" and "marker two" were said. Record only the two pairs of stamps and their
  difference in `live.md`.
- **Post-check and cleanup:**
  - the hub log shows the call's `call_game_events` rows deleted;
  - the summary ask may file `needs-triage` suggestions from the test call. Decline them in the Decisions panel.

**Candidate evidence from planning** (a baseline only, not criterion evidence):
- `node --test` in `recorder/` at `dc35cc5`: 29 tests passed, 0 failed (macOS, node v26.13.0).
- `npm --prefix hub test`: **BLOCKED** locally because hub `node_modules` is not installed in this worktree. Run
  `npm --prefix hub ci` first.
- Feasibility research (F2, F3): a web search on 2026-12-14 found no bot Go Live API and only self-bot send-side
  libraries. That evidence is invalidated if Discord ships a bot video or stream API.

## 6. Rollout, rollback, security

- **Rollout.**
  1. Merge PR 1. The hub deploys itself, with no config change: the routes are off when `/calls` is off.
  2. Run V8.
  3. Members pull claude-hive to get the recorder change. An old recorder against the new hub records exactly as today.
     A new recorder against an old hub gets 404 and records without a code.
  4. Run V6 on the next convenient call.
  5. File D4 (V7).
- **Rollback.** Reverting PR 1 removes both routes. Open codes stop working, and the game side (once built) sees 404
  and stops. A call that a new recorder already registered is filed without game lines. A revert also removes the sweep,
  so the rollback runs `DROP TABLE call_game_events; DROP TABLE call_live;` on the hub's database (`fly ssh console`,
  `sqlite3`). Otherwise typed player names would stay past TD6's 7 days (A6).
- **Security and privacy** (a public network route and data from players; red-team required by policy).
  - **The game route is public and unauthenticated, like `/feedback`.** A code is the only gate. It is valid only while
    one call is live (at most 4 hours), it is shown only in the voice channel's text chat on the studio server, and it is
    limited per IP and per call. Guessing one takes about 887 million tries against 20 misses per 10 minutes per IP.
  - **Worst case.** Someone who saw the code floods the call up to the intake caps.
    - The call then gets at most `G_max` of junk `[game]` lines in its private notes: 6,000 characters per 10 minutes of
      call, the same bound a genuine call has. By TD5's formula, a one-hour call has at most `floor((S + 36_000) / 23_900) + 1`
      summary asks in total (each a no-tools ask of up to 5.5 minutes): the junk adds about 2 to 3 to an hour's speech.
    - One name is capped at 1,000 of the call's 3,000 events (10 names can still fill it); the join thins evenly per player, so the other testers' lines keep an equal share.
    - The lines are marked `[game]`, the prompt treats the transcript as data, and they can't pose as speech (TD5, V3b).
    - The rows stay in the hub's database until the join, or at most 7 days.
  - **No tokens are involved on the game side.** The recorder's call uses the member's own GitHub token, as `/calls`
    does, and is never logged.
  - **Stored data:** game state, a typed name, and times. The IP is used for rate limiting in memory and never stored.
    Rows are deleted when the notes are filed, or after 7 days. The final copy is only in the private notes repo, whose
    privacy is checked per call. Public repos get no quotes (F13).
  - **Consent:** the start notice says what is recorded, and the game shows while it is sending and has a Leave button.
- **Observability.** The hub logs each code opened and closed (call id and login, never the code after close), refused
  batches by reason (counts, not bodies) and each sweep. The recorder logs whether it got a code.

## 7. Red-team

Required. The work adds a public, unauthenticated network route that takes data from a public game, and it extends the
call recorder that handles a member's token and the bot token.

- **Cycle 1:** FAIL with one blocking finding and eight advisories.
  - **B1:** game lines had no size limit going into the transcript and the summary ask. Unbounded junk, or plain
    30-second snapshots, could add dozens of 5.5-minute asks to a call, and §6 understated the worst case. Revised: TD5
    now uses delta rendering, skips unchanged snapshots, sets a `MAX_GAME_TEXT` cap with a drop order, and adds a "left
    out" line. V3b asserts the extra-parts limit, and the §6 worst case is corrected.
  - **Advisories folded in:**
    - A1: where `takeFor` runs in `submit`, and retries (TD5, V4);
    - A2: the game's error, backlog and queue rules, and dropping out-of-window events (TD2, TD3);
    - A3: the clock bound wording;
    - A4: the 410 wording and that lookup prefers the open row;
    - A5: where the code is registered, and the 5 s delay;
    - A6: resends after 7 days, and the rollback drop;
    - A7: the V6 marker pause;
    - A8: testers sharing an IP.
- **Cycle 2:** a fresh reviewer found B1 and A1 to A8 RESOLVED. It raised one new BLOCKING finding:
  - **N1:** the fixed 12,000-character cap, dropping from the latest line backwards, kept game state for only about the
    first 10 minutes of an ordinary three-tester call.

  It also raised four advisories:
  - **N2:** a code stayed open when the recorder never posted;
  - **N3:** the "+1 part" bound was not guaranteed, and the cap's unit was unclear;
  - **N4:** deltas could be computed against dropped lines;
  - **N5:** a mistyped code showed "call ended".

  Each now has a revision:
  - N1: the TD5 budget scales with call length and is thinned evenly by tier and player, and V3b gains the normal-session
    and over-budget cases;
  - N2: the TD1 close route, the recorder calling it, and V1 and V5;
  - N3: the TD5 formula, and the budget counts whole printed lines;
  - N4: deltas are computed after selection;
  - N5: the TD3 join-time 404.
- **Cycle 3** (2026-12-14, reviewing Part II, §14): the fresh reviewer also checked N1 to N5 and found all five
  RESOLVED, with two wording advisories (the N1 size estimate and the N3 "extra asks" claim), both now fixed in TD5, V3b
  and §6.
- **Status:** the cycle-2 revisions are independently reviewed (cycle 3). Part I has no open review finding.

---

# Part II: recording the tester's screen outside Discord

Planned at `8e37da3` (`/atlas-plan 536`, 2026-12-14) after the OD1 answer. Part I changes only by the cycle-3 wording
fixes (§7), and it is built first: Part
II reuses its call code (TD1), its clock correction (TD1, TD2) and its join point (TD5). Nothing here restates Part I.

## 8. Decisions this part needs from the owner before `/atlas-implement`

| ID | Question | Recommended | Why it needs a person |
| --- | --- | --- | --- |
| SD1 | What is recorded? "The user's screen" can mean the whole screen, the browser window, or the game itself. | **The game only: the game's own canvas** (option S2 in §9). It records exactly what the tester sees of the game and nothing else, needs no install and no browser picker, and works inside itch.io's frame. The mouse pointer is drawn into the game while recording (TD12), since the OS pointer is not part of the canvas. | It decides what testers are asked to share, and S1 (whole screen or window) records other apps and notifications. |
| SD2 | Where is the video stored? | **On the hub's Fly volume, grown from 1 GB to 10 GB** (about $1.35 a month more at Fly's $0.15/GB-month, plus snapshot storage, which Fly now bills: confirm on the first invoice), served only to signed-in members (S-store A in §10). Nothing new to provision, and the same access as chat attachments (#249). | It costs money and changes infrastructure. |
| SD3 | How long is video kept? | **30 days after the call's notes are filed**, then deleted. The transcript and game lines stay in the notes issue as today. A segment is gone from Fly's daily volume snapshots within 5 more days. | It is a privacy and cost trade-off. |
| SD4 | How does a tester consent? | **A separate, unticked box** next to the call code: "Also record the game screen (only the game, no sound). Studio members can watch it for 30 days." Entering the code shares game state (OD2); ticking the box adds video. While recording, the game shows `● REC` with Stop. A tester can ask in the call to have their footage deleted, and any member deletes it with one click (TD11). The start notice says the same. | It changes the consent text and what a tester agrees to. |
| SD5 | How big may recordings be? | **15 frames a second, at most 500 kbit/s** (about 225 MB an hour per tester at most; a mostly still match3 board is much less), at most 4 testers recording per call, 2 GB per call, and 8 GB in all. When a limit is hit the game stops the video and keeps sending game state. | It sets cost and quality. |
| SD6 | File the match3 ticket for the game side (D7) once PR 2 deploys, like OD5? | **Yes, as `needs-triage`, with a spike first** (V-S0, the canvas capture check in each browser, which a person can run today in 2 minutes). | It files work in another repo. |

If the owner picks S1 (the whole screen or a window) in SD1, TD8 and TD12 change (the browser picker, no drawn pointer,
a different consent text), and the hub side (TD9 to TD11) stays the same. If the owner picks another store in SD2, only
TD10 changes.

## 9. The options for capturing the screen (SD1)

**Facts found while planning**

- **F14. The game can already call the browser.** `FeedbackOverlay.gd` uses `JavaScriptBridge.eval(js, true)` on web
  (line 296 on). The web build is Godot 4.6.2, `gl_compatibility` (WebGL 2), `thread_support=false`, exported with the
  default HTML shell into itch.io's frame (`export_presets.cfg`, `deploy-web.yml`).
- **F15. The hub's volume is 1 GB, 1% used** (`fly volumes list -a hive-hub`: `hub_data`, 1GB, encrypted; `df -h /data`:
  7.6M used, 2026-12-14). No object store is provisioned (`fly storage list` is empty), and the hub's secrets hold no
  storage keys.
- **F16. The hub already serves member-only files** (`attachments.ts`, `GET /api/chat/attachments/:id`): files are typed
  from their bytes, stored under random names on the volume, and served with `Content-Security-Policy: sandbox`. It
  answers whole files and does not support `Range`, which video seeking needs (TD11).
- **F17. itch.io's frame permissions were not confirmed.** The game page did not show its frame's `allow` list to an
  anonymous fetch on 2026-12-14. A screen picker (`getDisplayMedia`) in a cross-origin frame needs the frame's
  `allow="display-capture"`, and it must run from a click
  ([Mozilla bug 1724865](https://bugzilla.mozilla.org/show_bug.cgi?id=1724865),
  [W3C Screen Capture](https://www.w3.org/TR/screen-capture/)). Canvas capture (S2) needs no permission, so this matters
  only for S1.
- **F18. Video from `MediaRecorder` with a time slice is hard to seek.** The pieces join into one stream that has no
  index, so a browser can't jump to minute 40 without reading from the start. A recorder that is stopped and restarted
  each minute makes separately playable files. Chrome's WebM files still carry no duration and no seek index (Cues), so
  `#t=40` can open at 0:00 (cycle-3 review, B-S2). TD8 therefore writes the duration and cues before upload, and V-S0
  checks seeking in each browser.

**The options**

| | S1: screen picker in the web build (`getDisplayMedia`) | **S2: the game's canvas in the web build (`canvas.captureStream` and `MediaRecorder`)** | S3: game-side frames (Godot reads its viewport, saves JPEG) | S4: helper app on the tester's machine (ffmpeg or OBS) |
| --- | --- | --- | --- | --- |
| What is recorded | whatever the tester picks: a tab, a window or the whole screen, other apps included | the game, and only the game | still pictures of the game | the whole screen |
| Tester effort | the browser picker every session | tick one box | tick one box | install and grant the OS permission (macOS, Windows, Linux: three ways) |
| Works on itch.io | only if itch's frame allows `display-capture` (F17, unconfirmed) | yes, no permission needed (V-S0 confirms) | yes | not a web feature |
| Phones and tablets | no (`getDisplayMedia` is desktop only) | Android Chrome yes; iOS Safari to be checked (V-S0) | yes | no |
| Native builds | no | no | yes | yes |
| Motion | yes | yes | no: a shop-to-menu jump like F8 is lost between frames | yes |
| Pointer | yes | no, so the game draws it (TD12) | no | yes |
| Size, 1 hour | about 200 MB to 1 GB | about 225 MB at most (SD5) | about 70 MB (one 640-pixel JPEG every 2 s) | 1 GB or more |
| Cost to the game | browser encodes | browser encodes | a GPU read-back each frame stalls WebGL | none |
| Privacy | weakest: other windows, notifications, names | strongest | strong | weakest |

**Recommended: S2.** It is the one option with no install and no picker, that cannot record anything but the game,
that shows motion, and that works inside itch's frame. S1 is kept as a fallback only if the owner wants more than the
game (SD1). S3 is the fallback if V-S0 shows canvas capture fails in a browser the testers use. S4 suits a member
testing a native build and needs no hub change beyond TD9, so it is left to a follow-up (§12).

## 10. Where the video is stored (SD2, SD3)

| | **A: hub volume** | B: object store (Tigris on Fly), private bucket, signed upload links | C: release assets in the private notes repo |
| --- | --- | --- | --- |
| Access | signed-in members (hub login), as #249 | signed links the hub makes for members | anyone with access to the notes repo, the same as the transcript |
| New infrastructure | grow the volume (one command) | a bucket, two secrets, an S3 client | none, but the hub's `GITHUB_TOKEN` needs contents write on the notes repo |
| Bytes through the hub | yes (about 0.1 MB/s for 3 testers) | no | yes, and again at upload to GitHub |
| Deletion | the hub deletes; Fly snapshots keep it 5 more days | the hub deletes, or a bucket rule | someone deletes each release; nothing expires by itself |
| Cost for 8 GB | about $1.35/month (10 GB volume) | about $0.16/month | none charged |
| Playback | the hub serves it with `Range`, so it plays and seeks in the browser | the same, from a signed link | downloads, does not play in the page |

**Recommended: A.** It adds nothing to provision or to keep secret, it matches the hub's existing member-only files, and
it deletes on a timer. B is cheaper per GB but adds a provider and keys for a few GB. C keeps video forever by default,
which is the wrong default for recordings of people.

## 11. Technical decisions for Part II

- **TD8. The game records its canvas in one-minute segments (S2, the contract for D7).**
  - On "Join a call" with the box ticked, the game runs, through `JavaScriptBridge`:
    `stream = canvas.captureStream(15)` and `new MediaRecorder(stream, {mimeType, videoBitsPerSecond: 500000})`. The
    type is the first of `video/webm;codecs=vp9`, `video/webm;codecs=vp8` and `video/mp4` that `isTypeSupported`
    accepts. No audio track is ever added.
  - When the box is ticked it makes a **recording session id**: 128 random bits from `crypto.getRandomValues`, as 32 hex
    characters, new on every tick (and so after a reload). It is sent with every segment and never shown in full.
  - A JavaScript timer (not Godot's loop, which pauses in a hidden tab) stops the recorder every 60 s, on Stop or
    Leave, and on `visibilitychange`, and starts a new one at once. Each segment carries `{session, seq, at, dur}`: the
    session id, a counter from 0 within the session, `Date.now()` when that recorder started, and its length in ms.
  - Before upload, a WebM segment gets its duration and a seek index written into it on the client (the `ts-ebml`
    approach; `fix-webm-duration` writes duration only and is not enough). MP4 from Safari already has both. V-S0
    decides whether this step is needed per browser.
  - It uploads each segment at once as `POST /calls/screen/:code` (TD9). On 200 the segment is dropped. On a network
    error or 5xx it retries with backoff for up to 2 minutes and keeps at most 3 segments waiting, dropping the oldest.
    On 404 or 410 it stops recording, as for game state. On 413 it drops that segment. On 429 it waits for
    `Retry-After`. On 507 (a store or call limit) it stops the video, shows "screen recording stopped: the call's limit
    was reached", and goes on sending game state.
  - If `captureStream` or `MediaRecorder` is missing, the box is disabled with "screen recording isn't available in
    this browser".
  - A hidden tab rotates on `visibilitychange`, then keeps recording the canvas's last frame on the JS timer, so no
    segment is longer than about 60 s and hidden time shows as a still picture.
- **TD9. The hub's upload route: `POST /calls/screen/:code` (public, CORS, gated by the call code like TD2).**
  - Body: the segment's bytes. Query: `player`, `session`, `seq`, `at`, `dur`, `sentAt` (`player` as in TD2, a label
    only; `session` 32 hex characters; `seq` 0 to 999; `dur` 1 to 180,000 ms (Chrome stretches timers in a tab hidden for over 5 minutes); `at` and `sentAt` epoch ms on the game's
    clock, with TD2's 12 h and 10-minute rules).
  - **Before the body is read, always** (not "where possible"): a `Content-Length` header is required (411 without
    one) and must be at most 6 MB (413); the per-IP bucket (429); the code is open (404, 410); the session, call and
    store quotas, with this segment's size **reserved** in the same SQLite transaction (507); and at least 1 GB free on
    the volume by `statfs` (507). Only then is the body read, and a body that runs past its `Content-Length` is cut
    and refused. A failed write releases the reservation.
  - Body limit 6 MB (60 s at 500 kbit/s is about 3.75 MB). It is typed from its bytes: WebM (`1A 45 DF A3`) or MP4
    (`ftyp` at byte 4), else 400. It is saved under a random name, as `saveAttachment` does, never a name from the
    request.
  - Clock: the segment's call time is worked out as in TD2 and TD5: `hubTime = at + (hubReceive - sentAt)`, where
    `hubReceive` is taken when the request's headers arrive, **before** the body is read, so a slow upload adds no
    error (cycle-3 review, A-S1). Then
    `callAt = hubTime - (startedAt + skew_ms)`. The call's `startedAt` is not known until `POST /calls`, so the hub stores
    `hubTime` now and `takeFor` **writes `call_at` into each row** at the join (TD10), because `call_notes.call` is set
    to NULL and `call_live` is swept long before the 30 days are up.
  - Limits (SD5), all checked before the body is read (above):
    - TD2's per-IP limits, with a separate bucket of 1 segment every 20 s, burst 4;
    - at most 4 **active** recording sessions per call (a session with a segment in the last 3 minutes), and 12 in
      all, so reloads don't lock real testers out. A segment is keyed by `(call, session, seq)`: a retry of the same key
      overwrites it (and the old size is released), so a retry never counts twice, and nobody without the session id
      can overwrite another tester's footage. Two testers with the same name are two sessions and are both kept;
    - 2 GB per call and 8 GB for the whole store, else 507;
    - 1,000 segments per session.
  - The name is a label: lists and links show it with the session's first 4 hex characters (`Tester·a3f9`), so two
    testers, or a junk uploader, with the same name are told apart.
  - It answers 200 `{ok}`, 400, 404, 410, 411, 413, 429 or 507, as TD2 does. The CORS headers of this route **and of
    TD2's game route** add `Access-Control-Expose-Headers: Retry-After`, without which a browser game can't read it;
    a client that still gets no value waits 10 s.
  - Each segment is a row in `call_screen` (id, call id, session, player, seq, hub time, call_at, dur, bytes, type, state `pending|stored`, created) and
    a file
    `/data/screen/<id>.<webm|mp4>`.
- **TD10. The join, at `POST /calls` (TD5's `takeFor`).**
  - `takeFor` also lists the call's segments and works out each one's `callAt`. A segment that ends before 0 or starts
    after `endedAt + 5 s` is deleted (row and file); one that overlaps the call is kept whole.
  - To stop footage being recorded while whisper transcribes, the recorder closes the code **at stop**, before
    transcription (extending N2: `closeLive()` on every stop; this **supersedes** Part I's "not after an accepted
    post" in TD1 and V5, and PR 2 updates V5's test). TD5 already joins from a closed row.
  - **Grace after close.** For 3 minutes after a code closes (and until `takeFor` runs, if later), the screen route
    and the game route still accept a segment or batch whose `hubTime(at)` is before the close; anything started
    after the close gets 410. On its first 410 the game rotates once, uploads that final segment, then stops. So the
    last minute of footage is not lost when the member stops first.
  - The transcript gains a `[mm:ss] [screen] <player·abcd>: recording` line where a session's recording starts, and
    `… stopped` where it ends or a gap of more than 90 s begins. These are tier-1 game lines in TD5's budget.
  - The notes issue's body, outside the transcript's code block, gains a **Screen recordings** section: for each player,
    the span (`[00:42]` to `[58:10]`) and a link `<hub>/api/calls/<callId>/screen?session=<32 hex>&t=00:42`, with the
    note "Change `t` to any transcript time. Hub members only; kept until <date> (SD3)." Only hex and digits go into the
    link, so no name needs encoding. (The session id in a private issue is not a secret that matters: it lets nobody
    upload once the code is closed.)
  - `call_screen` rows are kept (unlike game events) and get `expires = filed + 30 days`.
- **TD11. Watching: two member-only routes.**
  - `GET /api/calls/:callId/screen?session=&t=` takes `t` as `h:mm:ss`, `mm:ss` (minutes may pass 59) or seconds, as
    the transcript prints `[h:mm:ss]` from an hour on (`stamp`), and finds the session's segment with `callAt <= t < callAt + dur` and
    answers 302 to `/api/calls/screen/<segmentId>#t=<seconds into the segment>`. When `t` is in a gap it goes to the
    next segment's start (`#t=0`). A browser opens the video at that moment.
  - `GET /api/calls/:callId/screen/manage` is a small server-rendered member page: each session's name, span and size,
    a Watch link, and a Delete button per session and for the whole call. The button posts to
    `POST /api/calls/:callId/screen/delete` with `{session}` (or none for the whole call), which deletes footage at once
    for a tester who withdraws or to free the store, and is logged with the member's login. The cookie is
    `SameSite=Lax`, so a cross-site POST carries no session. The notes section links the manage page.
  - `GET /api/calls/screen/:id` serves the file with `Range` support (206), `Content-Type` from the stored type,
    `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff` and `Cache-Control: private`.
  - All three sit under `/api/*`, so the hub's existing session check (`app.use("/api/*", …)`, app.ts) covers them:
    a signed-out request and a non-member both get 401, as for attachments. A signed-out browser following a notes
    link sees that 401; a redirect to login is a possible polish. An unknown id and an expired one both answer 404.
  - **Who can watch.** Hub members (the collaborators the hub signs in), which is not exactly the set of people with
    access to the private notes repo. In this studio both are the studio members; the call-recorder doc states the
    difference.
- **TD12. The pointer.** While recording, match3 draws a small ring at the pointer or touch point, on the top layer, so
  the video shows where the tester clicked and dragged. It is drawn only while recording.
- **TD13. Retention and the store (SD3, SD5).**
  - `CallNotes.tick` (TD6's sweep) also deletes segments past `expires`, and segments of a call that never filed, 7 days
    after its code opened (as TD6).
  - The store's size is the sum of `bytes` in `call_screen`, reserved before each upload (TD9). The 1 GB `statfs` floor
    protects `hub.db`, its WAL and chat attachments on the same volume even if the sum is wrong.
  - A row is `pending` from its reservation until its file is written. The sweep, at startup and on each tick, deletes
    `pending` rows older than 1 hour (a crash mid-upload) and files in `/data/screen` with no `stored` row older than
    1 hour, so neither holds quota nor sends a viewer to a 404.
  - When the store is full, new video is refused (507), not old video evicted: a member frees space with TD11's delete.
  - A rollback of PR 2 runs `DROP TABLE call_screen;` and `rm -rf /data/screen` on the hub (`fly ssh console`).
- **TD14. The start notice** (TD4's sentence, text only, so F12's write counts stay):
  "Testing a game? Enter call code `ABC123` in the game's Feedback panel to add its game state, and tick the box to add
  a recording of the game screen (never your voice or other windows) to these notes. Members can watch it for 30 days."
- **TD15. The module.** The hub side goes in a new `hub/src/server/call-screen.ts` (`CallScreen`): the table, the files,
  the upload route's checks, the watch lookup, `Range` serving and the sweep. `call-game.ts` (Part I) calls it from
  `takeFor`.

## 12. Deliverables and order (Part II)

Order: **V-S0 (a person, today) → PR 1 (Part I) → D5 → D6 (PR 2) → volume grown (human) → deploy → D7 (match3 ticket) →
V-S6.** PR 2 needs PR 1's `call_live` codes and `takeFor`.

### PR 2: claude-hive

- **D5, hub** (TD9 to TD11, TD13, TD15). It touches:
  - `hub/src/server/call-screen.ts` (new);
  - `hub/src/server/call-game.ts` (`takeFor` lists segments, adds the `[screen]` lines);
  - `hub/src/server/calls.ts` (`callBody` gains the Screen recordings section);
  - `hub/src/server/app.ts` (`OPTIONS` and `POST /calls/screen/:code` with CORS, the pre-body checks and a 6 MB
    `bodyLimit`; the three member-only `/api/calls/…` routes);
  - `hub/src/server/index.ts` (wiring, the `/data/screen` directory);
  - `hub/test/call-screen.test.ts` (new), `hub/test/calls.test.ts`;
  - `hub/test/fixtures/screen-clock.html` (new): the V-S6 test page, which is also the reference for D7's capture.

  Steps: 1. the table, files, type check and reservation; 2. the upload route, pre-body checks and limits; 3. the join
  and the notes section; 4. the watch, serve and delete routes with `Range`; 5. the sweep and orphan sweep.
- **D6, recorder and docs.**
  - `recorder/src/notices.mjs` (TD14 text), `recorder/src/main.mjs` (`closeLive()` at stop, before transcription,
    TD10), `recorder/test/io.test.mjs` and `recorder/test/session.test.mjs`;
  - `docs/hub/call-recorder.md` gains "Screen recording (#536)" (SD1 to SD6, the routes, storage, retention, consent);
  - `hub/README.md` documents the three routes;
  - `hub/fly.toml`'s header comment records the 10 GB volume.
  - `template/docs/agents/hive.md` is not touched (no hive rule or script change).

### Human step before PR 2 deploys

- **H1. Grow the volume** (SD2): `fly volumes extend vol_40oyqnwoqnm7wmn4 -a hive-hub -s 10`. Check: `fly ssh console -a
  hive-hub -C "df -h /data"` shows about 9.8G. A volume can grow but not shrink, and the extend may restart the hub's
  machine: do it at a quiet time and expect a minute of hub outage.

### After PR 2 deploys

- **D7, the match3 ticket (SD6).** In `tkneeland/match3` as `needs-triage`, titled "Record the game screen for a
  recorded dev call", `Depends on:` the D4 ticket and PR 2. The body has TD8 (capture, segments, retries, answers),
  TD12 (pointer), the SD4 box and `● REC` with Stop, and the TD9 wire format. Its own plan and tests belong to match3.

### Explicit exclusions (Part II)

- S1, S3 and S4 (§9), unless the owner picks them in SD1. S4 (a member records a native build with OBS and uploads it)
  is a possible follow-up that reuses TD9.
- Audio of any kind in the video. The voice is the recorder's job and stays on the member's machine.
- Showing video to the summary ask, or reading game state out of frames. The model gets the `[screen]` lines only.
- Posting video, frames or links to Discord or to any public repo.
- A video player page in the hub. The browser's own player, opened at `#t=`, is enough for a first build.

## 13. Coverage and verification (Part II)

| OD1 answer and #536 asks | Answered in | Built by | Proof |
| --- | --- | --- | --- |
| A way to record the tester's screen outside Discord | §9, SD1, TD8, TD12 | D7 | V-S0, V-S6 |
| Stored privately, like the transcript | §10, SD2, SD3, TD11, TD13 | D5, H1 | V-S3, V-S4, V-S5 |
| Joined to the transcript's `[mm:ss]` | TD9, TD10, TD11 | D5 | V-S2, V-S6 |
| Consent | SD4, TD14 | D6, D7 | V-S5, V-S6 |
| Size limits | SD5, TD9, TD13 | D5, D7 | V-S1, V-S4 |

Evidence: `test-results/call-screen/<check>.txt`, sanitized as in §5 (no tokens, no real call codes, no transcript text,
no video committed).

| ID | Criterion | Command or action | Real dependency | Expected | Evidence | Earliest checkpoint | Invalidated by |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V-S0 | Canvas capture works on the live match3 build (human-gated, below) in Chrome, Firefox and Safari on desktop, and on Android Chrome and iOS Safari: three rotated segments each play, are not black, and **seek** to `#t=30` | the console snippet below, on the itch.io game page | the live itch.io build, each browser | per browser: type, canvas size, bytes per segment (under 6 MB), game frame rate while recording, not black, seeks yes/no; a failing browser is recorded, not hidden | `test-results/call-screen/spike.md` (no video) | **now**, before PR 2 is built | a Godot or export-setting change in match3 |
| V-S1 | Upload route: CORS; type checked from bytes (a PNG renamed `.webm` is refused); no `Content-Length` 411, over 6 MB 413, and a body running past its `Content-Length` refused, all with the body unread for the first two (a spy on the body reader); 404, 410 and 429 also answered before the body is read; the clock rules of TD2, with `hubReceive` from header time (a 30 s slow body moves `callAt` by 0); the 4-session, 2 GB, 8 GB and `statfs` floor limits answer 507; two concurrent uploads cannot both pass the last reservation; a retry of the same `(session, seq)` overwrites and releases the old size; a segment started before close is accepted within the 3-minute grace and one started after is 410; `Retry-After` is exposed by CORS (and on TD2's route); a 5th active session is 507 but a reload after an idle one is not; two sessions with the same name and `seq` are both kept; no request value reaches a path | `npm --prefix hub test -- call-screen` | none (in-memory SQLite, temp dir, fake clock) | tests pass | `test-results/call-screen/hub-test.txt` | D5 step 2 | `call-screen.ts`, `app.ts` |
| V-S2 | Join: with recorder skew +90 s and game skew −3 h, a segment started at the same real instant as a speech line gets the same `[mm:ss]`; `[screen] … recording` and `… stopped` lines at a start and a 90 s gap; segments wholly after `endedAt + 5 s` are deleted; the notes section lists each session's span and a hex-only link; a call with no segments prints exactly as Part I | same | none | tests pass | same | D5 step 3 | `call-game.ts takeFor`, `calls.ts callBody`, `call-screen.ts` |
| V-S3 | Watch, serve and delete routes: 401 without a login and 401 for a non-member (as attachments); `t` inside a segment maps to it and its offset, `t` in a gap to the next segment at `#t=0` (302); `Range: bytes=1000-` gives 206 with the right bytes and `Content-Range`; the sandbox and nosniff headers; `t` as `h:mm:ss`, `mm:ss` over 59 and seconds; a lookup after `call_notes.call` is NULL and `call_live` is swept still works (stored `call_at`); the manage page lists sessions; an expired id is 404; delete removes rows and files for one session or the whole call and frees the store | same | none | tests pass | same | D5 step 4 | `call-screen.ts`, `app.ts` |
| V-S4 | Retention: segments are deleted 30 days after filing, and 7 days after the code opened for a call that never filed; files and rows go together; a `pending` row and an orphan file older than 1 h are swept at startup; the store's size drops | same | none | tests pass | same | D5 step 5 | the sweep |
| V-S5 | The start notice carries TD14's text only when there is a code; `closeLive()` is called at stop before transcription; the Discord write counts are unchanged | `cd recorder && node --test`; `bash template/tools/agents/tests/discord-post-guard.sh` | none | pass; `send x3, react x1, setNickname x2` | `test-results/call-screen/recorder-test.txt` | D6 | `notices.mjs` |
| V-S6 | **Live** (human-gated, below): a real call where footage recorded live, showing a drawn clock, opens from the notes link at a spoken marker's time with the clock within 2 s of the marker, in Chrome, Safari and Firefox, including a run where the member stops first | below | real Discord, the deployed hub, real GitHub, a browser | as below | `test-results/call-screen/live.md` (stamps and offsets only) | after PR 2 deploys and H1 | TD9 to TD11 code |
| V-S7 | Deployed smoke: `OPTIONS /calls/screen/ZZZZZZ` 204 with CORS; `POST` with a never-issued code 404; `GET /api/calls/screen/<32 hex>` and `GET /api/calls/<id>/screen` without a login 401; `df -h /data` about 9.8G | `curl` as in V8, and `fly ssh console` | the deployed hub | 204, 404, 401, the size | `test-results/call-screen/deployed-smoke.txt` | after PR 2 deploys | a redeploy touching `app.ts` or `call-screen.ts` |
| DoD | typecheck, hub test, hub build, recorder `node --test` and the post guard pass on PR 2's head | the §5 DoD commands | none | exit 0 | the PR and `test-results/call-screen/*.txt` | PR 2 | any later commit |

**V-S0, the canvas spike (human-gated, can run today).**
- **Prerequisite:** the match3 build on itch.io loads in the browser under test.
- **Human action:** start the game and play until the board shows. Open the browser's console, choose the game's frame
  (`html5.itch.zone` or similar) in the console's context list, and paste the snippet below. It records three 20-second
  segments with TD8's stop-and-restart rotation, then shows each one in a `<video>` on the page, seeks it to 10 s and
  logs the result. Play during the minute.
  ```js
  (async () => {
    const c = document.querySelector('canvas'); const s = c.captureStream(15);
    const t = ['video/webm;codecs=vp9','video/webm;codecs=vp8','video/mp4'].find(m => MediaRecorder.isTypeSupported(m));
    console.log('type', t, 'canvas', c.width + 'x' + c.height);
    const seg = () => new Promise(done => { const r = new MediaRecorder(s, {mimeType: t, videoBitsPerSecond: 500000}), parts = [];
      r.ondataavailable = e => parts.push(e.data); r.onstop = () => done(new Blob(parts, {type: t})); r.start(); setTimeout(() => r.stop(), 20000); });
    for (let i = 0; i < 3; i++) { const b = await seg(); const v = document.createElement('video');
      v.src = URL.createObjectURL(b); v.controls = true; v.muted = true; v.style = 'position:fixed;z-index:9;width:320px;left:' + (i * 330) + 'px;top:0';
      document.body.append(v); v.onloadedmetadata = () => { v.currentTime = 10; };
      v.onseeked = () => console.log('segment', i, 'bytes', b.size, 'duration', v.duration, 'seeked to', v.currentTime); }
  })();
  ```
- **Expected:** a type and canvas size are logged; each of the three videos shows the game (not black), and logs a
  `duration` that is a number near 20 and `seeked to` near 10. A `duration` of `Infinity`, or `seeked to` 0, means
  that browser needs TD8's duration-and-index step.
- **Post-check:** in `spike.md` record per browser: version, type, canvas size, bytes per 20 s (times 3 for a minute,
  under 6 MB), whether the game's frame rate visibly dropped, not black yes/no, seeks yes/no. Nothing is downloaded,
  so nothing needs deleting; close the tab. A browser where capture fails moves to S3 or "not supported" before D7 is
  filed.

**V-S6, live (human-gated).**
- **Prerequisites:** PR 1 and PR 2 deployed, H1 done, V8 and V-S7 pass, a member with a working recorder on a call with
  one other person who agreed to a test recording. The match3 side may not exist yet, so D5 includes a test page,
  `hub/test/fixtures/screen-clock.html`: it draws the current time (`HH:MM:SS.s`) large on a canvas, and records and
  uploads it with exactly TD8's rules (session id, 60 s rotation, duration and index, `at`, `dur`, `sentAt`) to a hub
  address and call code typed into it. It is opened from disk in the browser.
- **Human actions:**
  1. The member runs `npm run record`; the start notice shows a code and TD14's text.
  2. The second person opens `screen-clock.html` in Chrome, enters the hub address, the code and the name `Tester`,
     and starts it. About a minute later, silent for 2 s first, they read the time on the page aloud ("marker,
     twelve oh four and ten seconds").
  3. After two minutes they press Stop on the page, then the member stops the recorder and opens the notes link.
  4. The member opens the Screen recordings link with `t` set to the `[mm:ss]` of the marker line, in Chrome, Safari
     and Firefox.
  5. A second run: the member stops the recorder first, while the page is still recording; the final segment must still
     appear (grace, TD10).
  6. The member opens the same link in a private window, and deletes the footage from the manage page.
- **Expected:** the transcript has a `[screen] Tester·xxxx: recording` line; in all three browsers the video opens at the
  marker's time; the second run's last segment is present and the clock on screen is within 2 s of the time read aloud; the private window gets 401.
- **Post-check and cleanup:** record the stamps, the clock shown and the difference in `live.md` (no transcript text).
  After the delete in step 6, check that the link answers 404. Decline any
  summary-ask suggestions from the test call.

**Candidate evidence from planning** (a baseline, not criterion evidence): F15's volume figures (`fly`, 2026-12-14);
F17's itch.io fetch (no frame `allow` list visible anonymously). Invalidated by a volume change or an itch.io change.

## 14. Rollout, rollback, security and red-team (Part II)

- **Rollout.** V-S0 now. Build and deploy PR 1, then PR 2 after H1. Run V-S7, then V-S6. File D7. An old game (no box)
  and an old recorder work exactly as with PR 1 alone.
- **Rollback.** Revert PR 2: the upload and watch routes go away, and a game sees 404 and stops recording. Then run
  TD13's drop and `rm`, so no video stays past its promise. The volume stays at 10 GB (it can't shrink); that costs
  about $1.35 a month until the app is moved to a new volume.
- **Security and privacy** (red-team required: a public upload route and video of people).
  - **Who can upload.** Only someone holding a live call code, as for game state, with TD9's limits. The worst case is
    someone who saw the code filling the call's 2 GB, or the store's 8 GB, with junk video, or taking the call's 4
    recording sessions first. Junk is seen only by members, is listed under its own session (it can't overwrite a
    tester's footage, which needs that tester's session id), and a member deletes it in one click (TD11), or the sweep
    does. A full store stops video for other calls (507) until then; game state and transcripts are not affected, and
    the 1 GB free-space floor keeps the hub's database writable.
  - **Memory and CPU.** Every refusal that can be made before the body is read is made then (TD9), so made-up codes
    and over-quota uploads never cost a 6 MB buffer on the 512 MB machine.
  - **What files can be.** Only WebM or MP4 by their bytes, under a random name, served with `sandbox` and `nosniff`,
    so an uploaded file can't run as a page on the hub's origin.
  - **Who can watch.** Members signed in to the hub (401 otherwise). A link in the notes issue holds nothing that lets
    a non-member watch or upload.
  - **What is recorded.** The game's canvas only (SD1): no other windows, no voice, no camera. The tester ticks the box
    and sees `● REC` with Stop the whole time (SD4).
  - **Kept for.** 30 days after filing (SD3), plus at most 5 days in Fly's snapshots, then gone. The game's box, the
    start notice and the notes section all say so. A tester who withdraws asks in the call, and a member deletes the
    footage (TD11).
- **Observability.** The hub logs each segment stored (call id, session prefix, size; never the code), each refusal by
  reason, the store's size and free space at each sweep, and each deletion (count, and the member for a manual delete).
- **Red-team.** Required by policy.
  - **Cycle 3** (2026-12-14, a fresh reviewer, Part II plus Part I's N1 to N5): FAIL with two blocking findings and nine
    advisories.
    - **B-S1:** segments were keyed by the typed name and a counter, so two testers with no name, a reload, or anyone
      with the code could overwrite a tester's footage. Revised: a random session id per recording (TD8), the key
      `(call, session, seq)`, the 4-recording cap by session, names shown with the session prefix (TD9), and V-S1's
      same-name and no-overwrite cases.
    - **B-S2:** opening video at a transcript time was never checked in a real browser, and Chrome's WebM is not
      seekable. Revised: TD8 writes duration and a seek index, segments carry `dur` and TD11 maps `t` inside a
      segment or to the next, V-S0 checks rotation and seeking per browser, and V-S6 records a drawn clock live and
      checks it against a spoken marker in Chrome and Safari.
    - **Advisories folded in:** A-S1 `hubReceive` at header time (TD9, V-S1); A-S2 all refusals before the body is
      read, `Content-Length` required (TD9); A-S3 reservation in one transaction, a 1 GB `statfs` floor and an
      orphan sweep (TD9, TD13); A-S4 a member delete route (TD11); A-S5 the recorder closes the code at stop and
      late segments are dropped (TD10, D6); A-S6 consent text says who watches and for how long, withdrawal by
      delete, and the members-versus-repo audience (SD4, TD11); A-S7 a JS rotation timer and `visibilitychange`,
      and V-S0 records size and frame rate (TD8); A-S8 the routes under `/api/*`, 401 for a non-member (TD11,
      V-S3); A-S9 the extend's restart (H1), snapshot billing (SD2), hex-only links (TD10), Safari in V-S6.
  - **Cycle 4** (a second fresh reviewer, Part II's second cycle): B-S1, B-S2 and A-S1 to A-S9 RESOLVED or partly
    resolved, and the Part I wording fixes hold. FAIL on one new blocking finding, plus ten advisories.
    - **B-1:** V3b's 8-tester case asserted "tier 1 kept whole", which the plan's own figures make impossible.
      Revised: V3b asserts even thinning of tier 1 at 8 testers and coverage only at 3.
    - **Advisories folded in:** ADV-1 a 3-minute grace after close and a final flush on 410 (TD10), with a V-S6 run
      where the member stops first; ADV-2 a member manage page with Delete buttons (TD11); ADV-3 `call_at` stored at
      the join (TD9); ADV-4 `t` in `h:mm:ss` (TD11); ADV-5 `Access-Control-Expose-Headers: Retry-After` on both
      public routes (TD9, also fixing Part I's TD2); ADV-6 the cap counts active sessions (TD9); ADV-7 `pending` rows
      swept (TD13); ADV-8 the "where possible" wording; ADV-9 `dur` up to 180 s; ADV-10 Part I's close rule marked
      superseded, and Firefox added to V-S6.
  - **Status:** Part II's two-cycle limit is reached and the cycle-4 revisions are **not** independently reviewed.
    Before approval the owner either asks for one more review cycle or accepts them with the SD decisions (the
    decision block on #536 asks).
