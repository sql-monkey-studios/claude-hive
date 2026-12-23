// The bot's voice (#635): the computer's own speech program, faked here. The sentences are invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { wavFromSamples } from "../src/audio.mjs";
import { makeSpeaker } from "../src/speak.mjs";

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
