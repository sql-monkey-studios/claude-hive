// The utterances being spoken right now. A recording that stops ends them all and waits for their audio (a decoder may still be
// loading), so the last words reach the notes. The wait is bounded: nothing here may keep the call from being sent.

export function openUtterances({ waitMs = 5_000, timers = { setTimeout, clearTimeout } } = {}) {
  const open = new Set(); // {end, done}
  return {
    /** end(): stop listening and close the utterance. Returns finished(), to call once its audio has been handed on. */
    add(end) {
      let resolve;
      const u = { end, done: new Promise((r) => (resolve = r)) };
      open.add(u);
      return () => {
        open.delete(u);
        resolve();
      };
    },

    /** end every open utterance, then wait until each has finished (or waitMs) */
    async end() {
      const all = [...open];
      for (const u of all) {
        try {
          u.end();
        } catch {
          /* one that cannot be closed is left to the wait */
        }
      }
      let timer;
      const late = new Promise((r) => (timer = timers.setTimeout(r, waitMs)));
      await Promise.race([Promise.all(all.map((u) => u.done)), late]);
      timers.clearTimeout(timer);
    },
  };
}

/**
 * One person's decoded audio, handed on as onStretch({pcm, startAt, endAt}) at flush() or once maxBytes are in. Both times are
 * the wall clock's: endAt is when the last packet arrived, which the length of the audio cannot say, as it leaves out pauses.
 */
export function gatherSpeech({ maxBytes, onStretch, now = Date.now }) {
  let chunks = [];
  let bytes = 0;
  let startAt = now();
  let endAt = startAt;
  const flush = () => {
    if (!bytes) return;
    const pcm = Buffer.concat(chunks, bytes);
    // a decoder that lags can hand audio over after the stretch before it was cut: its packets are older than that cut
    const u = { pcm, startAt: Math.min(startAt, endAt), endAt };
    chunks = [];
    bytes = 0;
    startAt = now();
    onStretch(u);
  };
  return {
    /** a packet arrived (said before it is decoded, which can take a while) */
    packet() {
      endAt = now();
    },
    add(pcm) {
      chunks.push(pcm);
      bytes += pcm.length;
      if (bytes >= maxBytes) flush();
    },
    flush,
  };
}
