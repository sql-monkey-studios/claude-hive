import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubError, makeHub, closeThenStop, retryable } from "../src/hub.mjs";
import { listPending, resendPending, savePending } from "../src/pending.mjs";
import { checkConfig } from "../src/config.mjs";
import { cleanWhisper, makeTranscriber } from "../src/whisper.mjs";
import { emptyText, failedText, linkText, makeNotices, OPTOUT_EMOJI, RECORDING_NICK, savedText, startText, stopText } from "../src/notices.mjs";
import { beginRecording, startInterrupt } from "../src/begin.mjs";
import { startProblem } from "../src/session.mjs";

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test("hub client: signs in with the member's GitHub token on every request, to the right routes", async () => {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body });
    if (url.endsWith("/calls/bot")) return res(200, { token: "BOT", guildId: "42" });
    if (url.endsWith("/calls/optouts") && init.method === "GET") return res(200, { users: ["1", "2"] });
    if (url.endsWith("/calls/optouts")) return res(200, { users: ["1", "2", "3"] });
    return res(200, { ok: true, issue: "o/r#1", url: "https://x/1" });
  };
  const hub = makeHub({ url: "https://hub.example/", token: async () => "gho_member", fetchFn });
  assert.deepEqual(await hub.bot(), { token: "BOT", guildId: "42" });
  assert.deepEqual([...(await hub.optouts())], ["1", "2"]);
  await hub.setOptout("3", true);
  const r = await hub.postCall({ id: "c" });
  assert.equal(r.url, "https://x/1");
  assert.deepEqual(seen.map((s) => `${s.method} ${s.url}`), [
    "GET https://hub.example/calls/bot",
    "GET https://hub.example/calls/optouts",
    "POST https://hub.example/calls/optouts",
    "POST https://hub.example/calls",
  ]);
  assert.ok(seen.every((s) => s.auth === "GitHub gho_member"));
  assert.equal(seen[2].body, JSON.stringify({ user: "3", out: true }));
});

test("hub client: errors carry the status, an unreachable hub is status 0, and only the temporary ones are worth retrying", async () => {
  const refused = makeHub({ url: "https://h", token: async () => "t", fetchFn: async () => res(403, { error: "not a member" }) });
  await assert.rejects(refused.bot(), (e) => e instanceof HubError && e.status === 403 && /not a member/.test(e.message));
  const down = makeHub({ url: "https://h", token: async () => "t", fetchFn: async () => { throw new Error("ECONNREFUSED"); } });
  await assert.rejects(down.postCall({}), (e) => e.status === 0);
  assert.equal(retryable(new HubError("x", 0)), true);
  assert.equal(retryable(new HubError("x", 502)), true);
  assert.equal(retryable(new HubError("x", 409)), true);
  assert.equal(retryable(new HubError("x", 400)), false);
  assert.equal(retryable(new HubError("x", 403)), false);
  assert.equal(retryable(new Error("other")), true);
});

test("pending calls: saved to disk, sent again later, kept when the hub is down, dropped when the hub says they are invalid", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rec-pending-"));
  try {
    const file = await savePending(dir, { id: "call-a", segments: [] });
    await savePending(dir, { id: "call-b", segments: [] });
    assert.deepEqual((await listPending(dir)).map((p) => p.payload.id), ["call-a", "call-b"]);
    assert.equal(JSON.parse(await readFile(file, "utf8")).id, "call-a");

    const answers = { "call-a": new HubError("down", 0), "call-b": new HubError("bad", 400) };
    const hub = { postCall: async (p) => { throw answers[p.id]; } };
    await resendPending(dir, hub, retryable);
    assert.deepEqual((await readdir(dir)).sort(), ["call-a.json"]);

    const ok = { postCall: async (p) => ({ issue: "o/r#1", url: `https://x/${p.id}` }) };
    assert.deepEqual(await resendPending(dir, ok, retryable), ["https://x/call-a"]);
    assert.deepEqual(await readdir(dir), []);
    assert.deepEqual(await listPending(join(dir, "missing")), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("config: says exactly what is missing, lets the environment override, and never asks for a secret", () => {
  assert.throws(() => checkConfig({}, {}), /hubUrl[\s\S]*discordUserId[\s\S]*whisperModel/);
  const c = checkConfig({ discordUserId: "123456789" }, { HIVE_HUB_URL: "https://hub", HIVE_WHISPER_MODEL: "/m/ggml-base.en.bin" });
  assert.equal(c.hubUrl, "https://hub");
  assert.equal(c.whisperModel, "/m/ggml-base.en.bin");
  assert.equal(c.whisperBin, "whisper-cli");
  assert.throws(() => checkConfig({ hubUrl: "hub", discordUserId: "abc", whisperModel: "m" }, {}), /hubUrl[\s\S]*discordUserId/);
  assert.doesNotMatch(JSON.stringify(c), /token/i);
});

test("whisper: runs the CLI with an argument list, returns cleaned text, and deletes the WAV even when it fails", async () => {
  const dirs = [];
  let args;
  const exec = (bin, a, opts, cb) => {
    args = { bin, a };
    cb(null, " [BLANK_AUDIO] Hello   there (laughs)\n*cough* team ");
  };
  const t = makeTranscriber({ bin: "whisper-cli", model: "/m/base.en.bin", exec, dir: tmpdir() });
  const text = await t(new Int16Array(16000));
  assert.equal(text, "Hello there team");
  assert.equal(args.bin, "whisper-cli");
  assert.deepEqual(args.a.slice(0, 2), ["-m", "/m/base.en.bin"]);
  const wav = args.a[args.a.indexOf("-f") + 1];
  await assert.rejects(stat(wav), /ENOENT/); // gone as soon as it was read
  dirs.push(wav);

  const failing = makeTranscriber({ model: "m", exec: (b, a, o, cb) => { args = a; cb(new Error("no such binary")); }, dir: tmpdir() });
  await assert.rejects(failing(new Int16Array(16000)), /no such binary/);
  await assert.rejects(stat(args[args.indexOf("-f") + 1]), /ENOENT/);
  assert.throws(() => makeTranscriber({}), /model/);
  assert.equal(cleanWhisper("[ Silence ]"), "");
});

/** a Discord channel and bot member that record their writes */
function fakeDiscord(failing = []) {
  const log = { sent: [], reacted: [], nick: [] };
  const maybe = (what) => { if (failing.includes(what)) throw new Error(`${what} denied`); };
  const channel = {
    send: async (m) => { maybe("send"); log.sent.push(m); return { id: "m1", react: async (e) => { maybe("react"); log.reacted.push(e); } }; },
  };
  const me = { nickname: "ClaudeChat", setNickname: async (n) => { maybe("nick"); log.nick.push(n); } };
  return { channel, me, log };
}

test("notices: the start notice explains the recording, carries the opt-out reaction and sets the nickname", async () => {
  const d = fakeDiscord();
  const n = makeNotices(d);
  assert.equal(await n.start("Ann"), "m1");
  assert.equal(d.log.sent.length, 1);
  assert.equal(d.log.sent[0].content, startText("Ann"));
  assert.match(d.log.sent[0].content, new RegExp(OPTOUT_EMOJI));
  assert.deepEqual(d.log.sent[0].allowedMentions, { parse: [] });
  assert.deepEqual(d.log.reacted, [OPTOUT_EMOJI]);
  assert.deepEqual(d.log.nick, [RECORDING_NICK]);
});

test("notices: stopping posts the stop notice and puts the nickname back; the notes then add exactly one link", async () => {
  const d = fakeDiscord();
  const n = makeNotices(d);
  await n.start("Ann");
  await n.stop("command");
  assert.deepEqual(d.log.sent.slice(1).map((m) => m.content), [stopText("command")]);
  assert.match(stopText("command"), /notes are on their way/);
  assert.doesNotMatch(stopText("failed"), /notes/); // nothing was recorded, so nothing is promised
  assert.deepEqual(d.log.nick, [RECORDING_NICK, "ClaudeChat"]); // without waiting for the notes
  await n.notes({ url: "https://github.com/o/r/issues/9" });
  assert.deepEqual(d.log.sent.slice(1).map((m) => m.content), [stopText("command"), linkText("https://github.com/o/r/issues/9")]);
  assert.deepEqual(d.log.nick, [RECORDING_NICK, "ClaudeChat"]);
  assert.equal(d.log.sent.length, 3); // start, stop, link: nothing else is ever posted
});

test("notices: when there is no link it says why, and a failing write (a missing permission) never throws", async () => {
  const a = fakeDiscord();
  const na = makeNotices(a);
  await na.stop("empty");
  await na.notes({ empty: true });
  assert.deepEqual(a.log.sent.map((m) => m.content), [stopText("empty"), emptyText()]);
  const b = fakeDiscord();
  const nb = makeNotices(b);
  await nb.notes({ error: "down", saved: "/tmp/x.json" });
  await nb.notes({ error: "the hub said 400" });
  assert.deepEqual(b.log.sent.map((m) => m.content), [savedText(), failedText()]);
  const logged = [];
  const c = fakeDiscord(["send", "react", "nick"]);
  const nc = makeNotices({ ...c, log: (m) => logged.push(m) });
  assert.equal(await nc.start("Ann"), null);
  await nc.stop("command");
  await nc.notes({ url: "https://x" });
  assert.ok(logged.length >= 3);
});

test("the single-channel guard: refuses when the member is in no channel or the bot is already in one", () => {
  assert.match(startProblem({ channel: null, busy: null }), /not in a voice channel/);
  assert.match(startProblem({ channel: { name: "dev" }, busy: { name: "other" } }), /already in #other[\s\S]*only one recording/);
  assert.equal(startProblem({ channel: { name: "dev" }, busy: null }), null);
});

/** the pieces beginRecording drives, recording the order of what happens */
function fakeStart({ failing = [], joinFails = false } = {}) {
  const d = fakeDiscord(failing);
  const events = [];
  const discord = {
    watchOptOut: () => () => events.push("unwatch-optout"),
    watchPresence: () => () => events.push("unwatch-presence"),
    join: async () => { events.push("join"); if (joinFails) throw new Error("timed out"); return { leave() {} }; },
  };
  const rec = { start: () => events.push("rec-start"), allowed: () => true, utterance() {}, optOut: async () => {}, present() {}, left() {} };
  const notices = makeNotices({ channel: d.channel, me: d.me });
  return { d, events, args: { notices, discord, channel: { ...d.channel, name: "dev" }, rec, humans: [], starter: "Ann" } };
}

test("starting: when the start notice cannot be posted the bot never joins and nothing is recorded", async () => {
  const s = fakeStart({ failing: ["send"] });
  await assert.rejects(beginRecording(s.args), /start notice could not be posted in #dev.*not recorded/);
  assert.deepEqual(s.events, []); // no join, no recording, no watchers
  assert.deepEqual(s.d.log.nick, []); // the nickname was never changed
});

test("starting: the notice is posted before the join, and a failed join says so and puts the nickname back", async () => {
  const ok = fakeStart();
  const { stops } = await beginRecording(ok.args);
  assert.equal(stops.length, 2);
  assert.deepEqual(ok.events, ["rec-start", "join"]);
  assert.equal(ok.d.log.sent[0].content, startText("Ann"));

  const bad = fakeStart({ joinFails: true });
  await assert.rejects(beginRecording(bad.args), /could not join the voice channel: timed out/);
  assert.deepEqual(bad.d.log.sent.map((m) => m.content), [startText("Ann"), stopText("failed")]);
  assert.deepEqual(bad.d.log.nick, [RECORDING_NICK, "ClaudeChat"]);
  assert.deepEqual(bad.events.filter((e) => e.startsWith("unwatch")).sort(), ["unwatch-optout", "unwatch-presence"]);
});

test("starting: an error nobody caught during the join fails the start: stop notice, nickname back, watchers off", { timeout: 5_000 }, async () => {
  const s = fakeStart();
  const crash = new AbortController();
  s.args.discord.join = () => {
    setImmediate(() => crash.abort(new Error("the voice library threw")));
    return new Promise(() => {}); // the join never settles
  };
  await assert.rejects(beginRecording({ ...s.args, signal: crash.signal }), /could not join the voice channel: the voice library threw/);
  assert.deepEqual(s.d.log.sent.map((m) => m.content), [startText("Ann"), stopText("failed")]);
  assert.deepEqual(s.d.log.nick, [RECORDING_NICK, "ClaudeChat"]);
  assert.deepEqual(s.events.filter((e) => e.startsWith("unwatch")).sort(), ["unwatch-optout", "unwatch-presence"]);
});

test("starting: an error before the start notice posts nothing and never joins", async () => {
  const s = fakeStart();
  await assert.rejects(beginRecording({ ...s.args, signal: AbortSignal.abort(new Error("boom")) }), /not recorded: boom/);
  assert.deepEqual(s.events, []);
  assert.deepEqual(s.d.log.sent, []);
});

test("starting: an error while the start notice is being posted is followed by the stop notice, without joining", async () => {
  const s = fakeStart();
  const crash = new AbortController();
  const { start } = s.args.notices;
  s.args.notices = { ...s.args.notices, start: async (...a) => (crash.abort(new Error("boom")), start(...a)) };
  await assert.rejects(beginRecording({ ...s.args, signal: crash.signal }), /boom/);
  assert.deepEqual(s.d.log.sent.map((m) => m.content), [startText("Ann"), stopText("failed")]);
  assert.ok(!s.events.includes("join"));
});

test("hub client: live() registers the call with its id and clock, and closeLive() closes it, both signed in", async () => {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body });
    if (url.endsWith("/calls/live")) return res(200, { code: "K7M2XQ", expiresAt: "2026-12-11T00:00:00.000Z" });
    return res(200, { ok: true });
  };
  const hub = makeHub({ url: "https://hub.example/", token: async () => "gho_member", fetchFn });
  assert.deepEqual(await hub.live("call-1", 1234), { code: "K7M2XQ", expiresAt: "2026-12-11T00:00:00.000Z" });
  await hub.closeLive("call-1");
  assert.deepEqual(seen.map((s) => `${s.method} ${s.url}`), ["POST https://hub.example/calls/live", "POST https://hub.example/calls/live/call-1/close"]);
  assert.ok(seen.every((s) => s.auth === "GitHub gho_member"));
  assert.equal(seen[0].body, JSON.stringify({ id: "call-1", clientNow: 1234 }));
});

test("hub client: live() gives null on a 404, any other error, a missing code, or a hub that does not answer in time; closeLive() never throws", async () => {
  const logged = [];
  const mk = (fetchFn, extra = {}) => makeHub({ url: "https://h", token: async () => "t", fetchFn, log: (m) => logged.push(m), ...extra });
  assert.equal(await mk(async () => res(404, { error: "not found" })).live("c", 1), null);
  assert.equal(await mk(async () => res(409, { error: "taken" })).live("c", 1), null);
  assert.equal(await mk(async () => { throw new Error("ECONNREFUSED"); }).live("c", 1), null);
  assert.equal(await mk(async () => res(200, {})).live("c", 1), null);
  assert.ok(logged.length >= 3);
  const silent = mk(() => new Promise(() => {}), { liveTimeoutMs: 20 }); // never answers, ignores the abort signal
  assert.equal(await silent.live("c", 1), null);
  await assert.doesNotReject(mk(async () => res(500, {})).closeLive("c"));
  await assert.doesNotReject(mk(async () => { throw new Error("down"); }).closeLive("c"));
  await assert.doesNotReject(silent.closeLive("c"));
});

test("stopping closes the code first, before the recording is stopped and transcribed, and only when the hub gave a code", async () => {
  const order = [];
  const hub = { closeLive: async (id) => void order.push(`close ${id}`) };
  const out = await closeThenStop(hub, "a", true, async () => (order.push("stop"), { url: "https://x/1" }));
  assert.deepEqual(out, { url: "https://x/1" });
  assert.deepEqual(order, ["close a", "stop"]);
  order.length = 0;
  await closeThenStop(hub, "b", false, async () => order.push("stop"));
  assert.deepEqual(order, ["stop"]);
  // a stop that throws still had its code closed
  order.length = 0;
  await assert.rejects(closeThenStop(hub, "c", true, async () => { throw new Error("boom"); }), /boom/);
  assert.deepEqual(order, ["close c"]);
});

test("notices: the call code is in the start notice only when there is one, and the Discord writes stay at three", async () => {
  assert.equal(startText("Ann"), startText("Ann", null));
  assert.doesNotMatch(startText("Ann"), /call code/i);
  const t = startText("Ann", "K7M2XQ");
  assert.match(t, /Testing a game\? Enter call code `K7M2XQ` in the game's Feedback panel to add its game state, and tick the box to add a recording of the game screen \(never your voice or other windows\) to these notes\. Members can watch it for 30 days\./);
  assert.ok(t.startsWith(startText("Ann").slice(0, 40)));
  const d = fakeDiscord();
  const n = makeNotices(d);
  await n.start("Ann", "K7M2XQ");
  await n.stop("command");
  await n.notes({ url: "https://x/1" });
  assert.equal(d.log.sent[0].content, t);
  assert.equal(d.log.sent.length, 3);
  assert.equal(d.log.reacted.length, 1);
  assert.equal(d.log.nick.length, 2);
});

test("starting: the call code reaches the start notice, and a start without one posts the same notice as before", async () => {
  const withCode = fakeStart();
  await beginRecording({ ...withCode.args, code: "K7M2XQ" });
  assert.equal(withCode.d.log.sent[0].content, startText("Ann", "K7M2XQ"));
  assert.match(withCode.d.log.sent[0].content, /K7M2XQ/);
  const without = fakeStart();
  await beginRecording({ ...without.args, code: null });
  assert.equal(without.d.log.sent[0].content, startText("Ann"));
});

test("starting: once the start is aborted, the join is told and nothing it hears is kept", { timeout: 5_000 }, async () => {
  const s = fakeStart();
  const crash = new AbortController();
  const heard = [];
  s.args.rec.utterance = (u) => heard.push(u);
  let joined;
  s.args.discord.join = (channel, opts) => {
    joined = opts;
    setImmediate(() => crash.abort(new Error("stopped")));
    return new Promise(() => {});
  };
  await assert.rejects(beginRecording({ ...s.args, signal: crash.signal }), /stopped/);
  assert.equal(joined.signal, crash.signal);
  assert.equal(joined.allowed("1"), false);
  joined.onUtterance({ userId: "1" });
  assert.deepEqual(heard, []);
});

test("whisper: a run killed by the stop's Ctrl+C is run again, once", async () => {
  for (const killed of [{ signal: "SIGINT" }, { code: 0xc000013a }]) {
    let runs = 0;
    const exec = (b, a, o, cb) => (runs++ ? cb(null, "still here") : cb(Object.assign(new Error("interrupted"), killed)));
    assert.equal(await makeTranscriber({ model: "m", exec, dir: tmpdir() })(new Int16Array(16000)), "still here");
    assert.equal(runs, 2);
  }
  let runs = 0;
  const always = (b, a, o, cb) => (runs++, cb(Object.assign(new Error("interrupted"), { signal: "SIGINT" })));
  await assert.rejects(makeTranscriber({ model: "m", exec: always, dir: tmpdir() })(new Int16Array(16000)), /interrupted/);
  assert.equal(runs, 2);
});

test("starting: a Ctrl+C delivered twice fails the start once; only a later one quits", () => {
  const crash = new AbortController();
  let now = 0;
  let quits = 0;
  const press = startInterrupt(crash, () => quits++, () => now);
  press();
  now = 5;
  press(); // npm forwarding the same press
  assert.equal(crash.signal.aborted, true);
  assert.equal(quits, 0);
  now = 2_000;
  press();
  assert.equal(quits, 1);
});
