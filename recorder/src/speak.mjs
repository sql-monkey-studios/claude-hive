// The bot's voice (#635, docs/plans/635-call-bot-answers.md): the recording computer's own speech program turns text into
// 48 kHz stereo PCM. Free, no account, and no audio leaves the computer. The text goes through a temp file, never an argument
// or a shell line (it is a model's words), and is deleted after.
import { execFile as nodeExecFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stereo48kFromWav } from "./audio.mjs";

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
