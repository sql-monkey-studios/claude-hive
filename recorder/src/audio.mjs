// Pure audio helpers for the call recorder: Discord hands over 48 kHz stereo signed 16-bit PCM (after Opus decoding);
// Whisper wants 16 kHz mono. No Discord, no files: everything here is testable offline.

export const WHISPER_RATE = 16_000;
/** an utterance shorter than this is a cough or a click, and Whisper invents words for those: it is dropped */
export const MIN_UTTERANCE_MS = 400;
/** an utterance longer than this is cut here (Whisper handles ~30 s windows best, and one segment's text stays short) */
export const MAX_UTTERANCE_MS = 30_000;

/** 48 kHz stereo s16le bytes -> 16 kHz mono samples (the two channels averaged, every three frames averaged) */
export function toMono16k(pcm) {
  const frames = Math.floor(pcm.length / 4);
  const out = new Int16Array(Math.floor(frames / 3));
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (let k = 0; k < 3; k++) {
      const at = (i * 3 + k) * 4;
      sum += pcm.readInt16LE(at) + pcm.readInt16LE(at + 2);
    }
    out[i] = Math.round(sum / 6);
  }
  return out;
}

/** a 16-bit mono PCM WAV file */
export function wavFromSamples(samples, rate = WHISPER_RATE) {
  const data = samples.length * 2;
  const buf = Buffer.alloc(44 + data);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + data, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(data, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], 44 + i * 2);
  return buf;
}

export const msOf = (samples, rate = WHISPER_RATE) => Math.round((samples.length / rate) * 1000);

/** cut samples into pieces of at most maxMs, each with its offset in ms from the start */
export function splitSamples(samples, maxMs = MAX_UTTERANCE_MS, rate = WHISPER_RATE) {
  const size = Math.floor((maxMs / 1000) * rate);
  const parts = [];
  for (let at = 0; at < samples.length; at += size) {
    parts.push({ offsetMs: Math.round((at / rate) * 1000), samples: samples.subarray(at, Math.min(at + size, samples.length)) });
  }
  return parts;
}
