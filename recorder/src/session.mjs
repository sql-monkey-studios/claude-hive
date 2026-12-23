// One recording: who is in the channel, who opted out, the utterances Whisper has read, the auto-stop timers, and the call as
// the hub's POST /calls wants it. No Discord and no Whisper in here: both are handed in, so the whole thing runs offline in tests.
import { MAX_UTTERANCE_MS, MIN_UTTERANCE_MS, msOf, splitSamples } from "./audio.mjs";

/** nobody but bots in the channel for this long ends the recording */
export const EMPTY_MS = 2 * 60_000;
/** the longest recording (the hub accepts a call of at most 4 hours) */
export const CAP_MS = 3 * 60 * 60_000;
/** the hub's cap on one segment's text */
const MAX_TEXT = 2_000;

// Answering out loud (#635, docs/plans/635-call-bot-answers.md): the recording knows when the bot made a sound, so it can tell the
// bot's echo from what people said. The answerer (answer.mjs) holds the rules about when to speak.
/** how far back the lines sent with a question go */
export const RECENT_MS = 5 * 60_000;
/** the speaker of the bot's own lines */
export const BOT_NAME = "Claude bot";
/** a line kept from the time the bot was speaking starts with this; the hub proposes nothing from such lines */
export const WINDOW_MARK = "(while the bot spoke) ";
/** how long after a sound it can still come back through someone's loudspeakers */
const ECHO_TAIL_MS = 2_000;
/** an utterance of this many words or more, this share of them among the words played, is the bot's own voice heard back */
const ECHO_MIN_WORDS = 4;
const ECHO_SHARE = 0.8;

const wordsOf = (text) => text.normalize("NFKC").toLowerCase().replace(/['’]/g, "").match(/[\p{L}\p{N}]+/gu) ?? [];

function isEcho(text, played) {
  const said = wordsOf(text);
  if (said.length < ECHO_MIN_WORDS) return false;
  const left = new Map();
  for (const w of wordsOf(played)) left.set(w, (left.get(w) ?? 0) + 1);
  let shared = 0;
  for (const w of said) {
    if (!left.get(w)) continue;
    left.set(w, left.get(w) - 1);
    shared++;
  }
  return shared >= said.length * ECHO_SHARE;
}

/** a person's name as it is recorded: the bot's label is the bot's, also after the hub's cleanName cleanup and ignoring case */
function personName(name) {
  const clean = name.normalize("NFKC").replace(/[^\p{L}\p{N} ._'-]/gu, "").replace(/\s+/g, " ").trim();
  return clean.toLowerCase() === BOT_NAME.toLowerCase() ? `${BOT_NAME} (person)` : name;
}

export class Recording {
  /**
   * @param o.id            the call id the hub files idempotently on ([A-Za-z0-9_-]{1,64})
   * @param o.channel       the voice channel's name
   * @param o.startedBy     the member who started the recorder, by name
   * @param o.transcribe    async (samples) => text
   * @param o.hub           { postCall(payload), setOptout(user, out) }
   * @param o.optouts       Set of Discord user ids who opted out (the hub's list at start)
   * @param o.onAutoStop    (reason) => void, called when a timer ends the recording; the caller then runs stop()
   * @param o.save          async (payload) => file: keeps a call the hub could not take
   * @param o.retryable     (error) => boolean: whether a failed send is worth keeping
   * @param o.onText        ({userId, speaker, text, startAt, endAt, duringPlayback}) => any, for each utterance kept; it may
   *                        also be set later as `onText`. Times are epoch ms on the wall clock. Not awaited.
   */
  constructor(o) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.timers = o.timers ?? { setTimeout, clearTimeout };
    this.log = o.log ?? (() => {});
    this.optouts = new Set(o.optouts ?? []);
    this.humans = new Set();
    this.participants = new Map(); // userId -> name, only people being recorded
    // {userId, speaker, start, end, text, at: epoch ms it ended}; the bot's lines have bot, lines from a playback window have
    // marked; both have tied: the user ids an opt-out of which also drops the line
    this.segments = [];
    this.windows = []; // the bot's sounds: {text, tiedIds, from, to} in epoch ms
    this.onText = o.onText ?? null;
    this.queue = Promise.resolve();
    this.startedAt = 0;
    this.stopping = null;
  }

  start(humansNow = []) {
    this.startedAt = this.now();
    this.capTimer = this.timers.setTimeout(() => this.#auto("cap"), CAP_MS);
    for (const h of humansNow) this.present(h.id, h.name);
    if (!this.humans.size) this.#armEmpty();
  }

  allowed(userId) {
    return !this.optouts.has(userId);
  }

  /** a person (not a bot) is in the channel */
  present(userId, name) {
    if (this.closed || this.stopping) return; // arriving after the stop is not part of the call
    this.humans.add(userId);
    this.#clearEmpty();
    if (this.allowed(userId)) this.participants.set(userId, personName(name));
  }

  /** the stop has begun: what is still being said is kept, newcomers are not listed */
  closing() {
    this.closed = true;
  }

  /** a person left; the last one out starts the 2-minute clock */
  left(userId) {
    this.humans.delete(userId);
    if (!this.humans.size && !this.stopping) this.#armEmpty();
  }

  /**
   * an utterance from a person: samples are 16 kHz mono, startAt the epoch ms it began, endAt the epoch ms its last packet
   * arrived (later than startAt + the samples when they paused). Dropped when they opted out.
   */
  utterance({ userId, name, startAt, endAt, samples }) {
    if (this.stopping && this.drained) return;
    if (!this.allowed(userId)) return;
    if (msOf(samples) < MIN_UTTERANCE_MS) return;
    const speaker = personName(name);
    this.participants.set(userId, speaker);
    const base = Math.max(0, startAt - this.startedAt);
    const endedAt = endAt ?? startAt + msOf(samples);
    for (const part of splitSamples(samples, MAX_UTTERANCE_MS)) {
      if (msOf(part.samples) < MIN_UTTERANCE_MS) continue;
      const start = base + part.offsetMs;
      const end = start + msOf(part.samples);
      const from = Math.min(startAt + part.offsetMs, endedAt);
      this.queue = this.queue.then(async () => {
        let text = "";
        try {
          text = await this.o.transcribe(part.samples);
        } catch (e) {
          this.log(`Whisper failed on one utterance, skipped: ${e instanceof Error ? e.message : e}`);
        }
        if (text) this.#keep({ userId, speaker, start, end, text, from, to: endedAt });
      });
    }
  }

  /**
   * the bot is about to make a sound saying `text`, built from what the people in `tiedIds` said. Returns end(), to call when
   * the sound is over: until 2 s after it, what is heard may be the bot's own voice.
   */
  playback({ text = "", tiedIds = [] } = {}) {
    const window = { text, tiedIds: [...tiedIds], from: this.now(), to: Infinity };
    this.windows.push(window);
    return () => {
      if (window.to === Infinity) window.to = this.now();
    };
  }

  /** what people said in the last 5 minutes, oldest first: never the bot's lines, nor any from a playback window */
  recentLines() {
    const since = this.now() - RECENT_MS;
    return this.segments
      .filter((s) => !s.bot && !s.marked && s.at >= since)
      .sort((a, b) => a.start - b.start || a.end - b.end)
      .map(({ userId, speaker, text }) => ({ userId, speaker, text }));
  }

  /** what the bot said out loud; dropped when anyone it was built from (`tiedIds`) opts out, now or later */
  addLine({ text, tiedIds = [] }) {
    if (this.stopping && this.drained) return;
    if (!tiedIds.every((id) => this.allowed(id))) return;
    const at = this.now();
    const start = Math.max(0, at - this.startedAt);
    this.segments.push({ userId: null, bot: true, speaker: BOT_NAME, start, end: start, at, text: text.slice(0, MAX_TEXT), tied: [...tiedIds] });
  }

  /** someone reacted 🚫: nothing more is recorded from them and what was recorded is thrown away. The hub remembers it for every recorder. */
  async optOut(userId) {
    this.optouts.add(userId);
    this.participants.delete(userId);
    this.segments = this.segments.filter((s) => s.userId !== userId && !s.tied?.includes(userId));
    try {
      await this.o.hub.setOptout(userId, true);
    } catch (e) {
      this.log(`could not tell the hub about the opt-out (kept for this call): ${e instanceof Error ? e.message : e}`);
    }
  }

  /** stop (once): read what is queued, build the call and send it. Resolves {payload, url?, issue?, empty?, saved?, error?}. */
  stop(reason) {
    this.stopping ??= this.#finish(reason);
    return this.stopping;
  }

  payload(reason, endedAt = this.now()) {
    const segs = [...this.segments].sort((a, b) => a.start - b.start || a.end - b.end);
    return {
      id: this.o.id,
      channel: this.o.channel,
      startedBy: personName(this.o.startedBy),
      startedAt: new Date(this.startedAt).toISOString(),
      endedAt: new Date(Math.max(endedAt, this.startedAt)).toISOString(),
      stopReason: reason,
      participants: [...new Set([...this.participants.values(), ...segs.filter((s) => !s.bot).map((s) => s.speaker)])],
      segments: segs.map(({ speaker, start, end, text }) => ({ speaker, start, end, text })),
    };
  }

  async #finish(reason) {
    this.#clearEmpty();
    if (this.capTimer) this.timers.clearTimeout(this.capTimer);
    this.capTimer = null;
    const endedAt = this.now();
    await this.queue;
    this.drained = true;
    const payload = this.payload(reason, endedAt);
    if (!payload.segments.length) return { payload, empty: true };
    try {
      const r = await this.o.hub.postCall(payload);
      return { payload, issue: r.issue, url: r.url };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (this.o.retryable?.(e) ?? true) return { payload, error, saved: await this.o.save(payload) };
      return { payload, error };
    }
  }

  /** an utterance Whisper has read: kept, marked or dropped as the bot's echo, then handed to onText */
  #keep({ userId, speaker, start, end, text, from, to }) {
    const over = this.windows.filter((w) => from <= w.to + ECHO_TAIL_MS && to >= w.from);
    if (over.length && isEcho(text, over.map((w) => w.text).join(" "))) {
      this.log(`dropped what ${speaker}'s microphone heard back of the bot's own voice`);
      return;
    }
    const tied = [...new Set(over.flatMap((w) => w.tiedIds))];
    // opted out while it was being read, or talking over an answer built from someone who did: it is not kept
    if (![userId, ...tied].every((id) => this.allowed(id))) return;
    const line = { userId, speaker, start, end, at: to, text: `${over.length ? WINDOW_MARK : ""}${text}`.slice(0, MAX_TEXT) };
    this.segments.push(over.length ? { ...line, marked: true, tied } : line);
    // caught and not awaited: a throw inside the queue would lose the rest of the call
    const failed = (e) => this.log(`could not act on what was said: ${e instanceof Error ? e.message : e}`);
    try {
      this.onText?.({ userId, speaker, text, startAt: from, endAt: to, duringPlayback: over.length > 0 })?.catch?.(failed);
    } catch (e) {
      failed(e);
    }
  }

  #auto(reason) {
    if (!this.stopping) this.o.onAutoStop?.(reason);
  }
  #armEmpty() {
    this.#clearEmpty();
    this.emptyTimer = this.timers.setTimeout(() => this.#auto("empty"), EMPTY_MS);
  }
  #clearEmpty() {
    if (this.emptyTimer) this.timers.clearTimeout(this.emptyTimer);
    this.emptyTimer = null;
  }
}

/** a call id from the clock: sortable, unique per start, within the hub's [A-Za-z0-9_-]{1,64} */
export function callId(now = Date.now(), rand = Math.random) {
  return `call-${new Date(now).toISOString().replace(/[-:.]/g, "").replace("T", "-").slice(0, 15)}-${Math.floor(rand() * 36 ** 4).toString(36).padStart(4, "0")}`;
}

/** why a recording cannot start, or null: the member must be in a voice channel, and the bot is in only one channel per server */
export function startProblem({ channel, busy }) {
  if (!channel) return "you are not in a voice channel on the server: join the call first, then start the recorder";
  if (busy) return `the bot is already in #${busy.name} (another recorder is running): only one recording per server at a time`;
  return null;
}
