import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_UTTERANCE_MS, msOf, splitSamples, toMono16k, wavFromSamples } from "../src/audio.mjs";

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
