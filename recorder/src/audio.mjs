// Pure audio helpers for the call recorder: Discord hands over 48 kHz stereo signed 16-bit PCM (after Opus decoding);
// Whisper wants 16 kHz mono. No Discord, no files: everything here is testable offline.

export const WHISPER_RATE = 16_000;
/** what Discord sends and takes */
export const DISCORD_RATE = 48_000;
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

/** the 80-bit float AIFF writes its sample rate in */
function extended(buf, at) {
  const exponent = buf.readUInt16BE(at) & 0x7fff;
  return Number(buf.readBigUInt64BE(at + 2)) * 2 ** (exponent - 16383 - 63);
}

/** a 16-bit PCM AIFF or AIFF-C, which is what macOS's speech synthesizer writes -> the same sound as a WAV */
export function wavFromAiff(aiff) {
  const kind = aiff.length < 12 ? "" : aiff.toString("ascii", 0, 4) + aiff.toString("ascii", 8, 12);
  if (kind !== "FORMAIFF" && kind !== "FORMAIFC") throw new Error("not an AIFF file");
  let comm = null;
  let data = null;
  for (let at = 12; at + 8 <= aiff.length; ) {
    const id = aiff.toString("ascii", at, at + 4);
    const size = aiff.readUInt32BE(at + 4);
    const body = aiff.subarray(at + 8, Math.min(at + 8 + size, aiff.length));
    if (id === "COMM") comm = body;
    else if (id === "SSND") data = body.subarray(8 + body.readUInt32BE(0));
    at += 8 + size + (size % 2);
  }
  if (!comm || comm.length < 18 || !data) throw new Error("not an AIFF file with a format and sound");
  const coding = kind === "FORMAIFC" ? comm.toString("ascii", 18, 22) : "NONE";
  if (comm.readUInt16BE(0) !== 1 || comm.readUInt16BE(6) !== 16 || !["NONE", "twos", "sowt"].includes(coding)) throw new Error("the AIFF is not 16-bit PCM, mono");
  const samples = new Int16Array(Math.floor(data.length / 2));
  for (let i = 0; i < samples.length; i++) samples[i] = coding === "sowt" ? data.readInt16LE(i * 2) : data.readInt16BE(i * 2);
  return wavFromSamples(samples, Math.round(extended(comm, 8)));
}

/** the bot's voice (#635): a 16-bit PCM WAV of any rate, mono or stereo -> 48 kHz stereo s16le bytes, what Opus takes */
export function stereo48kFromWav(wav) {
  if (wav.length < 12 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a WAV file");
  let fmt = null;
  let data = null;
  for (let at = 12; at + 8 <= wav.length; ) {
    const id = wav.toString("ascii", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    // a size larger than the file (a writer that never went back to fill it in) is cut to what is there
    const body = wav.subarray(at + 8, Math.min(at + 8 + size, wav.length));
    if (id === "fmt ") fmt = body;
    else if (id === "data") data = body;
    at += 8 + size + (size % 2);
  }
  if (!fmt || fmt.length < 16 || !data) throw new Error("not a WAV file with a format and sound");
  const format = fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2);
  const rate = fmt.readUInt32LE(4);
  // 0xfffe is the "extensible" header some writers use for plain PCM
  if ((format !== 1 && format !== 0xfffe) || fmt.readUInt16LE(14) !== 16 || (channels !== 1 && channels !== 2) || !rate) throw new Error("the WAV is not 16-bit PCM, mono or stereo");
  const frames = Math.floor(data.length / (2 * channels));
  const out = Buffer.alloc(Math.floor((frames * DISCORD_RATE) / rate) * 4);
  for (let i = 0; i < out.length / 4; i++) {
    const pos = (i * rate) / DISCORD_RATE;
    const a = Math.floor(pos);
    const b = Math.min(a + 1, frames - 1);
    for (let side = 0; side < 2; side++) {
      const c = Math.min(side, channels - 1);
      const from = data.readInt16LE((a * channels + c) * 2);
      const to = data.readInt16LE((b * channels + c) * 2);
      out.writeInt16LE(Math.round(from + (to - from) * (pos - a)), i * 4 + side * 2);
    }
  }
  return out;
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
