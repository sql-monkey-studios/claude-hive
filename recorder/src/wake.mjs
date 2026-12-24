// The wake phrase, "Listen up, Claude" (#635, docs/plans/635-call-bot-answers.md): found in what Whisper wrote, so there is no
// separate listener. Pure text in, text out.

// Whisper's spellings of the name, the right one and its mishearings
const NAME = "(?:claude|cloud|clod|claud|clawed)";
// between two words of the phrase: any punctuation and space
const GAP = "[^\\p{L}\\p{N}]+";
// the same without a sentence end
const PLAIN_GAP = "[^\\p{L}\\p{N}.!?…]+";
// the name said as one calls somebody: a pause after it, or nothing more
const CALLED = "(?=\\s*$|[.,!?;:…]|\\s+[-–—])";

// only at the start of the utterance or of a sentence in it, after an optional "okay", "so" or "hey": talking about the phrase
// does not wake the bot. A mishearing ("cloud saves") and a sentence end before the name ("Listen up. Claude is down") are
// ordinary speech too, so those wake it only when the name is followed by a pause
const WAKE = new RegExp(
  `(?:^|[.!?…]["'”’)\\]]*(?=\\s))[^\\p{L}\\p{N}]*(?:(?:okay|ok|so|hey)${GAP})?listen${GAP}up(?:${PLAIN_GAP}claude|${GAP}${NAME}${CALLED})(?![\\p{L}\\p{N}]|['’]\\p{L})`,
  "iu",
);

/** null, or {question}: what follows the phrase in the utterance, "" when nothing does */
export function findWake(text) {
  const m = WAKE.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length).replace(/^[\s.,!?;:…\-–—'"”’)\]]+/u, "").trim();
  return { question: /[\p{L}\p{N}]/u.test(rest) ? rest : "" };
}

const STOP_WORDS = [
  `shut(?:${GAP}the${GAP}\\p{L}+)?${GAP}(?:up|it)`,
  `stop(?:${GAP}(?:it|that|talking|speaking|answering))?`,
  `(?:be${GAP})?quiet(?:${GAP}down)?`,
  `(?:that(?:['’]?s|${GAP}is)${GAP})?enough`,
  `never${GAP}mind|nevermind`,
  `cancel(?:${GAP}that)?`,
  `zip${GAP}it|hush|silence`,
].join("|");
// the command is all there is, or a pause follows it: "stop the timer from resetting, how?" is a question
const STOP = new RegExp(
  `^[^\\p{L}\\p{N}]*(?:(?:okay|ok|hey|no|just|please|now|(?:can|could|would|will)${GAP}you)${GAP})*(?:${STOP_WORDS})(?:${GAP}(?:now|please|already|claude))*(?=\\s*$|[.,!?;:…]|\\s+[-–—])`,
  "iu",
);

/** whether what follows the phrase tells the bot to be quiet: "shut up", "stop", "never mind" */
export const isStop = (question) => STOP.test(question);

// before a stop the name needs no pause after it: "listen up cloud shut up" is nothing anyone says about a cloud
const BEFORE_STOP = new RegExp(`(?:^|[.!?…]["'”’)\\]]*(?=\\s))[^\\p{L}\\p{N}]*(?:(?:okay|ok|so|hey)${GAP})?listen${GAP}up${GAP}${NAME}(?=${GAP})`, "iu");

/** whether the utterance is the phrase and then a stop */
export function findStop(text) {
  const m = BEFORE_STOP.exec(text);
  return m !== null && isStop(text.slice(m.index + m[0].length));
}

const ANYWHERE = new RegExp(`\\blisten\\W+up\\W+${NAME}\\b[.,!?]?`, "gi");

/** `text` without the phrase, wherever it is: an answer said aloud could wake the bot from a loudspeaker */
export const stripWake = (text) => text.replace(ANYWHERE, "").replace(/\s+/g, " ").trim();
