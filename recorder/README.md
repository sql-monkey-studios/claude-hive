# Call recorder (issue #483)

Records a dev Discord voice call **on your own computer**, turns each person's voice into text with Whisper, and sends the text
to the hive when you stop. The hive's triagemaster then proposes the tickets and decisions the call produced, and members
approve them on the site. Design and decisions: `docs/hub/call-recorder.md`; the hub's side: `hub/README.md` ("Call notes").

Audio never leaves your computer and never stays on it: each utterance is written to a temp file, transcribed, and deleted at once.

The bot can also **answer out loud** when someone on the call says "Listen up, Claude" and a question ("Ask the bot" below).

## Set up (once)

1. **Node 22.12+** (the voice library, `@discordjs/voice`, needs it; on Node 20 it does not run) and the **GitHub CLI** signed in as yourself (`gh auth login`). You must be a member of the hive: the recorder
   signs in to the hub with `gh auth token`.
2. **whisper.cpp** with `whisper-cli` on your PATH: `brew install whisper-cpp` (macOS), or unzip a release from
   <https://github.com/ggml-org/whisper.cpp/releases> (Windows, Linux) and put it on the PATH. Download a model, for example
   `ggml-base.en.bin` (fast) or `ggml-small.en.bin` (more accurate; fine on a laptop), from
   <https://huggingface.co/ggerganov/whisper.cpp>.
3. `cd recorder && npm install`. An existing checkout needs `npm install` in `recorder/` **again** after pulling the change to the
   `opus-decoder` package (#483); without it the recorder says it could not join the call and exits. The same after pulling
   the change that adds `opusscript` (#635, the bot's voice): without it the call is recorded and the bot does not answer.
   The bot's voice is your computer's own: built in on macOS and Windows; on Linux install `espeak-ng`.
4. Create `~/.claude-hive/recorder/config.json` (on Windows `C:\Users\<you>\.claude-hive\recorder\config.json`):

   ```json
   {
     "hubUrl": "https://<your hub>.fly.dev",
     "discordUserId": "<your Discord user id>",
     "whisperModel": "/path/to/ggml-base.en.bin"
   }
   ```

   Your Discord user id: Discord > Settings > Advanced > turn on Developer Mode, then right-click yourself > Copy User ID.
   Optional: `"whisperBin"` if `whisper-cli` is not on the PATH. The environment can override `hubUrl` and `whisperModel`
   (`HIVE_HUB_URL`, `HIVE_WHISPER_MODEL`); `HIVE_RECORDER_DIR` moves the folder. `"answers": false` keeps the bot from
   answering out loud, `"screen": false` from seeing your game (both are on by default), and `"code"` adds checkouts
   for it to read ("Ask the bot" below).

There is **no secret to put in the file**: the studio bot's token comes from the hub at each start and stays in memory.

## Record a call

Join the voice channel and type **`/record`** on Discord. Your own computer records. To stop, press **Stop recording** on the
bot's notice or type **`/stop`**; anyone in the channel can.

`/record` needs the helper, a small program in the background that starts at login. Set it up once, in `recorder/`:

```
npm run helper:install
```

On a Mac, allow `node` when macOS asks about screen recording (or in System Settings > Privacy & Security > Screen Recording);
otherwise the bot cannot see your game. After a Homebrew upgrade of node, macOS may ask again. `npm run helper:remove` takes the helper
away. Its log is `helper.log` in the recorder's folder, and the log of the recordings it starts is `recorder.log`.

Without the helper, in a terminal:

```
npm run record
```

The bot (ClaudeChat) joins your channel, posts a notice in its chat ("react 🚫 to be left out", adds the 🚫 itself) and renames
itself "🔴 Recording". When the hub supports game state, the notice also carries a **call code** (a tester can enter it in the
game's Feedback panel to add the game's state to the notes; no voice or screen); an older hub, or no answer within 5 seconds,
means no code and no extra line. If the call ends without notes being filed (nothing transcribed, the hub refused it, or it is
saved to send later), the recorder closes the code. In a terminal, **Ctrl+C** stops it too. It also stops by itself when nobody but bots has been in the channel for 2
minutes, or after 3 hours. On stop it ends what is being said, then the bot at once posts a stop notice, takes its old name
back and leaves the voice channel. Your computer may need some minutes more to read what is left: **keep the recorder running**
until it exits. It then sends the call to the hub and posts one link to the call-notes issue in the channel (or says why there
is none). A 🚫 still counts while it reads.

- **Opt out:** anyone reacting 🚫 to the notice is dropped at once (what was already recorded from them is thrown away), and
  the hub remembers it for every member's recorder. The reaction counts only on the one start notice: someone who joins later
  does not see it (their voice is recorded unless they react to it or the starter stops).
- **No notice, no recording:** the recorder posts the start notice before it joins. If the notice cannot be posted (the bot lacks
  Send Messages) it exits without joining; if the join fails it posts a stop notice and puts the nickname back.
- **One recording per server:** the bot can be in only one voice channel per server, so a second recorder refuses to start while the
  first is in a call. Once the first has left the channel and only reads what is left, another can start.
- **Hub down at the end:** the transcript is saved in `~/.claude-hive/recorder/pending/` and sent the next time you start the recorder.
- **Bot permissions** (Discord Developer Portal, once, by the owner): View Channel, Connect, Send Messages, Add Reactions,
  Read Message History, Change Nickname, and **Speak** (to answer out loud). No privileged intents.

## Ask the bot (#635)

Say **"Listen up, Claude"** and your question in one go, at the start of a sentence: "Listen up, Claude, how many open tickets
are high priority?" The bot says "One sec." and answers a few seconds later, longer when it has to look through code. It speaks
only when asked this way.

- It knows the last 5 minutes of the call's text, the live state of games joined with the call code, and the code, docs, commits
  and open tickets of the hive's public repos. Your question, those lines and that state go to Claude **at once**, on your own Claude
  account, and everyone in the voice channel hears the answer. The start notice says so.
- For that it needs a signed-in `claude` and the hive's checkouts on your computer (`~/.claude-hive/hives/*/projects/`). It reads a copy of
  what is on GitHub's main, never a file you have not pushed. Checkouts kept elsewhere: `"code": ["/path/to/checkout"]` in the config. Without them the hub answers, slower and from ticket titles only; the
  recorder's log says so.
- **To cut it off:** "Listen up, Claude, shut up" (or "stop", "be quiet", "that's enough", "never mind"). Anyone can say it, while the
  bot speaks or is still thinking. It goes quiet a second or two after you finish saying it.
- **It watches the game** (macOS and Windows): a picture of the game's window on the computer that records, every 2.5 seconds, half a minute of them
  kept in memory. Whoever asks something, the bot gets the newest, the one from when the question began and one from 8 seconds
  before that; no other picture leaves the computer. When it cannot see the game it says so, and why; the recorder's log says it too. Only a studio game's own window: its app, a run from Godot, or its page in a
  browser (then with the tab bar). A game someone shares in Discord
  counts when you **pop the stream out into its own window**; Discord's main window is never taken, since it shows your messages, and no stream is while somebody who opted out (🚫) shares. Never the
  whole screen or another app, also when another window covers the game. A minimized game is not seen. macOS asks once to let your terminal
  record the screen; Windows asks for nothing. `"screen": false` in the config turns it off.
  - **On Windows, a game in Chrome or Edge:** the browser stops drawing a page that another window covers completely, so while it is
    wholly covered the bot says it cannot see the game. Keep a part of it uncovered.
    A very small browser window is not looked at: there is no telling whether its page is drawn.
    Edge is recognised by its English window titles only.
    The picture is of the whole browser window: a sidebar or a second page split beside the game is in it too.
- A pause of 0.8 seconds ends what you are saying, so ask in one breath. One question at a time.
- **It files a ticket when you ask**: "Listen up, Claude, file a ticket that the shop music is too loud." It goes on GitHub at once as
  `needs-triage`, and the bot says its number. Only words said in the call can ask for one. The call notes list it and do not propose it
  again. It can change nothing else.
- The answer is in the notes as `Claude bot`. A 🚫 from anyone whose words went into it stops it and removes it.
- It is off, and the notice does not mention it, when `"answers": false`, the bot lacks Speak, or your computer cannot make
  its voice (the recorder's log says which). The recording goes ahead either way.

## Develop

`npm test` runs the offline tests (`node --test`, no Discord, no Whisper, no hub; the fakes are in `test/`). The Discord
connection (`src/discord.mjs`) is the only part that needs a real server to run.

Every write the recorder makes on Discord is in `src/notices.mjs`, and all audio it plays is in `src/play.mjs`;
`template/tools/agents/tests/discord-post-guard.sh` fails if any other recorder file writes to Discord or plays audio.

`node tools/local-answer-check.mjs` asks the bot real questions about the real code, tickets and an invented game state, and times them.
Pass your own questions as arguments.

`node tools/game-view-check.mjs` opens a small dummy game (macOS or Windows, Godot 4) and checks that the bot sees it.

`node tools/answer-smoke.mjs` checks the answering through the hub end to end on a real computer, without Discord: a synthetic question through
Whisper, a hub on 127.0.0.1, a real `claude -p` and the computer's voice, with timings. It needs `whisper-cli`, a model
(`HIVE_WHISPER_MODEL`), a signed-in `claude` and `npm ci` in `hub/`. CI does not run it.
