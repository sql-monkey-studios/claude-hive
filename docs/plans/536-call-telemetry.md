# Game state beside the call transcript: technical plan (issue #536)

Status: **draft, awaiting the owner's decisions (OD1 to OD5) and a call on the unreviewed cycle-2 revisions (§7)** (`/atlas-plan 536`, 2026-12-14, planned at `dc35cc5`).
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

If the owner rejects OD1, this plan is void: screen capture needs its own plan, and it starts with how a member's machine
would read state out of video. If the owner rejects OD2 to OD5, only the matching technical decisions change.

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
      `[mm:ss] [game] <player>: ` prefix (N3). A normal session fits: 3 testers, a round every 3 minutes and about
      450 characters per player-round come to about 27,000 an hour.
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
      `G_max` is the game text. For a one-hour call, G adds at most `ceil(36_000 / 23_900) = 2` asks.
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

- Any screen, video or screenshot capture (OD1). If wanted, game-side screenshots at `round_end` are a possible follow-up.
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
| V3b | The game-text budget (B1, N1 to N4): <ul><li>**flood**: 10 players at the 3,000-event cap, each line differing, in a 20-minute call: the game text is at most 12,000 characters, the "left out" line is present, and the merged part count satisfies the TD5 formula;</li><li>**normal session**: 60 minutes, 3 testers, a round every 3 minutes with scene, buy and snapshot events. Nothing is left out, and every 10-minute window of the call has game lines for each tester;</li><li>**over budget, thinned evenly**: the same session at 8 testers. Tier 1 is kept whole, tier 2 is thinned, and each tester's kept lines in the last 10 minutes number at least half of those in the first 10;</li><li>**deltas against kept lines**: after thinning, each delta line's keys differ from that player's previous kept line;</li><li>a `snapshot` with no change is skipped.</li></ul> | same | none | tests pass | same | D1 step 3 | `call-game.ts` selection and rendering, `G_max` |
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
      call, the same bound a genuine call has. By TD5's formula, a one-hour call gets at most 2 extra summary asks (each
      a no-tools ask of up to 5.5 minutes), and a 4-hour call at most 7.
    - Their events crowd out the real testers' lines only to the extent of an equal per-player share.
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
- **Status:** the two-cycle limit is reached. The cycle-2 revisions have **not** been reviewed independently. Before
  approval, the owner either asks for a third review cycle or accepts these revisions by an explicit decision.
