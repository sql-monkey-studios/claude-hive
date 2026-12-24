// The end of a recording. The bot hangs up as soon as the last words are in: stop notice, nickname back, out of the voice channel.
// Whisper may then read its backlog for minutes; the Discord login stays open so that a 🚫 still counts and the notes link can be
// posted. Nothing Discord does here may keep the notes from being sent.
import { closeThenStop } from "./hub.mjs";

/** the longest the bot stays in the channel for its stop notice and nickname to be written */
const GOODBYE_MS = 5_000;
/** the longest the notes wait for a ticket that is being filed */
const FILING_MS = 10_000;

const messageOf = (e) => (e instanceof Error ? e.message : String(e));

/**
 * @returns {(reason: string) => Promise<object>} ends the recording once, whoever asks and however often (leaving the channel can
 * itself look like a lost connection); resolves the outcome of rec.stop, or {error} when that failed
 */
export function makeFinish({ rec, hub, registered, link, answerer = null, notices, stops, log = () => {}, goodbyeMs = GOODBYE_MS, filingMs = FILING_MS }) {
  const tryTo = async (what, f) => {
    try {
      await f();
    } catch (e) {
      log(`could not ${what}: ${messageOf(e)}`);
    }
  };
  const hangUp = async (reason) => {
    // before leaving, not after: once the bot is out of the channel another recorder may start, and a nickname put back after
    // that would undo the other one's "Recording"
    let timer;
    const late = new Promise((r) => (timer = setTimeout(r, goodbyeMs)));
    await Promise.race([tryTo("say that the recording stopped", () => notices.stop(reason)), late]);
    clearTimeout(timer);
    await tryTo("leave the voice channel", () => link.leave());
  };
  const run = async (reason) => {
    // first, and not waited for: the bot goes quiet at once, and reading the backlog wakes nothing (#635)
    void tryTo("stop answering", () => answerer?.close());
    log(`stopping (${reason}); reading what is left...`);
    rec.closing(); // who arrives from now on was not on the call
    // nothing new is heard from here on; what is being said now still goes into the notes
    const flushed = tryTo("take in the last words", () => link.flush());
    const hungUp = flushed.then(() => hangUp(reason));
    // the code closes before whisper starts, so a tester's game stops sending state and video while the notes are made
    const outcome = await closeThenStop(hub, rec.o.id, registered, async () => {
      await flushed;
      let timer;
      const late = new Promise((r) => (timer = setTimeout(r, filingMs)));
      await Promise.race([tryTo("wait for a ticket being filed", () => answerer?.settled?.()), late]);
      clearTimeout(timer);
      return rec.stop(reason);
    }).catch((e) => ({ error: messageOf(e) }));
    for (const s of stops) s(); // only now: a 🚫 while Whisper was still reading counted
    await hungUp; // the link comes after the stop notice
    await tryTo("post how the notes went", () => notices.notes(outcome));
    await tryTo("free the voice decoders", () => link.free());
    return outcome;
  };
  let finishing = null;
  return (reason) => (finishing ??= run(reason));
}
