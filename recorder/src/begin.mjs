// The start of a recording, in the order the consent rule needs: the start notice must be posted BEFORE the bot joins the voice
// channel (a call is never recorded without telling the channel), and a join that fails must not leave a "recording" notice and
// nickname behind. So is `signal` aborting while starting (an error nobody caught, or Ctrl+C):
// the voice library can throw outside any promise, and the join would then never settle. A failure throws; the caller closes Discord and exits.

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
 * @returns {Promise<{link, stops: Function[]}>} the voice link, and the watchers to stop when the recording ends
 */
export async function beginRecording({ notices, discord, channel, rec, humans, starter, code = null, signal, log = () => {} }) {
  if (signal?.aborted) throw new Error(`the call was not recorded: ${signal.reason?.message ?? signal.reason}`);
  const noticeId = await notices.start(starter, code);
  if (!noticeId) throw new Error(`the start notice could not be posted in #${channel.name} (does the bot have Send Messages there?), so the call was not recorded`);
  rec.start(humans);
  const stops = [];
  stops.push(discord.watchOptOut(noticeId, (id) => void rec.optOut(id).then(() => log("someone opted out; what was recorded from them is dropped"))));
  stops.push(discord.watchPresence(channel, (e) => (e.joined ? rec.present(e.id, e.name) : rec.left(e.id))));
  try {
    signal?.throwIfAborted();
    const aborted = new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    // an aborted start also reaches the join itself (it must leave the channel at once) and keeps nothing more
    const join = discord.join(channel, {
      allowed: (id) => !signal?.aborted && rec.allowed(id),
      onUtterance: (u) => void (signal?.aborted || rec.utterance(u)),
      signal,
    });
    const link = await Promise.race([join, aborted]);
    return { link, stops };
  } catch (e) {
    for (const s of stops) s();
    await notices.stop("failed", {}); // says the recording did not start, and puts the nickname back
    throw new Error(`could not join the voice channel: ${e instanceof Error ? e.message : e}`);
  }
}
