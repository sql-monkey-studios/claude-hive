// One recording: who is in the channel, who opted out, the utterances Whisper has read, the auto-stop timers, and the call as
// the hub's POST /calls wants it. No Discord and no Whisper in here: both are handed in, so the whole thing runs offline in tests.
import { MAX_UTTERANCE_MS, MIN_UTTERANCE_MS, msOf, splitSamples } from "./audio.mjs";

/** nobody but bots in the channel for this long ends the recording */
export const EMPTY_MS = 2 * 60_000;
/** the longest recording (the hub accepts a call of at most 4 hours) */
export const CAP_MS = 3 * 60 * 60_000;
/** the hub's cap on one segment's text */
const MAX_TEXT = 2_000;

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
   */
  constructor(o) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.timers = o.timers ?? { setTimeout, clearTimeout };
    this.log = o.log ?? (() => {});
    this.optouts = new Set(o.optouts ?? []);
    this.humans = new Set();
    this.participants = new Map(); // userId -> name, only people being recorded
    this.segments = []; // {userId, speaker, start, end, text}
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
    if (this.allowed(userId)) this.participants.set(userId, name);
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

  /** an utterance from a person: samples are 16 kHz mono, startAt the epoch ms it began. Dropped when they opted out. */
  utterance({ userId, name, startAt, samples }) {
    if (this.stopping && this.drained) return;
    if (!this.allowed(userId)) return;
    if (msOf(samples) < MIN_UTTERANCE_MS) return;
    this.participants.set(userId, name);
    const base = Math.max(0, startAt - this.startedAt);
    for (const part of splitSamples(samples, MAX_UTTERANCE_MS)) {
      if (msOf(part.samples) < MIN_UTTERANCE_MS) continue;
      const start = base + part.offsetMs;
      const end = start + msOf(part.samples);
      this.queue = this.queue.then(async () => {
        let text = "";
        try {
          text = await this.o.transcribe(part.samples);
        } catch (e) {
          this.log(`Whisper failed on one utterance, skipped: ${e instanceof Error ? e.message : e}`);
        }
        // opted out while it was being read: it is not kept
        if (text && this.allowed(userId)) this.segments.push({ userId, speaker: name, start, end, text: text.slice(0, MAX_TEXT) });
      });
    }
  }

  /** someone reacted 🚫: nothing more is recorded from them and what was recorded is thrown away. The hub remembers it for every recorder. */
  async optOut(userId) {
    this.optouts.add(userId);
    this.participants.delete(userId);
    this.segments = this.segments.filter((s) => s.userId !== userId);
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
      startedBy: this.o.startedBy,
      startedAt: new Date(this.startedAt).toISOString(),
      endedAt: new Date(Math.max(endedAt, this.startedAt)).toISOString(),
      stopReason: reason,
      participants: [...new Set([...this.participants.values(), ...segs.map((s) => s.speaker)])],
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
