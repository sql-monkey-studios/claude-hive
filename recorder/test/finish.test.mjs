import { test } from "node:test";
import assert from "node:assert/strict";
import { makeFinish } from "../src/finish.mjs";
import { failedText, linkText, makeNotices, RECORDING_NICK, savedText, startText, stopText } from "../src/notices.mjs";
import { Recording } from "../src/session.mjs";

const URL = "https://github.com/o/r/issues/9";
const speech = () => new Int16Array(16_000).fill(1000);
const settle = () => new Promise((r) => setTimeout(r, 10));
const gate = () => {
  let open;
  const opened = new Promise((r) => (open = r));
  return { open, opened };
};

/** a call being recorded, with two utterances Whisper is still reading until `whisper.open()`; `events` is what happened, in order */
async function setup({ send, setNickname, link: linkExtra = {}, postCall, save, goodbyeMs, answerer } = {}) {
  const events = [];
  const whisper = gate();
  const channel = {
    send: send ?? (async (m) => (events.push(m.content), { id: "m1", react: async () => {} })),
  };
  const me = { nickname: "ClaudeChat", setNickname: setNickname ?? (async (n) => void events.push(`nick ${n}`)) };
  const hub = {
    closeLive: async () => void events.push("code closed"),
    postCall: postCall ?? (async (p) => (events.push(`posted ${p.segments.map((s) => s.speaker)}`), { issue: 9, url: URL })),
    setOptout: async () => {},
  };
  const timers = { setTimeout: () => 0, clearTimeout() {} };
  const transcribe = async () => (await whisper.opened, "words");
  const rec = new Recording({ id: "call-1", channel: "dev", startedBy: "Ann", hub, timers, transcribe, save: save ?? (async () => "/tmp/x.json") });
  const logged = [];
  const log = (m) => logged.push(m);
  const notices = makeNotices({ channel, me, log });
  await notices.start("Ann");
  rec.start([{ id: "1", name: "Ann" }, { id: "2", name: "Bob" }]);
  const startAt = Date.now();
  const hear = (userId, name) => rec.utterance({ userId, name, startAt, samples: speech() });
  hear("1", "Ann");
  hear("2", "Bob");
  events.length = 0;
  const link = {
    flush: async () => void events.push("flushed"),
    leave: () => void events.push("left"),
    free: () => void events.push("freed"),
    ...linkExtra,
  };
  const finish = makeFinish({ rec, hub, registered: true, link, answerer: answerer?.(events), notices, stops: [() => events.push("unwatched")], log, goodbyeMs });
  return { events, whisper, rec, hear, finish, logged };
}

test("a stop says so, restores the nickname and leaves while Whisper is still reading; the link comes at the end", async () => {
  const s = await setup();
  const done = s.finish("command");
  await settle();
  assert.deepEqual(s.events.filter((e) => e !== "code closed"), ["flushed", stopText("command"), "nick ClaudeChat", "left"]);
  assert.ok(s.events.includes("code closed")); // Whisper has read nothing yet
  s.whisper.open();
  assert.equal((await done).url, URL);
  assert.deepEqual(s.events.slice(5), ["posted Ann,Bob", "unwatched", linkText(URL), "freed"]);
});

test("the bot stays until the words being spoken are in, and they reach the notes", async () => {
  const last = gate();
  const s = await setup({ link: { flush: () => last.opened } });
  const done = s.finish("command");
  await settle();
  assert.deepEqual(s.events, ["code closed"]);
  s.hear("3", "Cy");
  last.open();
  s.whisper.open();
  await done;
  assert.ok(s.events.includes("posted Ann,Bob,Cy"));
});

test("a no-entry reaction after the bot has left still counts", async () => {
  const s = await setup();
  const done = s.finish("command");
  await settle();
  assert.ok(s.events.includes("left") && !s.events.includes("unwatched"));
  await s.rec.optOut("2");
  s.whisper.open();
  await done;
  assert.ok(s.events.includes("posted Ann"));
});

test("a connection that reports itself lost because the bot left does not finish the call twice", async () => {
  let s;
  const again = [];
  s = await setup({ link: { leave: () => { s.events.push("left"); again.push(s.finish("error")); } } });
  s.whisper.open();
  const done = s.finish("command");
  await done;
  assert.equal(again[0], done);
  assert.equal(s.events.filter((e) => e === "left").length, 1);
  assert.equal(s.events.filter((e) => e.startsWith("⏹️")).length, 1);
  assert.equal(s.events.filter((e) => e.startsWith("posted")).length, 1);
});

test("no Discord failure keeps the notes from being sent, and a refused nickname does not keep the bot in the channel", async () => {
  const boom = (what) => () => { throw new Error(`${what} broke`); };
  const s = await setup({ link: { flush: boom("flush"), leave: boom("leave"), free: boom("free") } });
  s.whisper.open();
  assert.equal((await s.finish("command")).url, URL);
  assert.ok(s.events.includes("posted Ann,Bob") && s.events.includes(linkText(URL)));
  for (const what of ["flush", "leave", "free"]) assert.ok(s.logged.some((m) => m.includes(`${what} broke`)), what);

  const denied = await setup({ setNickname: async () => { throw new Error("denied"); } });
  denied.whisper.open();
  assert.equal((await denied.finish("command")).url, URL);
  assert.ok(denied.events.includes("left"));
});

test("a Discord write that hangs is given up on: the bot leaves and the notes are sent", { timeout: 5_000 }, async () => {
  let sends = 0;
  const send = async () => (++sends === 2 ? new Promise(() => {}) : { id: "m1", react: async () => {} });
  const s = await setup({ goodbyeMs: 20, send });
  s.whisper.open();
  assert.equal((await s.finish("command")).url, URL);
  assert.ok(s.events.includes("nick ClaudeChat")); // a stuck stop notice does not keep "Recording" on
  assert.ok(s.events.includes("left"));
});

test("notes the hub did not take are explained in the channel, and so is a stop that fails", async () => {
  const down = async () => { throw new Error("down"); };
  const kept = await setup({ postCall: down });
  kept.whisper.open();
  assert.equal((await kept.finish("command")).saved, "/tmp/x.json");
  assert.ok(kept.events.includes(savedText()));

  const lost = await setup({ postCall: down, save: async () => { throw new Error("disk full"); } });
  lost.whisper.open();
  assert.deepEqual(await lost.finish("command"), { error: "disk full" });
  assert.ok(lost.events.includes(failedText()));
});

test("a second recorder that starts once the first has left keeps its nickname", { timeout: 5_000 }, async () => {
  // one bot, two recorders: the same nickname and voice channel
  let nick = "ClaudeChat";
  let inVoice = true;
  const setNickname = async (n) => { await settle(); nick = n; }; // a slow write
  const first = await setup({ setNickname, link: { leave: () => (inVoice = false) } });
  assert.equal(nick, RECORDING_NICK);
  const done = first.finish("command");
  while (inVoice) await settle();
  assert.equal(nick, "ClaudeChat"); // already back, so the second one remembers the right name
  const sent = [];
  const channel = { send: async (m) => (sent.push(m.content), { id: "m2", react: async () => {} }) };
  const second = makeNotices({ channel, me: { nickname: nick, setNickname } });
  await second.start("Bob");
  assert.deepEqual(sent, [startText("Bob")]);
  first.whisper.open();
  await done;
  await settle();
  assert.equal(nick, RECORDING_NICK);
  await second.stop("command");
  assert.equal(nick, "ClaudeChat");
});

test("the answerer is closed first, so the bot goes quiet at once; one that cannot close delays nothing", async () => {
  const s = await setup({ answerer: (events) => ({ close: () => events.push("answerer closed") }) });
  s.whisper.open();
  const done = s.finish("command");
  assert.deepEqual(s.events.slice(0, 2), ["answerer closed", "flushed"]); // already, before anything else is waited for
  assert.equal((await done).url, URL);

  const broken = await setup({ answerer: () => ({ close: () => { throw new Error("close broke"); } }) });
  broken.whisper.open();
  assert.equal((await broken.finish("command")).url, URL);
  assert.ok(broken.logged.some((m) => m.includes("close broke")));
  assert.ok(broken.events.includes("left"));
});

test("the notes wait for a ticket that is being filed", { timeout: 5_000 }, async () => {
  let filed;
  const s = await setup({ answerer: () => ({ close() {}, settled: () => new Promise((r) => (filed = r)) }) });
  const done = s.finish("command");
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!s.rec.stopping);
  s.whisper.open();
  filed();
  await done;
  assert.ok(s.rec.stopping);
});
