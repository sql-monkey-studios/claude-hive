// whisper.cpp on the member's own machine: write the utterance to a temp WAV, run `whisper-cli`, read the text, delete the
// WAV at once (the raw audio never outlives its transcription, and never leaves the machine).
import { execFile as nodeExecFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wavFromSamples } from "./audio.mjs";

/** what Whisper prints for silence and noise: "[BLANK_AUDIO]", "(music)", "*coughs*", "[ Silence ]" */
export function cleanWhisper(out) {
  return out
    .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, " ")
    .replace(/[\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** ended by the Ctrl+C that stops the recording: the signal, or Windows's STATUS_CONTROL_C_EXIT */
const interrupted = (err) => err?.signal === "SIGINT" || err?.code === 0xc000013a;

/**
 * Transcriber over `bin` (whisper-cli) and a model file. `exec` and `fs` are injectable so tests need no Whisper.
 * Returns an async `(samples) => text` (an empty string when there was nothing to say).
 */
export function makeTranscriber({ bin = "whisper-cli", model, exec = nodeExecFile, fs = { mkdtemp, rm, writeFile }, dir = tmpdir(), lang = "en" }) {
  if (!model) throw new Error("no Whisper model file configured (whisperModel)");
  return async function transcribe(samples) {
    const work = await fs.mkdtemp(join(dir, "hive-rec-"));
    const wav = join(work, "u.wav");
    try {
      await fs.writeFile(wav, wavFromSamples(samples));
      const run = () =>
        new Promise((resolve, reject) => {
          // an argument list, never a shell line: nothing in a path or a model name can be run
          exec(bin, ["-m", model, "-f", wav, "-l", lang, "-nt", "-np"], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(String(out))));
        });
      const stdout = await run().catch((e) => {
        if (!interrupted(e)) throw e;
        return run(); // once
      });
      return cleanWhisper(stdout);
    } finally {
      await fs.rm(work, { recursive: true, force: true });
    }
  };
}
