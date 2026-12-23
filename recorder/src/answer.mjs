// When the bot speaks (#635, docs/plans/635-call-bot-answers.md): only when someone uses the wake phrase, one question at a time.
// Every rule about that is here or, for what goes into the transcript, in session.mjs. No Discord in here: the hub, the voice
// and the player are handed in.
import { findWake, stripWake } from "./wake.mjs";

export const CUE = "One sec.";
export const APOLOGY = "Sorry, I could not get an answer.";
/** after the phrase alone, the same person's next words are the question when they start within this */
const FOLLOW_MS = 10_000;
/** a wake that ended longer ago than this when Whisper reads it is not answered */
const LATE_MS = 20_000;
// what the hub takes (its body limit is 32 KB)
const MAX_QUESTION = 500;
const MAX_LINE = 400;
const MAX_LINES = 60;
const MAX_LINE_BYTES = 24 * 1024;

const messageOf = (e) => (e instanceof Error ? e.message : String(e));
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

/** the newest lines that fit */
function trim(lines) {
  const out = [];
  let bytes = 2; // the list's brackets
  for (let i = lines.length - 1; i >= 0 && out.length < MAX_LINES; i--) {
    const { userId, speaker, text } = lines[i];
    const line = { speaker, text: text.slice(0, MAX_LINE) };
    bytes += Buffer.byteLength(JSON.stringify(line)) + 1;
    if (bytes > MAX_LINE_BYTES) break;
    out.unshift({ userId, line });
  }
  return out;
}

/**
 * @param o.ask       async ({speaker, question, lines: [{speaker, text}]}) => {say}; a rejection with status 404 turns answers off
 * @param o.speak     async (text) => 48 kHz stereo s16le PCM
 * @param o.player    { play(pcm): Promise that resolves when the sound is over or stopped, and rejects when it cannot be played;
 *                    stop() }
 * @param o.lines     () => [{userId, speaker, text}], oldest first: what people said lately (Recording.recentLines)
 * @param o.addLine   ({text, tiedIds}) => void (Recording.addLine)
 * @param o.playback  ({text, tiedIds}) => end() (Recording.playback), called around every sound
 * @param o.cue       the PCM of CUE when the caller has made it already
 */
export function makeAnswerer({ ask, speak, player, lines, addLine, playback, cue, now = Date.now, log = () => {} }) {
  let off = false;
  let closed = false;
  let job = null; // the wake being answered: {people, cancelled, end}
  let waiting = null; // the phrase alone, waiting for its question: {userId, endAt}
  let freeAt = -Infinity; // when the last answer was over

  // the two fixed sentences are made once, so that the apology does not depend on the voice working later
  const make = (text) =>
    Promise.resolve()
      .then(() => speak(text))
      .catch((e) => (log(`could not make the voice for "${text}": ${messageOf(e)}`), null));
  const cueSound = cue ? Promise.resolve(cue) : make(CUE);
  const apologySound = make(APOLOGY);

  async function sound(mine, text, pcm, tiedIds) {
    const end = playback({ text, tiedIds });
    mine.end = end;
    try {
      await player.play(pcm);
    } catch (e) {
      if (!mine.cancelled) {
        off = true;
        log(`could not play in the call, so answers are off for the rest of it: ${messageOf(e)}`);
      }
    } finally {
      mine.end = null;
      end();
    }
  }

  async function answer({ userId, speaker, endAt }, question) {
    const mine = { people: new Set([userId]), cancelled: false, end: null };
    job = mine;
    const started = now();
    const stages = [`read ${seconds(started - endAt)} after it was said`];
    let outcome = "cancelled";
    try {
      const sent = trim(lines());
      for (const s of sent) mine.people.add(s.userId);
      // an opt-out by any of them cancels the answer, or drops it from the transcript
      const tiedIds = [...mine.people];
      const asked = Promise.resolve()
        .then(() => ask({ speaker, question: question.slice(0, MAX_QUESTION), lines: sent.map((s) => s.line) }))
        .then(
          (reply) => ({ reply, at: now() }),
          (error) => ({ error, at: now() }),
        );

      const one = await cueSound;
      if (mine.cancelled) return;
      if (one) await sound(mine, CUE, one, []);
      if (off) outcome = "could not be played";
      if (mine.cancelled || off) return;

      const { reply, error, at } = await asked;
      stages.push(`hub ${seconds(at - started)}`);
      if (mine.cancelled) return;
      let say;
      let pcm;
      try {
        if (error) throw error;
        say = stripWake(String(reply?.say ?? ""));
        if (!say) throw new Error("the hub gave nothing to say");
        const before = now();
        pcm = await speak(say);
        stages.push(`voice ${seconds(now() - before)}`);
        if (!pcm?.length) throw new Error("the voice made no sound");
      } catch (e) {
        if (mine.cancelled) return;
        outcome = `no answer (${messageOf(e)})`;
        if (e?.status === 404) {
          off = true;
          log("this hub cannot answer questions, so answers are off for the rest of the call");
        }
        const sorry = await apologySound;
        if (sorry && !mine.cancelled) await sound(mine, APOLOGY, sorry, []);
        return;
      }
      if (mine.cancelled) return;
      // in the notes from the moment it starts, even when it is then cut off
      addLine({ text: say, tiedIds });
      await sound(mine, say, pcm, tiedIds);
      if (!mine.cancelled) outcome = off ? "could not be played" : "answered";
    } catch (e) {
      outcome = `failed (${messageOf(e)})`;
    } finally {
      if (job === mine) {
        job = null;
        freeAt = now();
      }
      log(`question from ${speaker}: ${outcome}; ${[...stages, `${seconds(now() - started)} in all`].join(", ")}`);
    }
  }

  /** drop what is being answered, and go quiet at once */
  function cancel() {
    const mine = job;
    if (!mine) return;
    mine.cancelled = true;
    job = null;
    freeAt = now();
    if (!mine.end) return;
    try {
      player.stop();
    } catch (e) {
      log(`could not stop the sound: ${messageOf(e)}`);
    }
    mine.end();
  }

  return {
    /**
     * an utterance the recording kept: {userId, speaker, text, startAt, endAt, duringPlayback}. One heard while the bot spoke
     * (or just after) is never a wake or a question. Resolves when the answer it started is over.
     */
    async heard(u) {
      if (off || closed || u.duringPlayback) return;
      const wake = findWake(u.text);
      const following = waiting !== null && u.startAt - waiting.endAt <= FOLLOW_MS;
      let question;
      if (following && u.userId === waiting.userId) question = wake ? wake.question : u.text.trim();
      else if (!wake) return;
      else if (following) return log(`ignored a wake by ${u.speaker}: one question at a time`);
      else question = wake.question;
      waiting = null;
      const ago = now() - u.endAt;
      if (ago > LATE_MS) return log(`dropped a wake by ${u.speaker}: it was said ${seconds(ago)} ago, too long to answer`);
      if (job || u.startAt < freeAt) return log(`ignored a wake by ${u.speaker}: one question at a time`);
      if (!question) {
        waiting = { userId: u.userId, endAt: u.endAt };
        return;
      }
      await answer(u, question);
    },

    /** someone reacted 🚫 (Recording.optOut drops their lines and what was built from them) */
    optedOut(userId) {
      if (waiting?.userId === userId) waiting = null;
      if (job?.people.has(userId)) cancel();
    },

    /** the recording is stopping: quiet at once, and the backlog wakes nothing */
    close() {
      closed = true;
      waiting = null;
      cancel();
    },
  };
}
