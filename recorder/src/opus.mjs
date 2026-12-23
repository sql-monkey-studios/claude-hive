// Opus decoding for the recorder, one isolated decoder per speaker. opusscript kept every decoder in one shared WASM heap and
// wrote its PCM outside the buffer it had reserved, so three people talking at once corrupted each other's decoders and the
// whole recorder died. opus-decoder gives each decoder its own heap; here a decoder that still breaks is replaced, and a
// packet that cannot be decoded is skipped, so no packet can end a recording. No decoder at all is different: check() fails
// the start, because that recording would hear nothing.

/** packets held for a speaker whose decoder is still loading (10 s of 20 ms packets) */
const MAX_WAITING = 500;

/** Float32 channels -> 48 kHz stereo s16le bytes, what audio.mjs takes */
export function toStereo16(channels, frames) {
  const left = channels[0];
  const right = channels[1] ?? left;
  const out = Buffer.alloc(frames * 4);
  const s16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  for (let i = 0; i < frames; i++) {
    out.writeInt16LE(s16(left[i]), i * 4);
    out.writeInt16LE(s16(right[i]), i * 4 + 2);
  }
  return out;
}

/** a ready decoder: decode(packet) -> 48 kHz stereo s16le (throws on a packet it cannot read), free() */
export async function createOpusDecoder() {
  const { OpusDecoder } = await import("opus-decoder");
  const d = new OpusDecoder({ sampleRate: 48000, channels: 2 });
  await d.ready;
  return {
    decode(packet) {
      const r = d.decodeFrame(packet);
      if (r.errors?.length) throw new Error(r.errors[0].message ?? "unreadable packet");
      return toStereo16(r.channelData, r.samplesDecoded);
    },
    free: () => d.free(),
  };
}

export function makeDecoders({ create = createOpusDecoder, log = () => {} } = {}) {
  const slots = new Map(); // userId -> { decoder, ready }
  const said = new Set();
  // our own log says each kind of failure once (opus-decoder prints every libopus error to the console by itself)
  const failed = (what, e) => {
    if (said.has(what)) return;
    said.add(what);
    log(`${what} (${e instanceof Error ? e.message : e}); the recorder says this only once`);
  };
  const load = (userId) => {
    const slot = { decoder: null };
    slot.ready = Promise.resolve()
      .then(create)
      .then((d) => void (slot.decoder = d))
      .catch((e) => {
        failed("could not load a voice decoder", e);
        if (slots.get(userId) === slot) slots.delete(userId); // their next utterance tries again
      });
    slots.set(userId, slot);
    return slot;
  };
  const free = (slot) => {
    try {
      slot.decoder?.free();
    } catch {
      /* a broken decoder: its memory goes with it */
    }
  };

  return {
    /** before joining: rejects when no decoder can be made (opus-decoder not installed, say) */
    async check() {
      try {
        (await create()).free();
      } catch (e) {
        const why = e instanceof Error ? e.message : e;
        throw new Error(`the voice decoder could not be loaded, so nothing would be heard (run \`npm install\` in recorder/): ${why}`);
      }
    },

    /** load decoders for the people already in the channel, so their first words need no wait */
    warm: (userIds) => Promise.all(userIds.map((id) => (slots.get(id) ?? load(id)).ready)),

    /** one utterance: push(packet) gives onPcm the audio; close(done) runs done once everything pushed is decoded */
    open(userId, onPcm) {
      let slot = slots.get(userId) ?? load(userId);
      let waiting = [];
      let hooked = null; // the loading slot this utterance already waits for
      const decode = (packet) => {
        let pcm;
        try {
          pcm = slot.decoder.decode(packet);
        } catch (e) {
          failed("could not decode a voice packet", e);
          if (e instanceof WebAssembly.RuntimeError) {
            // the decoder itself broke: a fresh one takes over from the next packet
            slot.broken = true;
            free(slot);
            slot = load(userId);
          }
          return;
        }
        if (pcm.length) onPcm(pcm);
      };
      const drain = () => {
        // another utterance of theirs may have found the decoder broken: use its replacement
        if (slot.broken) slot = slots.get(userId) ?? load(userId);
        while (waiting.length && slot.decoder && !slot.broken) decode(waiting.shift());
      };
      return {
        push(packet) {
          if (waiting.length < MAX_WAITING) waiting.push(packet);
          drain();
          if (!waiting.length || hooked === slot) return;
          hooked = slot;
          void slot.ready.then(drain);
        },
        close(done) {
          drain();
          if (!waiting.length) return done();
          // a decoder is still loading (a late joiner's, or the replacement for one that broke): the rest waits for it
          const loading = slot;
          void loading.ready.then(() => {
            if (loading.decoder) return this.close(done);
            waiting = []; // it would not load: what is left cannot be heard
            done();
          });
        },
      };
    },

    free() {
      for (const s of slots.values()) free(s);
      slots.clear();
    },
  };
}
