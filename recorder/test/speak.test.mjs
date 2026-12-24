// The bot's voice (#635): the computer's own speech program, faked here. The sentences are invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { wavFromSamples } from "../src/audio.mjs";
import { makeKeptSpeaker, makeSpeaker } from "../src/speak.mjs";

/** a file system and a speech program that only remember */
function fake({ fails } = {}) {
  const files = new Map();
  const removed = [];
  const runs = [];
  const fs = {
    mkdtemp: async (prefix) => `${prefix}x1`,
    writeFile: async (path, data) => void files.set(path, data),
    readFile: async (path) => {
      if (!files.has(path)) throw new Error("ENOENT");
      return files.get(path);
    },
    rm: async (path) => void removed.push(path),
  };
  const exec = (bin, args, opts, cb) => {
    const textFile = opts.env?.HIVE_SAY_IN ?? args[args.indexOf("-f") + 1];
    const wavFile = opts.env?.HIVE_SAY_OUT ?? args[args.indexOf(bin === "say" ? "-o" : "-w") + 1];
    runs.push({ bin, args, opts, textFile, wavFile, text: files.get(textFile) });
    if (fails) return cb(Object.assign(new Error(fails), { code: "ENOENT" }));
    files.set(wavFile, wavFromSamples(Int16Array.from([100, 100]), 48000));
    cb(null, "");
  };
  return { fs, exec, files, removed, runs };
}

const SAID = `Two lamps; "one" is $(broken) & dark.`;

for (const [platform, program] of [["darwin", "say"], ["win32", "powershell.exe"], ["linux", "espeak-ng"]]) {
  test(`${platform}: ${program} reads the text from a temp file, never from an argument, and the folder is removed`, async () => {
    const f = fake();
    const speak = makeSpeaker({ platform, exec: f.exec, fs: f.fs });
    const pcm = await speak(SAID);
    assert.equal(pcm.length, 8); // two mono samples, now stereo
    const [run] = f.runs;
    assert.equal(run.bin, program);
    assert.equal(run.text, SAID);
    assert.doesNotMatch(run.args.join(" "), /lamps|broken/);
    assert.equal(f.removed.length, 1);
    assert.ok(run.textFile.startsWith(f.removed[0]) && run.wavFile.startsWith(f.removed[0]));
    assert.ok(run.opts.timeout > 0);
  });
}

test("macOS is told never to read [[...]] as a command", async () => {
  const f = fake();
  await makeSpeaker({ platform: "darwin", exec: f.exec, fs: f.fs })("Loud [[volm 1]] lamps");
  assert.equal(f.runs[0].text, "Loud volm 1 lamps");
});

test("a speech program that is missing rejects, and the folder is still removed", async () => {
  const f = fake({ fails: "spawn espeak-ng ENOENT" });
  await assert.rejects(makeSpeaker({ platform: "linux", exec: f.exec, fs: f.fs })("One sec."), /ENOENT/);
  assert.equal(f.removed.length, 1);
});

/** a 22 050 Hz AIFF as macOS writes it, with these samples */
function aiff(samples) {
  const comm = Buffer.alloc(26);
  comm.write("COMM");
  comm.writeUInt32BE(18, 4);
  comm.writeUInt16BE(1, 8);
  comm.writeUInt32BE(samples.length, 10);
  comm.writeUInt16BE(16, 14);
  comm.writeUInt16BE(16383 + 14, 16);
  comm.writeBigUInt64BE(BigInt(22_050) << 49n, 18);
  const ssnd = Buffer.alloc(16 + samples.length * 2);
  ssnd.write("SSND");
  ssnd.writeUInt32BE(8 + samples.length * 2, 4);
  samples.forEach((s, i) => ssnd.writeInt16BE(s, 16 + i * 2));
  const head = Buffer.alloc(12);
  head.write("FORM");
  head.writeUInt32BE(4 + comm.length + ssnd.length, 4);
  head.write("AIFF", 8);
  return Buffer.concat([head, comm, ssnd]);
}

function kept({ reply = "ok\n" } = {}) {
  const jobs = [];
  const logs = [];
  let spawned = 0;
  let last;
  const spawn = () => {
    spawned++;
    const c = last = Object.assign(new EventEmitter(), { stdin: new EventEmitter(), stdout: new EventEmitter(), kill: () => (c.killed = true) });
    c.stdin.write = (line) => {
      jobs.push(JSON.parse(line));
      setImmediate(() => (reply === null ? c.emit("close", 1) : c.stdout.emit("data", reply)));
    };
    return c;
  };
  const fs = { mkdtemp: async (p) => `${p}x`, readFile: async () => aiff([100, 100, 100, 100]), rm: async () => {} };
  const voice = makeKeptSpeaker({ fallback: async (t) => Buffer.from(`slow ${t}`), platform: "darwin", spawn, fs, log: (m) => logs.push(m) });
  return { voice, jobs, logs, spawned: () => spawned, die: () => last.emit("close", 1) };
}

test("macOS keeps one synthesizer for every sentence, and never lets it read [[...]] as a command", async () => {
  const k = kept();
  const [a] = await Promise.all([k.voice.speak("Loud [[volm 1]] lamps."), k.voice.speak("Two.")]);
  assert.equal(a.length, 8 * 4); // 4 samples at 22 050 Hz are 8 at 48 000, in stereo
  assert.equal(a.readInt16LE(0), 100);
  assert.deepEqual(k.jobs.map((j) => j.text), ["Loud volm 1 lamps.", "Two."]);
  assert.equal(k.spawned(), 1);
});

test("a synthesizer that ends or refuses hands over to the slower voice for good, and says so once", async () => {
  for (const reply of [null, "failed\n"]) {
    const k = kept({ reply });
    assert.equal(String(await k.voice.speak("One.")), "slow One.");
    assert.equal(String(await k.voice.speak("Two.")), "slow Two.");
    assert.equal(k.jobs.length, 1);
    assert.equal(k.logs.length, 1);
  }
});

test("other systems use the usual voice", async () => {
  const usual = async () => Buffer.from("usual");
  assert.equal(makeKeptSpeaker({ fallback: usual, platform: "win32" }).speak, usual);
});

test("a synthesizer that died between two answers is started again at once, and is not a failure", async () => {
  const k = kept();
  await k.voice.speak("One.");
  k.die();
  assert.equal((await k.voice.speak("Two.")).length, 8 * 4);
  assert.equal(k.spawned(), 2);
  assert.deepEqual(k.logs, []);
});
