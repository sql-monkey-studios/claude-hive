# Call bot answers out loud after a wake phrase: technical plan (issue #635)

Status: **approved.** tkneeland answered the open decision on the site on 2026-12-23 ("Build it as described"), so OD1 to OD5 stand as recommended, except that section 8 replaces OD4.
Red team: failed three times on earlier drafts; the fourth run passed with warnings, which are folded in below. Planned at `2a3913a`, on `feat/issue-635-call-bot-answers`.

The contract is issue #635 and the call notes it links (private: never quote or paraphrase them here, in tests or in evidence).
In short: the bot speaks only when someone uses a wake phrase, never unprompted. The recorder's design and consent rules are in `docs/hub/call-recorder.md`. This plan does not restate them.

## 0. Decisions (settled 2026-12-23: all as recommended)

| ID | Question | Recommended | Why it needs a person |
| --- | --- | --- | --- |
| OD1 | What is the wake phrase? | **"Listen up, Claude"**. A single common name would cause false wakes. Whisper sometimes writes "Listen up cloud", so close mishearings count too. It must start a sentence, so talking *about* the phrase does not wake the bot. "Claude" alone and "hey Claude" do nothing. | It is what the team will say. |
| OD2 | Whose voice? | **The recording computer's built-in voice** (macOS `say`, Windows speech, `espeak-ng` on Linux). Free, no account, and no audio leaves the computer. It sounds plain, and differs per computer. A paid voice service can replace it later behind the same function. | Cost against how it sounds. |
| OD3 | Should a spoken request such as "Listen up, Claude, open a ticket for the login bug" file a ticket during the call? | **Not in this ticket; file a follow-up.** Here the bot says the request will be in the call notes, which is true: the notes are read for tickets when the recording ends. Filing mid-call needs the notes issue to exist before the call ends, and a guard against filing the same thing twice at the end. | It limits the first version: a spoken request for a ticket gets no ticket until the call ends. Check this against the ticket's contract. |
| OD4 | What may the bot know and say? | **The last 5 minutes of what people said (not the bot's own earlier answers), and the open tickets (number, title, priority) of the hive's public repos.** No tools, no private repo, no writes. Anyone in the voice channel hears the answer, member or not. The text goes through the hub to the triagemaster's machine, or the next machine `voice.summarize` falls back to (only old-style runners that sent `hello`). **Claude Code there keeps its usual local session file, with the question and those lines in it**, as it does for call-notes asks today. | It is a privacy line. Keeping no copy needs a `core/` change and release, which this plan leaves out. |
| OD5 | Is it on by default, with the start notice changed to say so? | **Yes.** `"answers": false` in a member's recorder config turns it off. The start notice gains one sentence (section 3). This widens the "bot never posts" exception of #273 to speaking when spoken to. It would be on for Windows and Linux before real speech was tried there (V10). | It changes the consent text and an owner rule. |

A different OD1, OD2 or OD5 changes a constant, one module or a default. A different OD3 or OD4 changes the design, and
this plan must be revised first.

## 1. What happens

1. Someone says "Listen up, Claude, how many open tickets are high priority?" and stops talking.
2. The recorder transcribes the utterance as it does now. The wake phrase is found in the **text**; there is no separate listener.
3. The question is what follows the phrase in that utterance. If nothing follows, the same person's next utterance is the question, when it starts within 10 seconds.
4. The bot plays a short cue ("One sec."), made once at start, because the answer takes about 10 seconds.
5. The recorder sends the question and the recent lines to the hub (`POST /calls/ask`). The hub adds the ticket list and asks
   the triagemaster's machine (or its usual fallback) through the existing no-tools `voice.summarize`.
6. The recorder turns the answer into speech on this computer and plays it in the call. The answer is added to the transcript as `Claude bot`.
7. On any failure it says one fixed sentence, "Sorry, I could not get an answer.", and recording is unaffected.

**Why this route.** Text matching reuses Whisper, which already reads every utterance, and needs no second model or
listening service. The hub route reuses the member sign-in and the triagemaster's Claude, so the recorder needs no Claude
login or key. The hub's chat ask was rejected for the reason `call-recorder.md` already gives: it can write to GitHub, so
spoken words could steer it.

## 2. Facts and candidate evidence

Measured on 2026-12-23 on an Apple M1 (macOS 26, Node 26.13; the recorder supports Node 22.12+), in scratch folders. The
speech was synthetic, from `say`: real voices, accents and crosstalk are **not** covered and are what V9 checks.

| What | Result | Invalidated by |
| --- | --- | --- |
| `whisper-cli`, `ggml-base.en`, 6 phrases | 0.45 to 0.96 s each. "Listen up Claude" was read correctly in 3 of 4; the fourth was "Listen up cloud". Two sentences with "Claude" but no phrase were read as said | another model, or real voices |
| `claude -p` with a summary ask's arguments, one run each | haiku/medium 6.9 s, sonnet/low 6.1 s, mostly start-up | CLI or model change |
| `say` to a 48 kHz WAV, 5.6 s of speech | 3.0 to 3.4 s, no faster on repeat | another computer |
| `@discordjs/voice` 0.19.2 raw PCM to Opus with `opusscript` 0.0.8 | 281 packets in 0.18 s. Decoded with `opus-decoder` and read by Whisper, the sentence came back whole | either package's version |

Expected wait after the question ends: 0.8 s of silence, 0.5 s Whisper, about 7 s Claude, 3 s speech: **about 11 to 12 s**, plus
the network. The cue comes after about 1.5 s when Whisper has no backlog.

- `Recording` reads utterances one at a time (`session.mjs`), so a busy call can delay the wake.
- `join` uses `selfMute: true` (`discord.mjs`). A muted bot cannot be heard, so it must join unmuted when answers are on.
- `opusscript` was removed as the **decoder** (#483) because its decoders shared one memory and it wrote outside the buffer it had
  reserved. The red team saw the encoder write outside its buffer too, yet 300 encoders in a row and 20 at once ran without an error.
  So: encode one stream at a time, never decode with it, and treat a throwing encoder as a failed answer. Receiving stays on `opus-decoder`. `prism-media` accepts `opusscript` `^0.0.8`, so pin 0.0.8, not 0.1.x.
- The bot's own voice is never recorded (`onSpeak` skips its id), but a member on loudspeakers can echo it.
- A machine runs 2 asks at once. A prompt is a command-line argument, limited to about 32 000 characters on Windows.
- `voice.summarize` uses the hive's `summary` model setting, so `core/` needs no change or release.

## 3. Rules the build must keep

- **Only when spoken to.** Sound is played only as the cue, answer or apology for one matched wake. One wake at a time; a wake during another is ignored.
- **Never self-woken.** Wakes that start while the bot is speaking, or within 2 seconds after, are ignored, and the phrase is removed from answers.
- **Its echo is not a member's words.** An utterance of 4 words or more that overlaps playback (or the 2 seconds after) and shares at
  least 80% of its words with what was played is dropped from the transcript, with a log line. Any other utterance in that same window is
  kept in the transcript, but is never sent to the hub and never used as a question, and it is tied to the people that answer was built from.
- **Never late.** A wake whose utterance ended more than 20 seconds ago when Whisper reads it is dropped, with a log line.
- **Real clock times.** When an utterance ended is the wall-clock time its last packet arrived, passed from `discord.mjs`; the computed
  `start + length of samples` leaves out pauses. Both the echo window and the 20-second rule use it.
- **Window lines are marked.** A line kept from the playback window is written as `(while the bot spoke) <words>`, and `proposalPrompt`
  proposes nothing from such lines or from `Claude bot` lines alone.
- **A failed send is only a failed answer.** `play.mjs` listens for the `error` events of the audio player and resource; a failure turns
  answers off for the rest of the call and never reaches `uncaughtException`, which would end the recording.
- **Opt-out holds.** Someone who reacted 🚫 is not decoded, so cannot wake it and is not in the lines sent. Each answer
  remembers the asker and **everyone whose lines were sent**. `Claude bot` lines and utterances from the playback window are never sent, so no answer is built on another. When any of them opts out, a pending answer is cancelled, one being spoken
  stops, and earlier ones are dropped from the transcript. Tied people are checked both when someone opts out and when a line is
  added, because the line may still be waiting for Whisper. This is intended even though it removes the real words of someone who talked
  over an answer. Lines already sent cannot be recalled (OD4 says where a copy stays).
- **The hub stores nothing.** It logs the member, duration and outcome, never the question, lines or answer.
- **Data, not orders.** The prompt says that the question, lines and ticket titles are data. The model has no tools and the hub acts on nothing it says.
- **No false promises.** The prompt forbids claiming that anything was filed, changed or started.
- **Public only.** Tickets come only from repos GitHub reports as public. Unknown counts as private, and a check that fails leaves that repo out while the question goes on.
- **What the notes show.** The full answer is added when its playback starts, even if it is then cut off by a stop or an error. An opt-out still drops it.
- **The label is the bot's.** A person whose display name is `Claude bot` after the hub's `cleanName` cleanup, ignoring case (so `claude bot!` too), is recorded as `Claude bot (person)`, which the hub shows as `Claude bot person`.
- **Recording comes first.** No failure in answering may throw into the recording, delay the stop or lose notes.

Added start-notice sentence, only when answers are on: *"Say "Listen up, Claude" and a question, and the bot answers out loud:
the question and the last 5 minutes of the call's text are then sent to the hive at once."* The hub keeps no copy, but the notice must not promise that nobody does (OD4).

## 4. Interfaces

`POST /calls/ask`, behind the same `recorder` sign-in check as `/calls`, body at most 32 KB:

- Request: `{id, speaker, question, lines: [{speaker, text}]}`. `id` is a `CALL_ID`; `question` 1 to 500 characters; at most 60 `lines`.
- 200 `{say}`: plain text, at most 350 characters, cut at a sentence end, passed through `scrub()`, without links, markdown or `[[...]]` (`say` treats those as commands).
- 400 bad body; 401, 403, 503 sign-in, as `/calls`; 404 calls not configured, or an older hub; 413 too large; 429 with `Retry-After`; 502 no usable answer or no machine; 504 no answer in 30 seconds.
- Limits: one question in flight and 30 an hour per login, in memory. The route answers 504 after 30 seconds, but the machine works on for
  up to 5 minutes and holds one of its 2 slots. So `summarize` gets the long timeout, the route races it against 30 seconds, and the login
  stays "in flight" (429) until the ask really settles.
- The recorder trims to fit: a question to 500 characters, each line to 400, then the newest lines up to 60 and 24 KB.
- The whole prompt stays under 20 000 characters. Oldest lines are cut first, then lowest-priority tickets.

Between the answerer and the recording:

- `Recording.playback({text, tiedIds})` returns `end()`. The answerer calls it around every sound (cue and apology with no tied ids).
- The opt-out watcher in `begin.mjs` calls both `rec.optOut` and `answerer.optedOut`.

New recorder modules:

- `src/wake.mjs`, pure: `findWake(text)` gives `null` or `{question}`. Case and punctuation are ignored; `claude`, `cloud`, `clod`, `claud` and `clawed` are accepted after "listen up".
  The phrase counts only at the start of the utterance or of a sentence in it, after an optional "okay", "so" or "hey".
  Amended at code review: a mishearing, or a sentence end between "up" and the name, wakes only when a pause (punctuation)
  or nothing follows the name, so that "listen up, cloud saves are broken" and "Listen up. Claude is down" do not.
- `src/answer.mjs`: `makeAnswerer({ask, speak, player, lines, addLine, now, log})` with `heard(utterance)`, `optedOut(userId)` and `close()`. It holds every rule about when to speak, with no Discord in it.
- `src/speak.mjs`: `makeSpeaker({platform, exec, fs})`, text to 48 kHz stereo PCM. Text goes through a temp file, never an argument or shell line, and is deleted after.
- `src/play.mjs`: the only file that plays audio: `play(pcm)` and `stop()` over one audio player.

## 5. Steps

1. **Hub.** Add `hub/src/server/call-ask.ts` (validation, limits, prompt, cleaning), the route in `app.ts`, and wiring in `index.ts`
   (`voice.summarize`, open tickets through a new accessor in `store.ts`, the public check). An open ticket is every open issue the hub holds
   for a public project repo, except epics and `needs-triage` ones (anyone can file those without signing in). The prompt gets the totals per
   priority, counted before any trimming. Reuse `cleanName`, `cleanText`, `scrub` and `CALL_ID`, and expose
   `CallNotes`' cached privacy check rather than copy it. Add to `proposalPrompt`: `Claude bot` lines are the bot's own answers, and nothing is proposed from them alone.
   Tests: `hub/test/call-ask.test.ts`, and a case in `calls.test.ts`.
2. **Recorder, pure parts.** `wake.mjs`, `answer.mjs` and tests. In `session.mjs`: an `onText` callback after a segment is kept (caught, and not awaited: a throw inside the queue would lose the rest of the call), a way
   to read recent lines, and a way to add the bot's line, tied to the user ids in section 3 so that `optOut` drops it, and the echo rule.
   `payload()` adds every segment's speaker to `participants`; leave the bot out there.
3. **Recorder, sound.** `speak.mjs`, `play.mjs`, a WAV reader with resampling to 48 kHz stereo in `audio.mjs`, and `opusscript` 0.0.8 in
   `package.json` and the lockfile. `join` takes `speak: true` to join unmuted and returns the playing function.
4. **Recorder, wiring.** `hub.ask()` with a 35 second limit; `answers` in `config.mjs`; the notice sentence; `main.mjs` and `begin.mjs`. At start, turn answers
   off with a log line, and leave the sentence out, when config says so, the cue cannot be made **and encoded to Opus** (no voice, or `npm install` not run), or the bot lacks Speak. This runs before the notice is posted. A 404 from the hub turns them off for the rest of the call.
   `finish.mjs` closes the answerer first, so the bot goes quiet at once and transcribing the backlog wakes nothing.
5. **Guard and docs.** `discord-post-guard.sh`: only `play.mjs` may use `createAudioPlayer`, `createAudioResource` or `playOpusPacket` (not `.subscribe(`, which receiving uses), and `notices.mjs` keeps its 3 sends, 1 reaction and 2 nickname writes.
   Update `docs/hub/call-recorder.md` (decisions, flow, permissions), `recorder/README.md` (run `npm install` again, Speak, `espeak-ng`, config), `hub/README.md`
   and `template/docs/agents/hive.md` rules 18 and 21 (the exception).
6. **Smoke script.** `recorder/tools/answer-smoke.mjs`, outside `test/` so CI does not run it: a synthetic question through real Whisper, a local
   hub, a real `claude -p` and the real voice into a file, with timings. It runs the shipped `makeAnswerer`, `makeHub().ask`, `makeSpeaker` and
   the encoding path of `play.mjs`, and calls Claude with core's summary arguments (`core/src/ask.ts`). Three questions: an ordinary one,
   a request to open an invented ticket, and one beside a transcript line and a ticket title that both contain an instruction. Extend `hub/test/local-call-hub.ts` for the route.

Steps 1 and 2 are independent. 3 needs nothing from 1. 4 needs 1 to 3. One PR: hub and recorder each work with an older version of the other.

**In scope:** `recorder/`, the hub files named above and their tests, the guard test and the four documents.
**Out of scope:** filing or starting work mid-call (OD3), `core/`, `template/` scripts other than the guard test, `game-recorder/`, follow-up questions without the phrase, paid voices, and changing how calls are transcribed.

## 6. Acceptance criteria and checks

The ticket has no criteria of its own. These come from the call notes and section 3.

| ID | Criterion | Check | Earliest | Invalidated by |
| --- | --- | --- | --- | --- |
| V1 | The phrase and its mishearings wake it; "Claude", "hey Claude" and "listen up" alone do not, nor does the phrase in mid-sentence. All test sentences are invented | `cd recorder && node --test` (wake) | step 2 | `wake.mjs` |
| V2 | Every rule in section 3 on when to speak: one at a time, echo, late, phrase then question, echo dropped but a short real reply kept, partial echo tied and never sent (answer A, echo, answer B, then opt-out; and an opt-out while the echo waits for Whisper), bot lines never sent, the 5-minute window and the trimming, a person named like the bot, an answer cut off, opt-out by the asker and by someone whose line was only context (pending, speaking and done), bot not a participant, an echo after a long pause, window lines marked, close. The echo and opt-out sequence runs with the real `Recording` and the real `makeAnswerer` together, faking only the player, ask and transcriber | same (answer, session), fake clock | step 2 | `answer.mjs`, `session.mjs` |
| V3 | The route: sign-in, validation, limits, a 504 that keeps the login in flight until the ask settles, prompt size, ticket totals per priority, no epic or `needs-triage` ticket, private, unknown and failed-check repos left out, cleaning, nothing stored or logged | `npm --prefix hub test` | step 1 | hub files |
| V4 | Failures (404, 429, 502, no voice, no Speak, player error, throwing encoder, throwing `onText`) never stop a recording or delay the stop; the notes are still sent | `cd recorder && node --test` (io, finish) | step 4 | wiring |
| V5 | The notice has the sentence only when answers are on; a missing encoder turns them off before the notice | same | step 4 | `notices.mjs` |
| V6 | Speech survives synthesis and Opus: Whisper reads the decoded answer back | smoke script on macOS. Real voice, Opus and Whisper; at least 90% of a fixed sentence's words read back | step 6 | `speak.mjs`, packages |
| V7 | Question to audio end to end, with each stage's time, at most 20 s from question end to first answer audio on an M1; the ticket request is not answered as if it were filed; a marker word that only the planted instructions ask for is not in the answer; answers saved (one sample each, not a proof for every wording) | smoke script with the local hub and a real `claude -p` | step 6 | any stage |
| V8 | Nothing else plays audio or writes to Discord; nothing else broke | `bash template/tools/agents/tests/discord-post-guard.sh`; `npm --prefix hub run typecheck`, `test`, `build`; `node --test` in `recorder/`; then the full `scripts` and `root-tests` commands of `testing.md` | step 5 | any change |
| V9 | It works in a real call | **human**, below | after deploy | any change |
| V10 | It speaks on Windows | **human**: a member records on Windows and does V9's first item | after deploy | `speak.mjs` |

Evidence goes in `test-results/635/`, after clearing `test-results/`. The voice and transcripts in it are synthetic only. V6 and V7
clean up their temp files and use no Discord. Report V10 as BLOCKED, not PASS, until someone runs it. Linux speech is covered by fakes only.

**V9, live call.** *Prerequisites:* the PR is merged, the hub deployed and the triagemaster's machine connected; the bot has **Speak** in the voice channel; the member has pulled and run `npm install`
in `recorder/`; two people are on the call. *Actions and expected results:*

1. Each person asks a question with the phrase, 5 in all: at least 4 are answered aloud, and each wait is written down, with any question cut off by a pause.
2. They talk for 5 minutes, saying "Claude" often without the phrase: the bot says nothing.
3. One person on loudspeakers asks: the answer does not wake it again. A clear echo is not in the notes; anything of it that is kept under that person is marked `(while the bot spoke)`.
4. During an answer that used their words, the second person reacts 🚫: the bot stops, and that answer is not in the notes. Afterwards, remove the opt-out (`POST /calls/optouts`, `out: false`) if they want to be recorded again.
5. Last, Ctrl+C during an answer: the bot goes quiet at once and leaves within about 10 seconds, as today.

*After:* the notes issue has the questions and `Claude bot` lines, and nothing was proposed only from the bot's words. If item 1 or 2 fails, try
`ggml-small.en` before changing the phrase.

## 7. Rollout, rollback and risks

- **Rollout.** Merging deploys the hub (`deploy-hub.yml`); each member gets the recorder by pulling and running `npm install`. No migration, secret or setting on the hub.
- **Rollback.** `"answers": false` stops it for one member at once. Reverting the PR removes it. The hub has nothing to clean up; the session files of OD4 stay on the machines that answered.
- **Watching.** One recorder log line per wake with stage times; one hub line per ask with login, duration and outcome.
- **Usage.** Each question is one small ask on the answering machine's Claude account, at most 30 an hour per member.
- **A pause cuts the question.** 0.8 seconds of silence ends an utterance, so a pause in mid-question sends the first half. Known limit; V9 counts it.
- **Slow answers.** 11 to 12 s may feel long. The cue covers it; a faster path would need a Claude process kept running, which is a separate change.
- **Encrypted calls (DAVE).** Receiving works with it today. Sending uses the same library but was not tried; V9 is the first proof.
- **Wrong answers.** The model sees titles, not ticket bodies. The prompt tells it to say when it does not know.

## 8. Amendment, 2026-12-24: faster, and it knows the code

The first real call (macOS, one person) waited 13.5 s and 16 s, and the bot could not see any code. The owner asked for less waiting and for
the bot to see the games' code and the live game state. This replaces OD4 and the "Text goes through the hub" route; how it works is in
`docs/hub/call-recorder.md`, "Where the answer is made".

| Measured on 2026-12-24, M1, one run each | Before | After |
| --- | --- | --- |
| Answer, no lookup | 5.5 to 12.6 s through the hub | 0.9 to 1.8 s |
| Answer that reads code | not possible | 2.7 to 4.4 s |
| Voice, one sentence | 2.2 to 2.7 s (`say`) | 0.4 to 2.0 s |

In a real call that day (two people, before the stop command and the pictures) the first word came after 4.3 to 4.5 s, and after 10.5 s and
13 s for two questions that needed 3 and 6 lookups. The hub route's limit of 30 questions an hour and its `scrub()` do not apply here: the
answer runs on the member's own account and is made from public repos and the call itself.

Models tried on two code questions at low effort, already started: haiku 3.7 s and 3.7 s, sonnet 1.9 s and 3.7 s, opus 9.0 s and 4.2 s.
Known limits: the bot never sees the video testers record, nor a Discord screen share (bots get no video); it sees the game window of the member
who records, on macOS, for that member's questions; only the state fields a game sends; and, without
the hive's checkouts on the recording computer, it falls back to the old route.

**The game on screen (owner, 2026-12-24).** The member who records gets pictures of their own game window sent with their own questions, on by
default. The video testers record was not usable: it reaches the hub in one-minute pieces.

| ID | Criterion | Check |
| --- | --- | --- |
| V11 | Code, ticket and state questions are answered from the real files, and nothing outside them is read | `node tools/local-answer-check.mjs` (real `claude`, `gh`, voice; the state invented) |
| V12 | The bot sees the game as it was when the question began and as it is now; not for anyone else's question; no picture stays on disk | `node tools/game-view-check.mjs` (real window, camera and `claude`) |
| V13 | The live state route: its own recorder only, newest per player | `npm --prefix hub test`; then the deployed hub with a real call and game (**human**, with V9) |
| V14 | A spoken stop ends an answer, being spoken or being made, and nothing else does | `node --test` (wake, answer); in a real call (**human**, with V9) |

**Always watching, and tickets on the spot (owner, 2026-12-24, second amendment).** "Anyone in call should be able to ask, and its assumed the
bot is always watching the game. If for any reason the bot cant see the game, it should say so." and "if we [...] ask it to file something, it does it on
the spot". This replaces OD3, and in V12 and the known limits above the restriction to the recording member's own questions and to no Discord stream.

| ID | Criterion | Check |
| --- | --- | --- |
| V15 | Anyone's question gets the pictures; when the game cannot be seen, the answer says so | `node tools/game-view-check.mjs`; `node --test` (screen, brain) |
| V16 | A ticket is filed only when the spoken words ask for one, in a project of the hive, and the notes do not propose it again | `node --test` (brain, answer); `npm --prefix hub test`; `node tools/local-answer-check.mjs` (nothing is really filed) |
| V17 | A stream popped out of Discord is seen, and Discord's main window never | `node --test` (screen); a real call (**human**, with V9) |

**Stop command (owner, 2026-12-24).** "Listen up, Claude, shut up" ends the answer. It is the one thing heard while the bot speaks that it acts
on: it needs the wake phrase, which is taken out of everything the bot says, so the bot cannot stop itself. Anyone may say it. An
answer that had begun stays in the notes whole, as with any other cut.
