// When the bot speaks (#635, docs/plans/635-call-bot-answers.md): only when someone uses the wake phrase, one question at a time.
// Every rule about that is here or, for what goes into the transcript, in session.mjs. No Discord in here: the hub, the voice
// and the player are handed in.
import { findStop, findWake, isStop, stripWake } from "./wake.mjs";

export const CUE = "One sec.";
export const APOLOGY = "Sorry, I could not get an answer.";
/** when the voice fails for an answer that filed a ticket: the apology would have it asked for again */
export const FILED = "My voice failed. The call notes say what was filed.";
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

/** an answer in the pieces it is spoken in: the first sentence plays while the voice makes the next */
export const sentences = (text) => text.split(/(?<=[.!?]["')]*)\s+(?=["'(]?[\p{Lu}\p{N}])/u).filter(Boolean);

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
 * @param o.ask       async ({speaker, question, lines: [{speaker, text}]}, {userId, startAt, signal}) => {say, note?}, note being what the transcript gets when filing a ticket was tried; sending nothing more once the signal aborts; a rejection with status 404 turns answers off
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
  let job = null; // the wake being answered: {people, askedAt, cancelled, end, abort}
  let waiting = null; // the phrase alone, waiting for its question: {userId, endAt}
  const asking = new Set(); // questions not answered yet, cancelled ones too
  let hushing = null; // the phrase alone, said while the bot was busy: only a "stop" may follow it: {userId, endAt}
  let freeAt = -Infinity; // when the last answer was over

  // the fixed sentences are made once, so that the apology does not depend on the voice working later
  const make = (text) =>
    Promise.resolve()
      .then(() => speak(text))
      .catch((e) => (log(`could not make the voice for "${text}": ${messageOf(e)}`), null));
  const cueSound = cue ? Promise.resolve(cue) : make(CUE);
  const apologySound = make(APOLOGY);
  const filedSound = make(FILED);

  /** plays `text`, whose sound is `pieces` (PCM, or promises of it) in order: one sound to the transcript and to a cancel */
  async function sound(mine, text, pieces, tiedIds) {
    const end = playback({ text, tiedIds });
    mine.end = end;
    try {
      for (const piece of pieces) {
        const pcm = await piece;
        if (mine.cancelled) return;
        if (!pcm?.length) {
          log("the voice failed in the middle of an answer, so the rest of it was not said");
          return;
        }
        await player.play(pcm);
        if (mine.cancelled) return;
      }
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

  async function answer({ userId, speaker, startAt, endAt }, question) {
    const mine = { people: new Set([userId]), askedAt: endAt, cancelled: false, end: null, abort: new AbortController() };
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
        .then(() => ask({ speaker, question: question.slice(0, MAX_QUESTION), lines: sent.map((s) => s.line) }, { userId, startAt, signal: mine.abort.signal }))
        .then(
          (reply) => {
            // a ticket is filed: that is in the transcript even when the bot is told to stop before it can say so
            if (reply?.note) addLine({ text: stripWake(reply.note), tiedIds });
            return { reply, at: now() };
          },
          (error) => ({ error, at: now() }),
        );
      asking.add(asked);
      void asked.then(() => asking.delete(asked));

      const one = await cueSound;
      if (mine.cancelled) return;
      if (one) await sound(mine, CUE, [one], []);
      if (off) outcome = "could not be played";
      if (mine.cancelled || off) return;

      const { reply, error, at } = await asked;
      stages.push(`answer ${seconds(at - started)}`);
      if (mine.cancelled) return;
      let say;
      let pieces;
      try {
        if (error) throw error;
        say = stripWake(String(reply?.say ?? ""));
        if (!say) throw new Error("there was nothing to say in it");
        const before = now();
        const [first, ...rest] = sentences(say);
        const pcm = await speak(first);
        stages.push(`voice ${seconds(now() - before)}`);
        if (!pcm?.length) throw new Error("the voice made no sound");
        stages.push(`first word after ${seconds(now() - endAt)}`);
        // one after the other, while the first plays; a failed one is null, which ends the answer there
        let made = Promise.resolve();
        pieces = [pcm, ...rest.map((s) => (made = made.then(() => (mine.cancelled ? null : speak(s))).catch(() => null)))];
      } catch (e) {
        if (mine.cancelled) return;
        outcome = `no answer (${messageOf(e)})`;
        if (e?.status === 404) {
          off = true;
          log("this hub cannot answer questions, so answers are off for the rest of the call");
        }
        const text = reply?.note ? FILED : APOLOGY;
        const sorry = await (reply?.note ? filedSound : apologySound);
        if (sorry && !mine.cancelled) await sound(mine, text, [sorry], []);
        return;
      }
      if (mine.cancelled) return;
      // in the notes from the moment it starts, even when it is then cut off
      if (!reply.note) addLine({ text: say, tiedIds });
      await sound(mine, say, pieces, tiedIds);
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
    mine.abort.abort(new Error("the question was cancelled")); // what has not been sent yet is not sent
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

  /** "Listen up, Claude, shut up", from anyone, also while the bot speaks: true when `u` was that, or the phrase before it */
  function stopped(u) {
    const wake = findWake(u.text);
    const after = [hushing, waiting].some((w) => w?.userId === u.userId && u.startAt - w.endAt <= FOLLOW_MS);
    if (findStop(u.text) || (after && !wake && isStop(u.text))) {
      hushing = null;
      if (waiting?.userId === u.userId) waiting = null;
      // one read late must not end an answer to a question asked after it
      if (job && u.endAt > job.askedAt) {
        log(`${u.speaker} told the bot to stop`);
        cancel();
      }
      return true;
    }
    if (wake && !wake.question && job) {
      hushing = { userId: u.userId, endAt: u.endAt };
      return true;
    }
    return false;
  }

  return {
    /**
     * an utterance the recording kept: {userId, speaker, text, startAt, endAt, duringPlayback}. One heard while the bot spoke
     * (or just after) is never a question, only a "stop". Resolves when the answer it started is over.
     */
    async heard(u) {
      if (closed || stopped(u) || off || u.duringPlayback) return;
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
      if (hushing?.userId === userId) hushing = null;
      if (job?.people.has(userId)) cancel();
    },

    /** over when no question is being worked on: after close, only a ticket on its way to GitHub is, and its line belongs in the notes */
    settled: () => Promise.all(asking),

    /** the recording is stopping: quiet at once, and the backlog wakes nothing */
    close() {
      closed = true;
      waiting = null;
      cancel();
    },
  };
}
