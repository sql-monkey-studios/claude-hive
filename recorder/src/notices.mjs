// EVERY write the recorder makes on Discord is in this file, and nothing else in recorder/ writes (the guard test
// template/tools/agents/tests/discord-post-guard.sh checks that; what the bot says out loud is play.mjs's). The allowed writes are the narrow exception to issue #273 that
// docs/hub/call-recorder.md documents: the start notice (with its 🚫 reaction, its Stop button and the "🔴 Recording" nickname), the stop
// notice, one link to the call-notes issue (or why there is none), and for /record and /stop (#701) the two commands themselves and
// private answers to whoever used one. Hive agents and scripts still never post on Discord.

import { COMMANDS, stopButtonId } from "./commands.mjs";

export const RECORDING_NICK = "🔴 Recording";
export const OPTOUT_EMOJI = "🚫";

/** in the start notice only when the bot will answer out loud (#635) */
const ANSWERS = (who) => ` Say "Listen up, Claude" and a question, and the bot answers out loud: the question, the last 5 minutes of the call's text and the state of any game that joined with the call code are then sent to Claude at once, from ${who}'s computer or through the hive.`;

/** only when the bot can see the game window of the member who records (screen.mjs) */
const SCREEN = (who) => ` It watches the game's window, or a popped-out stream, on ${who}'s screen; the latest pictures go with each question.`;

const FILES = " Asked to, it files a ticket on GitHub, where anyone may read it if the project is public.";

export const startText = (who, code = null, answers = false, screen = false, files = false) =>
  `🔴 ${who} started recording this call. Each person's voice is turned into text on ${who}'s computer and the notes go to the studio's hive; the audio is deleted as soon as it is transcribed and never leaves that computer. React ${OPTOUT_EMOJI} to this message to be left out (it holds for every call from now on).${answers ? ANSWERS(who) : ""}${answers && screen ? SCREEN(who) : ""}${answers && files ? FILES : ""}${code ? ` Testing a game? Enter call code \`${code}\` in the game's Feedback panel to add its game state, and tick the box to add a recording of the game screen (never your voice or other windows) to these notes. Members can watch it for 30 days.` : ""}`;
export const stopText = (reason) =>
  `⏹️ Recording stopped${{ empty: " (nobody left in the channel)", cap: " (the 3 hour limit)", error: " (the recorder lost the call)", failed: " (the recorder could not join the call, so nothing was recorded)" }[reason] ?? ""}.${reason === "failed" ? "" : " The call notes are on their way: the link is posted here when they are ready."}`;
export const linkText = (url) => `📝 Call notes: ${url}`;
export const emptyText = () => "📝 Nothing was said that could be transcribed, so there are no call notes.";
export const savedText = () => "📝 The hive could not be reached; the notes are kept on the recorder's computer and are sent the next time a recorder starts.";
export const failedText = () => "📝 The call notes could not be filed; the recorder's own log says why.";

/** Discord's numbers: a row of buttons, a red one, an answer only the person who asked sees */
const stopButton = (callId) => [{ type: 1, components: [{ type: 2, style: 4, label: "Stop recording", custom_id: stopButtonId(callId) }] }];
const PRIVATE = 64;
/** the error when another process has answered */
const ANSWERED = 40060;

/**
 * the answer to one use of a command, which only its sender sees. hold() tells Discord that an answer is coming (it waits 3 s) and
 * resolves false when another process has answered; say(text) gives it. Neither throws
 */
export function privateAnswer(interaction, log = () => {}) {
  let held = null;
  const hold = () => (held ??= interaction.deferReply({ flags: PRIVATE }).then(
    () => true,
    (e) => {
      if (e?.code !== ANSWERED) log(`could not answer on Discord: ${e instanceof Error ? e.message : e}`);
      return false;
    },
  ));
  return {
    hold,
    async say(text) {
      if (!(await hold())) return;
      await interaction.editReply({ content: text, allowedMentions: { parse: [] } }).catch((e) => log(`could not answer on Discord: ${e instanceof Error ? e.message : e}`));
    },
  };
}

/** /record and /stop in the studio's server, made when missing or worded differently; no other command is touched */
export async function ensureCommands(guild, log = () => {}) {
  const there = await guild.commands.fetch();
  for (const c of COMMANDS) {
    if (there.some((t) => t.name === c.name && t.description === c.description)) continue;
    await guild.commands.create(c);
    log(`added /${c.name} on Discord`);
  }
}

/**
 * The notices over a Discord channel and the bot's own member. `channel.send`, `msg.react`, `msg.edit` and `me.setNickname` are the only
 * writes; a failure of any of them (a missing permission) is logged and never stops the recording.
 */
export function makeNotices({ channel, me, callId = null, log = () => {} }) {
  const tryTo = async (what, f) => {
    try {
      return await f();
    } catch (e) {
      log(`could not ${what}: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  };
  let nickBefore;
  let notice = null;
  return {
    /** posts the start notice (with the call code, when there is one) and the opt-out reaction; returns its message id (null if it could not be posted; the nickname is then left alone) */
    async start(who, code = null, answers = false, screen = false, files = false) {
      const msg = await tryTo("post the start notice", () => channel.send({ content: startText(who, code, answers, screen, files), allowedMentions: { parse: [] }, ...(callId ? { components: stopButton(callId) } : {}) }));
      if (!msg) return null; // nothing was announced: the caller must not record
      notice = msg;
      await tryTo("add the opt-out reaction", () => msg.react(OPTOUT_EMOJI));
      if (me) {
        // a recorder that died left the recording nickname on: that is not the name to go back to
        nickBefore = me.nickname === RECORDING_NICK ? null : (me.nickname ?? null);
        await tryTo("set the nickname", () => me.setNickname(RECORDING_NICK, "call recording"));
      }
      return msg.id ?? null;
    },
    /** the stop notice and the nickname back, asked for together so that a slow notice does not keep "Recording" on */
    async stop(reason) {
      const said = tryTo("post the stop notice", () => channel.send({ content: stopText(reason), allowedMentions: { parse: [] } }));
      if (me && nickBefore !== undefined) await tryTo("restore the nickname", () => me.setNickname(nickBefore, "call recording ended"));
      await said;
      if (callId && notice) await tryTo("take the Stop button off", () => notice.edit({ components: [] }));
    },
    /** the last word, once the notes are made: the one link, or why there is none */
    async notes(outcome) {
      const text = outcome.url ? linkText(outcome.url) : outcome.empty ? emptyText() : outcome.saved ? savedText() : failedText();
      await tryTo("post the call-notes link", () => channel.send({ content: text, allowedMentions: { parse: [] } }));
    },
  };
}
