// When the bot speaks (#635): the real Recording and the real answerer together; only the player, the ask, the voice and the
// transcriber are faked, and the clock is driven by hand. All the words here are invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APOLOGY, CUE, FILED, makeAnswerer } from "../src/answer.mjs";
import { HubError } from "../src/hub.mjs";
import { Recording } from "../src/session.mjs";

const ANN = ["1", "Ann"];
const BOB = ["2", "Bob"];
const CY = ["3", "Cy"];
const WINDOW = "(while the bot spoke) ";
const tick = () => new Promise((r) => setImmediate(r));
const later = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};

function setup({ speak, playError, cue } = {}) {
  let now = Date.parse("2026-12-23T20:00:00Z");
  const logs = [];
  const asks = [];
  const signals = [];
  const filings = [];
  const plays = []; // {words, done: {resolve, reject}}
  const spoken = [];
  const texts = [];
  let stops = 0;
  let sent = null;
  const rec = new Recording({
    id: "call-1",
    channel: "dev call",
    startedBy: "Ann",
    transcribe: async (s) => {
      const t = texts[s[0]];
      await t.gate;
      return t.text;
    },
    hub: { postCall: async (p) => ((sent = p), { issue: "o/r#1", url: "https://x/1" }), setOptout: async () => {} },
    now: () => now,
    timers: { setTimeout: () => 1, clearTimeout: () => {} },
    log: (m) => logs.push(m),
  });
  // the fake voice: the "sound" is the words themselves
  const voice = async (text) => (spoken.push(text), speak ? speak(text) : Buffer.from(text));
  const player = {
    play: (pcm) => {
      const done = later();
      plays.push({ words: pcm.toString(), done });
      if (playError) done.reject(playError);
      return done.promise;
    },
    stop: () => {
      stops++;
      plays.at(-1).done.resolve();
    },
  };
  const answerer = makeAnswerer({
    ask: (q, from) => {
      const answer = later();
      signals.push(from.signal);
      filings.push(from.filing);
      asks.push({ ...q, answer });
      return answer.promise;
    },
    speak: voice,
    player,
    cue,
    lines: () => rec.recentLines(),
    addLine: (l) => rec.addLine(l),
    playback: (p) => rec.playback(p),
    now: () => now,
    log: (m) => logs.push(m),
  });
  const runs = [];
  rec.onText = (u) => void runs.push(answerer.heard(u));
  rec.start([ANN, BOB, CY].map(([id, name]) => ({ id, name })));

  const h = {
    rec,
    answerer,
    asks,
    signals,
    filings,
    plays,
    spoken,
    logs,
    runs,
    pass: (ms) => (now += ms),
    now: () => now,
    stops: () => stops,
    /**
     * someone says `text`: by default it ends now, 1.5 s long. `began` and `ended` are how long ago (ms); `gate` holds Whisper.
     */
    async say([userId, name], text, { began, ended = 0, gate } = {}) {
      h.pass(100);
      const id = texts.push({ text, gate }) - 1;
      const samples = new Int16Array(16_000 * 1.5).fill(id);
      rec.utterance({ userId, name, startAt: now - (began ?? ended + 1_500), endAt: now - ended, samples });
      if (!gate) await rec.queue;
      await tick();
    },
    /** the sound being played ends */
    async played() {
      plays.at(-1).done.resolve();
      await tick();
    },
    async answered(say) {
      asks.at(-1).answer.resolve({ say });
      await tick();
    },
    /** a whole question and answer: cue, hub, answer; then `quiet` ms pass */
    async exchange(who, question, say, quiet = 5_000) {
      await h.say(who, `Listen up, Claude, ${question}`);
      await h.played();
      await h.answered(say);
      await h.played();
      h.pass(quiet);
    },
    words: () => plays.map((p) => p.words),
    async transcript() {
      await rec.stop("command");
      return (sent ?? { segments: [] }).segments.map((s) => `${s.speaker}: ${s.text}`);
    },
    participants: () => sent.participants,
  };
  return h;
}

test("a question after the phrase: a cue, the hub is asked with the recent lines, and the answer is played and kept", async () => {
  const h = setup();
  await h.say(ANN, "The north door sticks.");
  await h.say(BOB, "Listen up, Claude, how many doors are open?");
  assert.deepEqual(h.words(), [CUE]);
  const [{ answer, ...asked }] = h.asks;
  assert.deepEqual(asked, {
    speaker: "Bob",
    question: "how many doors are open?",
    lines: [
      { speaker: "Ann", text: "The north door sticks." },
      { speaker: "Bob", text: "Listen up, Claude, how many doors are open?" },
    ],
  });
  await h.played();
  await h.answered("Listen up, Claude. Two doors are open.");
  assert.deepEqual(h.words(), [CUE, "Two doors are open."]);
  await h.played();
  await h.runs.at(-1);
  assert.deepEqual(await h.transcript(), [
    "Ann: The north door sticks.",
    "Bob: Listen up, Claude, how many doors are open?",
    "Claude bot: Two doors are open.",
  ]);
  assert.ok(!h.participants().includes("Claude bot"));
  assert.equal(h.logs.filter((l) => /question from Bob/.test(l)).length, 1);
});

test("nothing is played without the phrase", async () => {
  const h = setup();
  await h.say(ANN, "Claude, are you there?");
  await h.say(BOB, "Hey Claude.");
  assert.deepEqual(h.words(), []);
  assert.equal(h.asks.length, 0);
});

test("one question at a time: a wake during another is ignored, also when Whisper reads it only afterwards", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, what is first?");
  await h.say(BOB, "Listen up, Claude, what is second?");
  await h.played();
  let release;
  const gate = new Promise((r) => (release = r));
  await h.say(CY, "Listen up, Claude, what is third?", { gate });
  await h.answered("The first thing.");
  await h.played();
  h.pass(3_000);
  release();
  await h.rec.queue;
  await tick();
  assert.equal(h.asks.length, 1);
  assert.deepEqual(h.words(), [CUE, "The first thing."]);
});

test("a wake that ended more than 20 seconds before Whisper read it is dropped, and said so in the log", async () => {
  const h = setup();
  h.pass(60_000);
  await h.say(ANN, "Listen up, Claude, is this late?", { ended: 20_100 });
  assert.equal(h.asks.length, 0);
  assert.deepEqual(h.words(), []);
  assert.ok(h.logs.some((l) => /dropped/.test(l) && /Ann/.test(l)));
  // it is the end of the last packet that counts: a long sentence with pauses, begun long ago, is not late
  await h.say(BOB, "Listen up, Claude, is this late?", { began: 40_000, ended: 19_000 });
  assert.equal(h.asks.length, 1);
});

test("the phrase alone: the same person's next words are the question when they start within 10 seconds", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude.");
  assert.deepEqual(h.words(), []);
  await h.say(BOB, "I think the ramp is fine.");
  await h.say(CY, "Listen up, Claude, can I cut in?");
  assert.equal(h.asks.length, 0);
  h.pass(8_000);
  await h.say(ANN, "Where did the ramp go?", { ended: 0 });
  assert.deepEqual(h.words(), [CUE]);
  assert.equal(h.asks[0].speaker, "Ann");
  assert.equal(h.asks[0].question, "Where did the ramp go?");
});

test("the phrase alone and then nothing for 10 seconds: later words are not a question, and others may ask", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude.");
  h.pass(12_000);
  await h.say(ANN, "Anyway, lunch was good.");
  assert.equal(h.asks.length, 0);
  await h.say(BOB, "Listen up, Claude, what now?");
  assert.equal(h.asks[0].speaker, "Bob");
});

test("never self-woken: a wake while the bot speaks or within 2 seconds after is ignored", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, what is first?");
  await h.played();
  await h.answered("The first thing.");
  await h.say(BOB, "Listen up, Claude, while you talk");
  await h.played();
  h.pass(1_000);
  await h.say(BOB, "Listen up, Claude, right after", { began: 100 });
  assert.equal(h.asks.length, 1);
  h.pass(4_000);
  await h.say(BOB, "Listen up, Claude, much later");
  assert.equal(h.asks.length, 2);
});

test("the bot's echo is dropped from the transcript; a short real reply is kept, marked, and never sent", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, where is the lamp?");
  await h.played();
  await h.answered("The lamp is in the north hall.");
  h.pass(3_000); // the answer is still playing
  await h.say(BOB, "the lamp is in the north hall"); // loudspeakers
  await h.say(CY, "Oh nice, thanks."); // a real reply
  await h.say(CY, "in the hall"); // three words: too few to call an echo
  await h.played();
  assert.ok(h.logs.some((l) => /own voice/.test(l)));
  h.pass(5_000);
  await h.say(ANN, "Listen up, Claude, and the key?");
  assert.deepEqual(h.asks[1].lines.map((l) => l.text), ["Listen up, Claude, where is the lamp?", "Listen up, Claude, and the key?"]);
  assert.deepEqual(await h.transcript(), [
    "Ann: Listen up, Claude, where is the lamp?",
    "Claude bot: The lamp is in the north hall.",
    `Cy: ${WINDOW}Oh nice, thanks.`,
    `Cy: ${WINDOW}in the hall`,
    "Ann: Listen up, Claude, and the key?",
  ]);
});

test("a partial echo is tied to the people the answer was built from and never sent, so no answer is built on another", async () => {
  const h = setup();
  await h.say(ANN, "The west gate is locked.");
  await h.say(BOB, "Listen up, Claude, which gate is locked?");
  await h.played();
  await h.answered("The west gate is locked, Ann said.");
  await h.say(CY, "west gate is locked and then some other noise"); // under 80%: kept
  await h.played();
  h.pass(6 * 60_000); // Ann's and Bob's lines are now older than the window
  await h.exchange(CY, "what is the time?", "I do not know.");
  assert.deepEqual(h.asks[1].lines, [{ speaker: "Cy", text: "Listen up, Claude, what is the time?" }]);
  await h.rec.optOut("1");
  h.answerer.optedOut("1");
  assert.deepEqual(await h.transcript(), [
    "Bob: Listen up, Claude, which gate is locked?",
    "Cy: Listen up, Claude, what is the time?",
    "Claude bot: I do not know.",
  ]);
});

test("an opt-out made while an echo still waits for Whisper: it is not added", async () => {
  const h = setup();
  await h.say(ANN, "The west gate is locked.");
  await h.say(BOB, "Listen up, Claude, which gate is locked?");
  await h.played();
  await h.answered("The west gate.");
  let release;
  const gate = new Promise((r) => (release = r));
  await h.say(CY, "mumbled something over it", { gate });
  await h.played();
  await h.rec.optOut("1");
  h.answerer.optedOut("1");
  release();
  await h.rec.queue;
  assert.deepEqual(await h.transcript(), ["Bob: Listen up, Claude, which gate is locked?"]);
});

test("an echo after a long pause counts: what matters is when its last packet arrived, not where the samples end", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, where is the lamp?");
  await h.played();
  await h.answered("The lamp is in the north hall.");
  await h.played();
  h.pass(500);
  // began before the answer was played, 1.5 s of sound, and the last packet just now
  await h.say(BOB, "the lamp is in the north hall", { began: 9_000 });
  assert.deepEqual(await h.transcript(), ["Ann: Listen up, Claude, where is the lamp?", "Claude bot: The lamp is in the north hall."]);
});

test("the last 5 minutes are sent, trimmed: the question to 500, a line to 400, at most 60 lines and 24 KB", async () => {
  const h = setup();
  await h.say(ANN, "A very old remark.");
  h.pass(5 * 60_000 + 1);
  for (let i = 0; i < 70; i++) await h.say(BOB, `remark ${i}`);
  await h.exchange(ANN, "q".repeat(900), "No.");
  assert.equal(h.asks[0].question.length, 500);
  assert.equal(h.asks[0].lines.length, 60);
  assert.equal(h.asks[0].lines[0].text, "remark 11"); // the newest are kept
  assert.equal(h.asks[0].lines.at(-1).text.length, 400);

  for (let i = 0; i < 70; i++) await h.say(BOB, `${i} ${"é".repeat(400)}`);
  await h.exchange(ANN, "and now?", "No.");
  const lines = h.asks[1].lines;
  assert.ok(Buffer.byteLength(JSON.stringify(lines)) <= 24 * 1024);
  assert.ok(lines.length > 20 && lines.length < 40);
  assert.equal(lines.at(-1).text, "Listen up, Claude, and now?");
});

for (const [who, id] of [["the asker", "2"], ["someone whose line was only context", "1"]]) {
  test(`opt-out by ${who} cancels a pending answer`, async () => {
    const h = setup();
    await h.say(ANN, "The north door sticks.");
    await h.say(BOB, "Listen up, Claude, which door sticks?");
    await h.played();
    await h.rec.optOut(id);
    h.answerer.optedOut(id);
    await h.answered("The north door.");
    await h.runs.at(-1);
    assert.deepEqual(h.words(), [CUE]);
    assert.ok(!(await h.transcript()).some((l) => l.startsWith("Claude bot")));
  });

  test(`opt-out by ${who} stops the answer being spoken and drops it`, async () => {
    const h = setup();
    await h.say(ANN, "The north door sticks.");
    await h.say(BOB, "Listen up, Claude, which door sticks?");
    await h.played();
    await h.answered("The north door.");
    await h.rec.optOut(id);
    h.answerer.optedOut(id);
    await h.runs.at(-1);
    assert.equal(h.stops(), 1);
    assert.ok(!(await h.transcript()).some((l) => l.startsWith("Claude bot")));
  });

  test(`opt-out by ${who} drops an answer already given`, async () => {
    const h = setup();
    await h.say(ANN, "The north door sticks.");
    await h.exchange(BOB, "which door sticks?", "The north door.");
    await h.rec.optOut(id);
    h.answerer.optedOut(id);
    assert.equal(h.stops(), 0);
    assert.ok(!(await h.transcript()).some((l) => l.startsWith("Claude bot")));
  });
}

test("opt-out by someone whose words were not used changes nothing, and an opt-out ends a waiting phrase", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, what is first?");
  await h.played();
  h.answerer.optedOut("3");
  await h.answered("The first thing.");
  assert.equal(h.stops(), 0);
  assert.deepEqual(h.words(), [CUE, "The first thing."]);
  await h.played();
  h.pass(5_000);
  await h.say(BOB, "Listen up, Claude.");
  h.answerer.optedOut("2");
  await h.say(CY, "Listen up, Claude, may I?");
  assert.equal(h.asks.at(-1).speaker, "Cy");
});

test("an answer cut off by an error stays in the notes, and answers are off for the rest of the call", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, what is first?");
  await h.played();
  await h.answered("The first thing.");
  h.plays.at(-1).done.reject(new Error("the player broke"));
  await h.runs.at(-1);
  h.pass(5_000);
  await h.say(ANN, "Listen up, Claude, and second?");
  assert.equal(h.asks.length, 1);
  assert.deepEqual(h.words(), [CUE, "The first thing."]);
  assert.ok(h.logs.some((l) => /the player broke/.test(l)));
  assert.ok((await h.transcript()).includes("Claude bot: The first thing."));
});

test("close: the bot goes quiet at once, the answer it was giving stays in the notes, and nothing wakes it again", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, what is first?");
  await h.played();
  await h.answered("The first thing.");
  h.answerer.close();
  await h.runs.at(-1);
  assert.equal(h.stops(), 1);
  h.pass(5_000);
  await h.say(BOB, "Listen up, Claude, anyone?");
  assert.equal(h.asks.length, 1);
  assert.ok((await h.transcript()).includes("Claude bot: The first thing."));
});

test("close while the hub is still thinking: the answer that arrives is never spoken", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, what is first?");
  await h.played();
  h.answerer.close();
  await h.answered("The first thing.");
  await h.runs.at(-1);
  assert.deepEqual(h.words(), [CUE]);
  assert.deepEqual(h.spoken.filter((s) => s === "The first thing."), []);
});

test("a hub that cannot answer: one fixed sentence, nothing added to the notes, and the next question still works", async () => {
  const h = setup();
  for (const [i, fail] of [(a) => a.reject(new HubError("the hub said 502", 502)), (a) => a.resolve({ say: "" }), (a) => a.resolve(null)].entries()) {
    await h.say(ANN, `Listen up, Claude, try ${i}?`);
    await h.played();
    fail(h.asks.at(-1).answer);
    await tick();
    assert.equal(h.plays.at(-1).words, APOLOGY);
    await h.played();
    h.pass(5_000);
  }
  assert.equal(h.asks.length, 3);
  assert.ok(!(await h.transcript()).some((l) => l.startsWith("Claude bot")));
});

test("a 404 from the hub turns answers off for the rest of the call", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, what is first?");
  await h.played();
  h.asks[0].answer.reject(new HubError("the hub said 404", 404));
  await tick();
  await h.played();
  h.pass(5_000);
  await h.say(ANN, "Listen up, Claude, and second?");
  assert.equal(h.asks.length, 1);
  assert.deepEqual(h.words(), [CUE, APOLOGY]);
});

test("a voice that cannot say the answer: the apology, made at the start, is played instead", async () => {
  const h = setup({
    speak: async (text) => {
      if (text !== CUE && text !== APOLOGY) throw new Error("no voice");
      return Buffer.from(text);
    },
  });
  await h.say(ANN, "Listen up, Claude, what is first?");
  await h.played();
  await h.answered("The first thing.");
  assert.deepEqual(h.words(), [CUE, APOLOGY]);
});

test("the cue is made once: one handed in is played as it is, otherwise the voice makes it at the start", async () => {
  const given = setup({ cue: Buffer.from("ready-made cue") });
  await given.exchange(ANN, "one?", "Yes.");
  await given.exchange(ANN, "two?", "Yes.");
  assert.deepEqual(given.words(), ["ready-made cue", "Yes.", "ready-made cue", "Yes."]);
  assert.ok(!given.spoken.includes(CUE));

  const made = setup();
  await made.exchange(ANN, "one?", "Yes.");
  await made.exchange(ANN, "two?", "Yes.");
  assert.equal(made.spoken.filter((s) => s === CUE).length, 1);
});

test("a player that fails on the cue: nothing else is played and the recording goes on", async () => {
  const h = setup({ playError: new Error("cannot encode") });
  await h.say(ANN, "Listen up, Claude, what is first?");
  await h.answered("The first thing.");
  await h.runs.at(-1);
  assert.deepEqual(h.words(), [CUE]);
  h.pass(4_000);
  await h.say(BOB, "Still recording.");
  assert.ok((await h.transcript()).includes("Bob: Still recording."));
});

test("a longer answer is played sentence by sentence as one answer, and an opt-out in the middle ends it", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, what about the doors?");
  await h.played();
  await h.answered("Two doors are open. The third one sticks. Nobody has the key.");
  assert.deepEqual(h.words(), [CUE, "Two doors are open."]);
  await h.played();
  assert.deepEqual(h.words(), [CUE, "Two doors are open.", "The third one sticks."]);
  h.answerer.optedOut("1");
  await tick();
  assert.equal(h.words().length, 3);
  assert.equal(h.stops(), 1);
});

test("a voice that fails after the first sentence ends the answer there, and the bot can be asked again", async () => {
  const h = setup({ speak: async (t) => { if (t.startsWith("The third")) throw new Error("no voice"); return Buffer.from(t); } });
  await h.say(ANN, "Listen up, Claude, what about the doors?");
  await h.played();
  await h.answered("Two doors are open. The third one sticks. Nobody has the key.");
  await h.played();
  assert.deepEqual(h.words(), [CUE, "Two doors are open."]);
  assert.ok(h.logs.some((l) => /middle of an answer/.test(l)));
  h.pass(5_000);
  await h.say(BOB, "Listen up, Claude, and the windows?");
  assert.equal(h.asks.length, 2);
});

test("told to shut up while it speaks, by anyone: quiet at once, nothing more is said, and it can be asked again", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, what about the doors?");
  await h.played();
  await h.answered("Two doors are open. The third one sticks.");
  await h.say(BOB, "Listen up, Claude, shut up.");
  await h.runs[0];
  assert.equal(h.stops(), 1);
  assert.deepEqual(h.words(), [CUE, "Two doors are open."]);
  assert.equal(h.asks.length, 1);
  h.pass(4_000);
  await h.say(BOB, "Listen up, Claude, and the windows?");
  assert.equal(h.asks.length, 2);
});

test("told to stop while it is still thinking: the answer that arrives is never spoken", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, what is first?");
  await h.played();
  h.pass(3_000);
  await h.say(ANN, "Listen up, Claude, never mind.");
  await h.answered("The first thing.");
  assert.deepEqual(h.words(), [CUE]);
  assert.ok(!(await h.transcript()).some((l) => l.startsWith("Claude bot")));
});

test("the phrase, a pause, then shut up: it stops; the same words without the phrase, or from someone else, do not", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, what is first?");
  await h.played();
  await h.answered("The first thing.");
  await h.say(CY, "Oh shut up.");
  await h.say(CY, "Shut up.");
  await h.say(BOB, "Listen up, Claude.");
  await h.say(CY, "Shut up.");
  assert.equal(h.stops(), 0);
  await h.say(BOB, "Shut up.");
  assert.equal(h.stops(), 1);
});

test("a stop with nothing to stop is not a question, and one read late does not end a newer answer", async () => {
  const h = setup();
  await h.say(ANN, "Listen up, Claude, shut up.");
  await h.say(ANN, "Listen up, Claude.");
  await h.say(ANN, "Never mind.");
  assert.equal(h.asks.length, 0);
  h.pass(5_000);
  await h.say(BOB, "Listen up, Claude, what is first?");
  await h.say(CY, "Listen up, Claude, stop.", { ended: 3_000 });
  await h.played();
  await h.answered("The first thing.");
  assert.deepEqual(h.words(), [CUE, "The first thing."]);
});

test("an opt-out, a stop and the end of the recording each cancel what was asked, not only what is said", async () => {
  for (const end of [(h) => h.answerer.optedOut("1"), (h) => h.say(BOB, "Listen up cloud shut up"), (h) => h.answerer.close()]) {
    const h = setup();
    await h.say(ANN, "Listen up, Claude, what is first?");
    await h.played();
    h.pass(3_000);
    assert.equal(h.signals[0].aborted, false);
    await end(h);
    assert.equal(h.signals[0].aborted, true);
  }
});

for (const [how, act] of [["told to stop while the ticket was being filed", "stop"], ["whose voice failed", "voice"]]) {
  test(`a ticket that was filed is in the transcript once, for an answer ${how}`, async () => {
    const say = "Filed in lantern, number 12: The door sticks.";
    const h = setup({ speak: (t) => (act === "voice" && t === say ? null : Buffer.from(t)) });
    await h.say(ANN, "Listen up, Claude, file a ticket that the door sticks.");
    await h.played();
    if (act === "stop") await h.say(BOB, "Listen up, Claude, shut up.");
    let over = false;
    await h.answerer.settled(); // a question alone does not hold up the end of the recording
    h.filings[0]();
    void h.answerer.settled().then(() => (over = true));
    await tick();
    assert.equal(over, false); // the end of the recording waits for it
    h.asks[0].answer.resolve({ say, note: say });
    await tick();
    await tick();
    assert.equal(over, true);
    assert.deepEqual(h.words(), act === "voice" ? [CUE, FILED] : [CUE]);
    if (act === "voice") await h.played();
    assert.equal((await h.transcript()).filter((l) => l === `Claude bot: ${say}`).length, 1);
  });
}
