# Call recorder (issue #483)

Records a dev Discord voice call **on your own computer**, turns each person's voice into text with Whisper, and sends the text
to the hive when you stop. The hive's triagemaster then proposes the tickets and decisions the call produced, and members
approve them on the site. Design and decisions: `docs/hub/call-recorder.md`; the hub's side: `hub/README.md` ("Call notes").

Audio never leaves your computer and never stays on it: each utterance is written to a temp file, transcribed, and deleted at once.

## Set up (once)

1. **Node 22.12+** (the voice library, `@discordjs/voice`, needs it; on Node 20 it does not run) and the **GitHub CLI** signed in as yourself (`gh auth login`). You must be a member of the hive: the recorder
   signs in to the hub with `gh auth token`.
2. **whisper.cpp** with `whisper-cli` on your PATH: `brew install whisper-cpp` (macOS), or unzip a release from
   <https://github.com/ggml-org/whisper.cpp/releases> (Windows, Linux) and put it on the PATH. Download a model, for example
   `ggml-base.en.bin` (fast) or `ggml-small.en.bin` (more accurate; fine on a laptop), from
   <https://huggingface.co/ggerganov/whisper.cpp>.
3. `cd recorder && npm install`. An existing checkout needs `npm install` in `recorder/` **again** after pulling the change to the
   `opus-decoder` package (#483); without it the recorder says it could not join the call and exits.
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
   (`HIVE_HUB_URL`, `HIVE_WHISPER_MODEL`); `HIVE_RECORDER_DIR` moves the folder.

There is **no secret to put in the file**: the studio bot's token comes from the hub at each start and stays in memory.

## Record a call

Join the voice channel, then in `recorder/`:

```
npm run record
```

The bot (ClaudeChat) joins your channel, posts a notice in its chat ("react 🚫 to be left out", adds the 🚫 itself) and renames
itself "🔴 Recording". When the hub supports game state, the notice also carries a **call code** (a tester can enter it in the
game's Feedback panel to add the game's state to the notes; no voice or screen); an older hub, or no answer within 5 seconds,
means no code and no extra line. If the call ends without notes being filed (nothing transcribed, the hub refused it, or it is
saved to send later), the recorder closes the code. Press **Ctrl+C** to stop. It also stops by itself when nobody but bots has been in the channel for 2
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
  Read Message History, Change Nickname. No privileged intents.

## Develop

`npm test` runs the offline tests (`node --test`, no Discord, no Whisper, no hub; the fakes are in `test/`). The Discord
connection (`src/discord.mjs`) is the only part that needs a real server to run.

Every write the recorder makes on Discord is in `src/notices.mjs`; `template/tools/agents/tests/discord-post-guard.sh` fails
if any other recorder file writes to Discord.
