// The wake phrase, "Listen up, Claude" (#635, docs/plans/635-call-bot-answers.md): found in what Whisper wrote, so there is no
// separate listener. Pure text in, text out.

// Whisper's spellings of the name
const NAME = "(?:claude|cloud|clod|claud|clawed)";
// between two words of the phrase: any punctuation and space
const GAP = "[^\\p{L}\\p{N}]+";

// only at the start of the utterance or of a sentence in it, after an optional "okay", "so" or "hey": talking about the phrase
// does not wake the bot
const WAKE = new RegExp(
  `(?:^|[.!?…]["'”’)\\]]*(?=\\s))[^\\p{L}\\p{N}]*(?:(?:okay|ok|so|hey)${GAP})?listen${GAP}up${GAP}${NAME}(?![\\p{L}\\p{N}]|['’]\\p{L})`,
  "iu",
);

/** null, or {question}: what follows the phrase in the utterance, "" when nothing does */
export function findWake(text) {
  const m = WAKE.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length).replace(/^[\s.,!?;:…\-–—'"”’)\]]+/u, "").trim();
  return { question: /[\p{L}\p{N}]/u.test(rest) ? rest : "" };
}

const ANYWHERE = new RegExp(`\\blisten\\W+up\\W+${NAME}\\b[.,!?]?`, "gi");

/** `text` without the phrase, wherever it is: an answer said aloud could wake the bot from a loudspeaker */
export const stripWake = (text) => text.replace(ANYWHERE, "").replace(/\s+/g, " ").trim();
