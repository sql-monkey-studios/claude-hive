// The start of a recording, in the order the consent rule needs: the start notice must be posted BEFORE the bot joins the voice
// channel (a call is never recorded without telling the channel), and a join that fails must not leave a "recording" notice and
// nickname behind. So is `signal` aborting while starting (an error nobody caught, or Ctrl+C):
// the voice library can throw outside any promise, and the join would then never settle. A failure throws; the caller closes Discord and exits.

import { CUE, makeAnswerer } from "./answer.mjs";

const messageOf = (e) => (e instanceof Error ? e.message : String(e));

/** the recording has not started yet: a voice that hangs must not cost the call's first half minute */
const CUE_WAIT_MS = 10_000;

/**
 * Before the start notice (#635): whether the bot will answer out loud on this call, so that the notice never promises what
 * cannot happen. Never throws: the recording goes ahead either way.
 *
 * @param o.enabled   the member's `answers` setting
 * @param o.canSpeak  the bot has Speak in the channel
 * @param o.speak     speak.mjs
 * @param o.encode    play.mjs's encodeOpus
 * @param o.timeoutMs how long making the cue may take
 * @returns {Promise<{cue: Buffer} | null>} the cue, already made; null: no answers, and the log says why
 */
export async function prepareAnswers({ enabled, canSpeak, speak, encode, log = () => {}, timeoutMs = CUE_WAIT_MS }) {
  const off = (why) => (log(`the bot will not answer out loud on this call: ${why}`), null);
  if (!enabled) return off('"answers" is false in your config');
  if (!canSpeak) return off("the bot does not have Speak in this voice channel");
  const make = async () => {
    const cue = await speak(CUE);
    if (!cue?.length || !(await encode(cue)).length) throw new Error("the voice made no sound");
    return { cue };
  };
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("making its voice took too long")), timeoutMs)));
  try {
    return await Promise.race([make(), late]);
  } catch (e) {
    return off(`this computer cannot make its voice (run \`npm install\` in recorder/, and see the README): ${messageOf(e)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** one Ctrl+C can arrive twice (the terminal signals the process group and `npm run` forwards it too): repeats this close are one */
const SAME_PRESS_MS = 1_000;

/** the Ctrl+C handler while starting: the first fails the start; a later, separate one means it is stuck, so `quit` */
export function startInterrupt(controller, quit, now = Date.now) {
  let first = null;
  return () => {
    if (first === null) {
      first = now();
      controller.abort(new Error("stopped before the recording started"));
    } else if (now() - first >= SAME_PRESS_MS) quit();
  };
}

/**
 * @param o.answering  null (no answers), or {cue, speak, ask} from prepareAnswers and the hub, and watching: the bot watches the
 *                     starter's game window (screen.mjs), and files: it can file tickets (tickets.mjs)
 * @returns {Promise<{link, stops: Function[], answerer}>} the voice link, the watchers to stop when the recording ends, and
 * the answerer to close first (null without answers)
 */
export async function beginRecording({ notices, discord, channel, rec, humans, starter, code = null, answering = null, signal, log = () => {} }) {
  if (signal?.aborted) throw new Error(`the call was not recorded: ${signal.reason?.message ?? signal.reason}`);
  // making the voice and copying the code took a while: somebody else's recorder may have joined a call meanwhile
  const busy = discord.botChannel?.();
  if (busy) throw new Error(`the bot has just joined #${busy.name} for another recorder, so the call was not recorded`);
  const noticeId = await notices.start(starter, code, Boolean(answering), Boolean(answering?.watching), Boolean(answering?.files));
  if (!noticeId) throw new Error(`the start notice could not be posted in #${channel.name} (does the bot have Send Messages there?), so the call was not recorded`);
  rec.start(humans);
  let link = null;
  // the player is the voice link's, which exists only once joined
  const answerer =
    answering &&
    makeAnswerer({
      ...answering,
      player: {
        play: async (pcm) => {
          if (!link?.player) throw new Error("there is no audio player");
          await link.player.play(pcm);
        },
        stop: () => link?.player?.stop(),
      },
      lines: () => rec.recentLines(),
      addLine: (line) => rec.addLine(line),
      playback: (sound) => rec.playback(sound),
      log,
    });
  if (answerer) rec.onText = (u) => answerer.heard(u);
  const stops = [];
  stops.push(
    discord.watchOptOut(noticeId, (id) => {
      void rec.optOut(id).then(() => log("someone opted out; what was recorded from them is dropped"));
      answerer?.optedOut(id);
    }),
  );
  stops.push(discord.watchPresence(channel, (e) => (e.joined ? rec.present(e.id, e.name) : rec.left(e.id))));
  try {
    signal?.throwIfAborted();
    const aborted = new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    // an aborted start also reaches the join itself (it must leave the channel at once) and keeps nothing more
    const join = discord.join(channel, {
      allowed: (id) => !signal?.aborted && rec.allowed(id),
      onUtterance: (u) => void (signal?.aborted || rec.utterance(u)),
      signal,
      speak: Boolean(answerer),
    });
    link = await Promise.race([join, aborted]);
    return { link, stops, answerer };
  } catch (e) {
    answerer?.close();
    for (const s of stops) s();
    await notices.stop("failed"); // says the recording did not start, and puts the nickname back
    throw new Error(`could not join the voice channel: ${e instanceof Error ? e.message : e}`);
  }
}
