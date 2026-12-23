import { test } from "node:test";
import assert from "node:assert/strict";
import { callId, CAP_MS, EMPTY_MS, RECENT_MS, Recording } from "../src/session.mjs";
import { HubError, closeThenStop, retryable } from "../src/hub.mjs";

/** a clock and timers the test drives by hand */
function fakeTime(start = Date.parse("2026-12-11T20:00:00Z")) {
  let now = start;
  let nextId = 1;
  const pending = new Map();
  return {
    now: () => now,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].f();
      }
      now = target;
    },
    timers: {
      setTimeout: (f, ms) => {
        const id = nextId++;
        pending.set(id, { at: now + ms, f });
        return id;
      },
      clearTimeout: (id) => pending.delete(id),
    },
    count: () => pending.size,
  };
}

const speech = (ms) => new Int16Array((16000 * ms) / 1000).fill(100);

function setup(extra = {}) {
  const t = fakeTime();
  const calls = { hub: [], optouts: [], saved: [], auto: [], closed: [] };
  const hub = {
    postCall: async (p) => {
      calls.hub.push(p);
      if (extra.postError) throw extra.postError;
      return { issue: "o/r#9", url: "https://github.com/o/r/issues/9" };
    },
    closeLive: async (id) => void calls.closed.push(id),
    setOptout: async (u, out) => {
      calls.optouts.push([u, out]);
      if (extra.optoutError) throw extra.optoutError;
    },
  };
  const rec = new Recording({
    id: "call-1",
    channel: "dev call",
    startedBy: extra.startedBy ?? "Ann",
    transcribe: extra.transcribe ?? (async (s) => `said ${s.length}`),
    hub,
    optouts: extra.optouts ?? [],
    save: async (p) => (calls.saved.push(p), "/tmp/call-1.json"),
    retryable,
    now: t.now,
    timers: t.timers,
    onAutoStop: (r) => calls.auto.push(r),
  });
  return { t, rec, calls };
}

test("utterances become segments in ms from the start of the call, in order, and the payload matches the hub's POST /calls", async () => {
  const { t, rec, calls } = setup();
  rec.start([{ id: "1", name: "Ann" }, { id: "2", name: "Bob" }]);
  t.advance(5_000);
  rec.utterance({ userId: "2", name: "Bob", startAt: t.now() + 2_000, samples: speech(1500) });
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(1000) });
  t.advance(10_000);
  const r = await rec.stop("command");
  assert.equal(r.url, "https://github.com/o/r/issues/9");
  const p = calls.hub[0];
  assert.equal(p.id, "call-1");
  assert.equal(p.channel, "dev call");
  assert.equal(p.startedBy, "Ann");
  assert.equal(p.stopReason, "command");
  assert.equal(p.startedAt, "2026-12-11T20:00:00.000Z");
  assert.equal(p.endedAt, "2026-12-11T20:00:15.000Z");
  assert.deepEqual(p.participants.sort(), ["Ann", "Bob"]);
  assert.deepEqual(p.segments, [
    { speaker: "Ann", start: 5000, end: 6000, text: "said 16000" },
    { speaker: "Bob", start: 7000, end: 8500, text: "said 24000" },
  ]);
  assert.ok(p.segments.every((s) => Object.keys(s).sort().join() === "end,speaker,start,text"));
});

test("a sound shorter than 400 ms is dropped and a 70 s stretch of speech is cut at 30 s", async () => {
  const { t, rec, calls } = setup();
  rec.start([{ id: "1", name: "Ann" }]);
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(300) });
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(70_000) });
  await rec.stop("command");
  assert.deepEqual(calls.hub[0].segments.map((s) => [s.start, s.end]), [[0, 30000], [30000, 60000], [60000, 70000]]);
});

test("people on the opt-out list are never recorded, even if they speak", async () => {
  const { t, rec, calls } = setup({ optouts: ["2"] });
  rec.start([{ id: "1", name: "Ann" }, { id: "2", name: "Bob" }]);
  assert.equal(rec.allowed("2"), false);
  rec.utterance({ userId: "2", name: "Bob", startAt: t.now(), samples: speech(2000) });
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(2000) });
  await rec.stop("command");
  const p = calls.hub[0];
  assert.deepEqual(p.participants, ["Ann"]);
  assert.deepEqual(p.segments.map((s) => s.speaker), ["Ann"]);
});

test("a no-entry reaction mid-call drops what was already recorded from that person, tells the hub, and ignores their next words", async () => {
  const { t, rec, calls } = setup();
  rec.start([{ id: "1", name: "Ann" }, { id: "2", name: "Bob" }]);
  rec.utterance({ userId: "2", name: "Bob", startAt: t.now(), samples: speech(2000) });
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(2000) });
  await rec.queue;
  await rec.optOut("2");
  rec.utterance({ userId: "2", name: "Bob", startAt: t.now(), samples: speech(2000) });
  await rec.stop("command");
  assert.deepEqual(calls.optouts, [["2", true]]);
  assert.deepEqual(calls.hub[0].segments.map((s) => s.speaker), ["Ann"]);
  assert.deepEqual(calls.hub[0].participants, ["Ann"]);
});

test("an opt-out that arrives while an utterance is still being read drops it", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { t, rec, calls } = setup({ transcribe: async () => (await gate, "late words") });
  rec.start([{ id: "1", name: "Ann" }, { id: "2", name: "Bob" }]);
  rec.utterance({ userId: "2", name: "Bob", startAt: t.now(), samples: speech(2000) });
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(2000) });
  const opted = rec.optOut("2");
  release();
  await opted;
  await rec.stop("command");
  assert.deepEqual(calls.hub[0].segments.map((s) => s.speaker), ["Ann"]);
});

test("the hub being unreachable for the opt-out does not stop the opt-out holding for this call", async () => {
  const { t, rec, calls } = setup({ optoutError: new HubError("down", 0) });
  rec.start([{ id: "1", name: "Ann" }, { id: "2", name: "Bob" }]);
  await rec.optOut("2");
  rec.utterance({ userId: "2", name: "Bob", startAt: t.now(), samples: speech(2000) });
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(2000) });
  await rec.stop("command");
  assert.deepEqual(calls.hub[0].segments.map((s) => s.speaker), ["Ann"]);
});

test("auto-stop: two minutes with nobody but bots ends it; someone returning in time cancels it", () => {
  const { t, rec, calls } = setup();
  rec.start([{ id: "1", name: "Ann" }]);
  rec.left("1");
  t.advance(EMPTY_MS - 1_000);
  assert.deepEqual(calls.auto, []);
  rec.present("1", "Ann");
  t.advance(EMPTY_MS * 2);
  assert.deepEqual(calls.auto, []);
  rec.left("1");
  t.advance(EMPTY_MS);
  assert.deepEqual(calls.auto, ["empty"]);
});

test("auto-stop: a recording that starts in an empty channel also ends, and one person leaving of two does not start the clock", () => {
  const a = setup();
  a.rec.start([]);
  a.t.advance(EMPTY_MS);
  assert.deepEqual(a.calls.auto, ["empty"]);
  const b = setup();
  b.rec.start([{ id: "1", name: "Ann" }, { id: "2", name: "Bob" }]);
  b.rec.left("1");
  b.t.advance(EMPTY_MS * 3);
  assert.deepEqual(b.calls.auto, []);
});

test("auto-stop: three hours is the cap", () => {
  const { t, rec, calls } = setup();
  rec.start([{ id: "1", name: "Ann" }]);
  t.advance(CAP_MS - 1);
  assert.deepEqual(calls.auto, []);
  t.advance(1);
  assert.deepEqual(calls.auto, ["cap"]);
});

test("stopping clears the timers, and stop is idempotent (one POST)", async () => {
  const { t, rec, calls } = setup();
  rec.start([{ id: "1", name: "Ann" }]);
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(1000) });
  const [a, b] = await Promise.all([rec.stop("command"), rec.stop("empty")]);
  assert.equal(a, b);
  assert.equal(calls.hub.length, 1);
  assert.equal(t.count(), 0);
  assert.equal(calls.hub[0].stopReason, "command");
});

test("a call with nothing transcribed is not sent", async () => {
  const { t, rec, calls } = setup({ transcribe: async () => "" });
  rec.start([{ id: "1", name: "Ann" }]);
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(1000) });
  const r = await rec.stop("command");
  assert.equal(r.empty, true);
  assert.equal(calls.hub.length, 0);
});

test("one utterance Whisper cannot read is skipped; the rest of the call is still sent", async () => {
  let n = 0;
  const { t, rec, calls } = setup({
    transcribe: async () => {
      if (n++ === 0) throw new Error("boom");
      return "ok";
    },
  });
  rec.start([{ id: "1", name: "Ann" }]);
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(1000) });
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now() + 2000, samples: speech(1000) });
  await rec.stop("command");
  assert.deepEqual(calls.hub[0].segments.map((s) => s.text), ["ok"]);
});

test("an unreachable hub keeps the transcript for the next start; an invalid-call answer does not", async () => {
  const a = setup({ postError: new HubError("the hub could not be reached", 0) });
  a.rec.start([{ id: "1", name: "Ann" }]);
  a.rec.utterance({ userId: "1", name: "Ann", startAt: a.t.now(), samples: speech(1000) });
  const ra = await a.rec.stop("command");
  assert.equal(ra.saved, "/tmp/call-1.json");
  assert.equal(a.calls.saved.length, 1);
  assert.equal(a.calls.saved[0].id, "call-1");

  const b = setup({ postError: new HubError("the hub said 400: bad", 400) });
  b.rec.start([{ id: "1", name: "Ann" }]);
  b.rec.utterance({ userId: "1", name: "Ann", startAt: b.t.now(), samples: speech(1000) });
  const rb = await b.rec.stop("command");
  assert.equal(rb.saved, undefined);
  assert.match(rb.error, /400/);
  assert.equal(b.calls.saved.length, 0);
});

test("call ids fit the hub's pattern and differ between starts", () => {
  const a = callId(Date.parse("2026-12-11T20:00:00Z"), () => 0.1);
  const b = callId(Date.parse("2026-12-11T20:00:00Z"), () => 0.9);
  assert.match(a, /^[A-Za-z0-9_-]{1,64}$/);
  assert.notEqual(a, b);
});

test("the registered call is closed before transcription starts, whatever the stop ends in", async () => {
  const run = async (extra, hear = true) => {
    const s = setup(extra);
    s.rec.start([{ id: "1", name: "Ann" }]);
    if (hear) s.rec.utterance({ userId: "1", name: "Ann", startAt: s.t.now(), samples: speech(1000) });
    await closeThenStop(s.rec.o.hub, s.rec.o.id, true, () => s.rec.stop("command"));
    return s.calls.closed;
  };
  assert.deepEqual(await run({ transcribe: async () => "" }), ["call-1"]);
  assert.deepEqual(await run({}, false), ["call-1"]);
  assert.deepEqual(await run({ postError: new HubError("the hub said 400: bad", 400) }), ["call-1"]);
  assert.deepEqual(await run({ postError: new HubError("the hub could not be reached", 0) }), ["call-1"]);
  assert.deepEqual(await run({}), ["call-1"]); // accepted: closed at stop, not by the post
  // the code is already closed when whisper is called
  const s = setup({ transcribe: async () => { seen.push([...s.calls.closed]); return "hello"; } });
  const seen = [];
  s.rec.start([{ id: "1", name: "Ann" }]);
  s.rec.utterance({ userId: "1", name: "Ann", startAt: s.t.now(), samples: speech(1000) });
  await closeThenStop(s.rec.o.hub, s.rec.o.id, true, () => s.rec.stop("command"));
  assert.deepEqual(seen, [["call-1"]]);
});

test("after the stop, a late arrival is not listed, and an opt-out made while Whisper is still reading counts", async () => {
  let release;
  const held = new Promise((r) => (release = r));
  const { t, rec, calls } = setup({ transcribe: async () => (await held, "words") });
  rec.start([{ id: "1", name: "Ann" }, { id: "2", name: "Bob" }]);
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(1000) });
  rec.utterance({ userId: "2", name: "Bob", startAt: t.now(), samples: speech(1000) });
  rec.closing();
  rec.present("4", "Di"); // arrives while the live code is closing, before rec.stop
  const stopped = rec.stop("command");
  rec.present("3", "Cy");
  await rec.optOut("2");
  release();
  await stopped;
  assert.deepEqual(calls.hub[0].participants, ["Ann"]);
  assert.deepEqual(calls.hub[0].segments.map((s) => s.speaker), ["Ann"]);
});

// Answering out loud (#635): what the recording gives the answerer and takes back from it.

const both = [{ id: "1", name: "Ann" }, { id: "2", name: "Bob" }];

test("onText gets each kept utterance with its real start and end, and is not awaited", async () => {
  const { t, rec } = setup({ transcribe: async () => "the lamp is lit" });
  const heard = [];
  rec.onText = (u) => (heard.push(u), new Promise(() => {})); // never settles: the queue must not wait for it
  rec.start(both);
  t.advance(9_000);
  // one second of samples, but the last packet arrived six seconds after the first: a pause the samples leave out
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now() - 6_000, endAt: t.now(), samples: speech(1000) });
  await rec.queue;
  assert.deepEqual(heard, [{ userId: "1", speaker: "Ann", text: "the lamp is lit", startAt: t.now() - 6_000, endAt: t.now(), duringPlayback: false }]);
});

test("an onText that throws or rejects is logged and the rest of the call is still kept", async () => {
  for (const onText of [() => { throw new Error("boom"); }, async () => { throw new Error("boom"); }]) {
    const { t, rec, calls } = setup({ transcribe: async () => "words" });
    const logs = [];
    rec.log = (m) => logs.push(m);
    rec.onText = onText;
    rec.start(both);
    rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(1000) });
    rec.utterance({ userId: "2", name: "Bob", startAt: t.now() + 2_000, samples: speech(1000) });
    await rec.stop("command");
    assert.equal(calls.hub[0].segments.length, 2);
    assert.ok(logs.some((l) => /boom/.test(l)));
  }
});

test("the bot's own line is in the transcript as Claude bot, and the bot is not a participant", async () => {
  const { t, rec, calls } = setup({ transcribe: async () => "what is left" });
  rec.start(both);
  rec.utterance({ userId: "1", name: "Ann", startAt: t.now(), samples: speech(1000) });
  await rec.queue;
  t.advance(4_000);
  rec.addLine({ text: "Two lamps are left.", tiedIds: ["1"] });
  await rec.stop("command");
  assert.deepEqual(calls.hub[0].segments.at(-1), { speaker: "Claude bot", start: 4000, end: 4000, text: "Two lamps are left." });
  assert.deepEqual(calls.hub[0].participants.sort(), ["Ann", "Bob"]);
});

test("a person whose name reads as Claude bot is recorded as Claude bot (person)", async () => {
  const { t, rec, calls } = setup({ transcribe: async () => "words" });
  rec.start([{ id: "7", name: "claude  BOT!" }, { id: "8", name: "Claude botany" }]);
  rec.utterance({ userId: "7", name: "claude  BOT!", startAt: t.now(), samples: speech(1000) });
  rec.utterance({ userId: "8", name: "Claude botany", startAt: t.now() + 2_000, samples: speech(1000) });
  await rec.stop("command");
  assert.deepEqual(calls.hub[0].participants, ["Claude bot (person)", "Claude botany"]);
  const named = setup({ transcribe: async () => "words", startedBy: "Claude bot" });
  named.rec.start([]);
  named.rec.utterance({ userId: "7", name: "Ann", startAt: named.t.now(), samples: speech(1000) });
  await named.rec.stop("command");
  assert.equal(named.calls.hub[0].startedBy, "Claude bot (person)");
  assert.deepEqual(calls.hub[0].segments.map((s) => s.speaker), ["Claude bot (person)", "Claude botany"]);
});

test("recent lines are the last 5 minutes of what people said: no bot line, nothing from a playback window", async () => {
  const texts = ["old words", "newer words", "talked over the bot"];
  const { t, rec } = setup({ transcribe: async (s) => texts[s[0]] });
  const sayNow = async (id) => {
    rec.utterance({ userId: "1", name: "Ann", startAt: t.now() - 1_000, endAt: t.now(), samples: speech(1000).fill(id) });
    await rec.queue;
  };
  rec.start(both);
  t.advance(2_000);
  await sayNow(0);
  t.advance(RECENT_MS);
  t.advance(1);
  await sayNow(1);
  rec.addLine({ text: "A bot answer.", tiedIds: ["1"] });
  t.advance(10_000);
  const end = rec.playback({ text: "A bot answer.", tiedIds: ["1"] });
  t.advance(1_500);
  await sayNow(2);
  end();
  assert.deepEqual(rec.recentLines(), [{ userId: "1", speaker: "Ann", text: "newer words" }]);
});
