// The bot's voice (#635, docs/plans/635-call-bot-answers.md): the recording computer's own speech program turns text into
// 48 kHz stereo PCM. Free, no account, and no audio leaves the computer. The text goes through a temp file, never an argument
// or a shell line (it is a model's words), and is deleted after.
import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stereo48kFromWav, wavFromAiff } from "./audio.mjs";

const TIMEOUT_MS = 30_000;

// fixed text with single quotes only: the two file paths reach it through the environment
const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Speech",
  "$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer",
  "$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(48000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)",
  "$voice.SetOutputToWaveFile($env:HIVE_SAY_OUT, $format)",
  "$voice.Speak([System.IO.File]::ReadAllText($env:HIVE_SAY_IN, [System.Text.Encoding]::UTF8))",
  "$voice.Dispose()",
].join("; ");

/** [program, arguments, extra environment] that write what the text file says into the WAV file */
function command(platform, textFile, wavFile) {
  if (platform === "darwin") return ["say", ["-o", wavFile, "--file-format=WAVE", "--data-format=LEI16@48000", "-f", textFile]];
  if (platform === "win32") return ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT], { HIVE_SAY_IN: textFile, HIVE_SAY_OUT: wavFile }];
  return ["espeak-ng", ["-w", wavFile, "-f", textFile]];
}

/** an async `(text) => PCM`; `platform`, `exec` and `fs` are injectable so tests need no voice */
export function makeSpeaker({ platform = process.platform, exec = nodeExecFile, fs = { mkdtemp, readFile, rm, writeFile }, dir = tmpdir() } = {}) {
  return async function speak(text) {
    const work = await fs.mkdtemp(join(dir, "hive-say-"));
    try {
      const textFile = join(work, "say.txt");
      const wavFile = join(work, "say.wav");
      // macOS `say` reads [[...]] as commands
      await fs.writeFile(textFile, platform === "darwin" ? text.replace(/\[\[|\]\]/g, "") : text);
      const [bin, args, env] = command(platform, textFile, wavFile);
      await new Promise((resolve, reject) => {
        exec(bin, args, { timeout: TIMEOUT_MS, windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) }, (err) => (err ? reject(err) : resolve()));
      });
      return stereo48kFromWav(await fs.readFile(wavFile));
    } finally {
      await fs.rm(work, { recursive: true, force: true }).catch(() => {});
    }
  };
}

// macOS: `say` needs about 2 seconds to start, every time. This keeps one synthesizer running instead: the system's own scripting
// host, a fixed script, one JSON line in per sentence ({text, file}) and one line back when the file is written
const MAC_SCRIPT = `
ObjC.import("AppKit");
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  const voice = $.NSSpeechSynthesizer.alloc.initWithVoice($());
  const reply = (s) => output.writeData($(s + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
  let buffer = "";
  for (;;) {
    const data = input.availableData;
    if (data.length == 0) return;
    buffer += $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
    for (let i; (i = buffer.indexOf("\\n")) >= 0; ) {
      const job = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      const ok = voice.startSpeakingStringToURL($(job.text), $.NSURL.fileURLWithPath($(job.file)));
      while (ok && voice.speaking) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.01));
      reply(ok ? "ok" : "failed");
    }
  }
}`;
/** a sentence takes about a second; past this it is stuck. Half of what the start allows for the cue (begin.mjs), so that `say` can still make it */
const MAC_MS = 5_000;

/**
 * `speak` as makeSpeaker's, faster on macOS. Anything that goes wrong with the kept synthesizer is logged and that sentence, and
 * all later ones, are made by `fallback` (makeSpeaker's). `close()` ends it; it also ends by itself when the recorder does.
 */
export function makeKeptSpeaker({ fallback, platform = process.platform, spawn = nodeSpawn, fs = { mkdtemp, readFile, rm }, dir = tmpdir(), timeoutMs = MAC_MS, log = () => {} }) {
  if (platform !== "darwin") return { speak: fallback, close() {} };
  let child = null;
  let broken = false;
  let closed = false;
  let waiting = null; // {resolve, reject} of the sentence being made
  let queue = Promise.resolve();

  function open() {
    const mine = spawn("osascript", ["-l", "JavaScript", "-e", MAC_SCRIPT], { stdio: ["pipe", "pipe", "ignore"] });
    child = mine;
    const gone = (e) => {
      if (child !== mine) return;
      child = null; // when it died idle, the next sentence starts another
      waiting?.reject(e instanceof Error ? e : new Error("the synthesizer ended"));
    };
    child.on("error", gone);
    child.on("close", gone);
    child.stdin.on("error", gone);
    child.stdout.on("data", (d) => (String(d).startsWith("ok") ? waiting?.resolve() : waiting?.reject(new Error("the synthesizer refused the text"))));
  }

  async function make(text) {
    const work = await fs.mkdtemp(join(dir, "hive-voice-"));
    let timer;
    try {
      const file = join(work, "say.aiff");
      await new Promise((resolve, reject) => {
        waiting = { resolve, reject };
        timer = setTimeout(() => reject(new Error("the synthesizer is stuck")), timeoutMs);
        if (!child) open();
        child.stdin.write(`${JSON.stringify({ text: text.replace(/\[\[|\]\]/g, ""), file })}\n`);
      });
      return stereo48kFromWav(wavFromAiff(await fs.readFile(file)));
    } finally {
      clearTimeout(timer);
      waiting = null;
      await fs.rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    speak(text) {
      const made = queue.then(async () => {
        if (broken || closed) return fallback(text);
        try {
          return await make(text);
        } catch (e) {
          if (!closed) log(`the fast voice failed, so answers are read by the slower one from now on: ${e instanceof Error ? e.message : e}`);
          broken = true;
          child?.kill();
          return fallback(text);
        }
      });
      queue = made.catch(() => {});
      return made;
    },
    close() {
      closed = true;
      child?.kill();
    },
  };
}
