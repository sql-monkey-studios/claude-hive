import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_UTTERANCE_MS, msOf, splitSamples, stereo48kFromWav, toMono16k, wavFromSamples } from "../src/audio.mjs";

const stereo = (frames) => {
  const b = Buffer.alloc(frames.length * 4);
  frames.forEach(([l, r], i) => {
    b.writeInt16LE(l, i * 4);
    b.writeInt16LE(r, i * 4 + 2);
  });
  return b;
};

test("48 kHz stereo becomes 16 kHz mono: channels averaged, three frames to one", () => {
  const out = toMono16k(stereo([[300, 100], [300, 100], [300, 100], [-600, -600], [-600, -600], [-600, -600]]));
  assert.deepEqual([...out], [200, -600]);
});

test("a trailing partial frame group is dropped, not read past the end", () => {
  assert.equal(toMono16k(stereo([[1, 1], [1, 1]])).length, 0);
  assert.equal(toMono16k(Buffer.alloc(0)).length, 0);
});

test("the WAV header is a 16 kHz mono 16-bit PCM file of the right size", () => {
  const w = wavFromSamples(Int16Array.from([1, -2, 3]));
  assert.equal(w.toString("ascii", 0, 4), "RIFF");
  assert.equal(w.toString("ascii", 8, 12), "WAVE");
  assert.equal(w.readUInt16LE(22), 1);
  assert.equal(w.readUInt32LE(24), 16000);
  assert.equal(w.readUInt16LE(34), 16);
  assert.equal(w.readUInt32LE(40), 6);
  assert.equal(w.length, 44 + 6);
  assert.equal(w.readInt16LE(46), -2);
});

test("a long utterance is cut into pieces of at most 30 s with their offsets", () => {
  const samples = new Int16Array(16000 * 70);
  const parts = splitSamples(samples);
  assert.deepEqual(parts.map((p) => p.offsetMs), [0, 30000, 60000]);
  assert.deepEqual(parts.map((p) => msOf(p.samples)), [30000, 30000, 10000]);
  assert.ok(parts.every((p) => msOf(p.samples) <= MAX_UTTERANCE_MS));
  assert.equal(splitSamples(new Int16Array(100)).length, 1);
});

// the bot's voice (#635): whatever WAV the computer's voice writes becomes 48 kHz stereo, what Opus takes
const framesOf = (pcm) => Array.from({ length: pcm.length / 4 }, (_, i) => [pcm.readInt16LE(i * 4), pcm.readInt16LE(i * 4 + 2)]);
/** a WAV file built chunk by chunk */
function wav({ rate, channels = 1, bits = 16, format = 1, samples, before = [], dataSize }) {
  const chunk = (id, body, size = body.length) => {
    const head = Buffer.alloc(8);
    head.write(id, 0, "ascii");
    head.writeUInt32LE(size, 4);
    return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
  };
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(format, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE(rate * channels * 2, 8);
  fmt.writeUInt16LE(channels * 2, 12);
  fmt.writeUInt16LE(bits, 14);
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(v, i * 2));
  const body = Buffer.concat([Buffer.from("WAVE"), chunk("fmt ", fmt), ...before.map((id) => chunk(id, Buffer.alloc(5))), chunk("data", data, dataSize)]);
  return chunk("RIFF", body);
}

test("a mono WAV is resampled to 48 kHz stereo, the same sound on both sides", () => {
  assert.deepEqual(framesOf(stereo48kFromWav(wav({ rate: 24000, samples: [0, 600] }))), [[0, 0], [300, 300], [600, 600], [600, 600]]);
  assert.deepEqual(framesOf(stereo48kFromWav(wav({ rate: 48000, samples: [5, -5] }))), [[5, 5], [-5, -5]]);
});

test("a 48 kHz stereo WAV is taken as it is, whatever chunks come before the sound", () => {
  const out = stereo48kFromWav(wav({ rate: 48000, channels: 2, samples: [1, 2, 3, 4], before: ["JUNK", "FLLR"] }));
  assert.deepEqual(framesOf(out), [[1, 2], [3, 4]]);
});

test("a data size larger than the file is cut to what is there", () => {
  assert.equal(stereo48kFromWav(wav({ rate: 48000, samples: [7, 8], dataSize: 0x7ffff000 })).length, 8);
});

test("what is not a 16-bit PCM WAV is refused", () => {
  assert.throws(() => stereo48kFromWav(Buffer.from("not a wav file at all")), /WAV/);
  assert.throws(() => stereo48kFromWav(wav({ rate: 48000, bits: 8, samples: [1] })), /16-bit/);
  assert.throws(() => stereo48kFromWav(wav({ rate: 48000, format: 3, samples: [1] })), /16-bit/);
});
