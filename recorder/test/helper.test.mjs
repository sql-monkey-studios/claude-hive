import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMANDS, isStop, makeStopper, RECORD, STOP, stopButtonId } from "../src/commands.mjs";
import { fileState, keepConnected, lockPath, makeHelper, pauseAfter, startRecorder, takeLock } from "../src/helper.mjs";
import { ensureCommands, makeNotices, privateAnswer } from "../src/notices.mjs";
import { envFile, LABEL, launchdPlist, stableNode, systemdUnit, TASK, UNIT, windowsTask } from "../src/service.mjs";

const dev = { id: "10", name: "dev" };
/** one use of a command; Discord takes one answer for it, whoever gives it */
function use(name, { id = "100", userId = "ann", channelId = "10" } = {}) {
  const said = [];
  let taken = false;
  /** the answer as one process sees it */
  const seen = () => {
    let mine = null;
    const hold = async () => (mine ??= taken ? false : (taken = true));
    return { hold, say: async (t) => void ((await hold()) && said.push(t)) };
  };
  return { said, to: () => ({ name, id, userId, channelId, answer: seen() }) };
}
function helper({ userId = "ann", channel = dev, busy = null, looks = true, outcome = { recording: "dev" } } = {}) {
  const h = { started: [], stopped: 0, busy, clock: 0 };
  h.run = makeHelper({
    userId,
    discord: { channelOf: () => channel, botChannel: () => h.busy },
    start: (c) => (h.started.push(c), { outcome: Promise.resolve(outcome), stop: () => h.stopped++ }),
    canLook: async () => looks,
    now: () => h.clock,
    sleep: async () => {},
  });
  return h;
}

test("/record starts one recording, on the computer of whoever typed it and no other", async () => {
  const ann = helper();
  const bob = helper({ userId: "bob" });
  const u = use(RECORD);
  await Promise.all([ann.run(u.to()), bob.run(u.to())]);
  assert.deepEqual([ann.started, bob.started], [["10"], []]);
  assert.equal(u.said.length, 1);
  assert.match(u.said[0], /^Recording #dev on your computer/);
});

test("/record: a member with helpers on two computers gets one recording", async () => {
  const one = helper();
  const two = helper();
  const u = use(RECORD);
  await Promise.all([one.run(u.to()), two.run(u.to())]);
  assert.equal(one.started.length + two.started.length, 1);
});

test("/record: when the member's own helper is off, another one says so", async () => {
  const bob = helper({ userId: "bob" });
  const u = use(RECORD);
  await bob.run(u.to());
  assert.deepEqual(bob.started, []);
  assert.match(u.said[0], /helper is not running[\s\S]*helper:install/);
});

test("/record says why it does not record: no channel, already recording, a failed start; and when the game cannot be seen", async () => {
  const said = async (o) => {
    const h = helper(o);
    const u = use(RECORD);
    await h.run(u.to());
    return [h.started.length, u.said[0]];
  };
  const none = await said({ channel: null });
  assert.equal(none[0], 0);
  assert.match(none[1], /not in a voice channel/);
  const busy = await said({ busy: { id: "11", name: "other" } });
  assert.equal(busy[0], 0);
  assert.match(busy[1], /already in #other/);
  assert.match((await said({ outcome: { failed: "no Whisper" } }))[1], /Not recording: no Whisper/);
  assert.match((await said({ looks: false }))[1], /cannot see your game[\s\S]*Screen Recording/);
  assert.doesNotMatch((await said({ looks: null }))[1], /cannot see/);
});

test("/record twice, or by two members at once: the first one has it", async () => {
  let done;
  const h = helper({ outcome: new Promise((r) => (done = r)) });
  const first = use(RECORD);
  const second = use(RECORD, { id: "101" });
  const running = h.run(first.to());
  await h.run(second.to());
  assert.match(second.said[0], /already starting/);
  done({ recording: "dev" });
  await running;
  assert.equal(h.started.length, 1);

  const bob = helper({ userId: "bob" });
  await bob.run(use(RECORD, { id: "100" }).to()); // Ann's, a moment before
  const his = use(RECORD, { id: "101", userId: "bob" });
  await bob.run(his.to());
  assert.deepEqual(bob.started, []);
  assert.match(his.said[0], /Somebody else is just starting/);
  bob.clock = 61_000;
  await bob.run(use(RECORD, { id: "102", userId: "bob" }).to());
  assert.equal(bob.started.length, 1);
});

test("/stop: a helper stops its own starting recording, says when there is none, and leaves a running one to the recorder", async () => {
  let done;
  const h = helper({ outcome: new Promise((r) => (done = r)) });
  const running = h.run(use(RECORD).to());
  await new Promise((r) => setImmediate(r));
  await h.run(use(STOP, { channelId: "99" }).to());
  assert.equal(h.stopped, 0); // somebody in another channel
  await h.run(use(stopButtonId("c0")).to());
  assert.equal(h.stopped, 0); // the button of an older one
  const u = use(STOP);
  await h.run(u.to());
  assert.equal(h.stopped, 1);
  assert.match(u.said[0], /before it begins/);
  done({ failed: "stopped" });
  await running;

  const none = use(STOP);
  await h.run(none.to());
  assert.deepEqual(none.said, ["Nothing is being recorded."]);
  h.busy = dev;
  const going = use(stopButtonId("c1"));
  going.to().answer.say("Stopping."); // the recorder was first
  await h.run(going.to());
  assert.deepEqual(going.said, ["Stopping."]);
  const old = use(stopButtonId("c0"));
  await h.run(old.to());
  assert.match(old.said[0], /That recording is over/);
});

test("the recorder stops for /stop and its own button, from people in its channel only", async () => {
  let stops = 0;
  let over = false;
  const s = makeStopper({ callId: "c1", channel: dev, over: () => over, stop: () => stops++ });
  const press = async (name, channelId) => {
    const u = use(name, { channelId });
    s(u.to());
    await new Promise((r) => setImmediate(r));
    return u.said;
  };
  assert.match((await press(STOP, null))[0], /Only people in #dev/);
  assert.match((await press(stopButtonId("c1"), "11"))[0], /Only people in #dev/);
  assert.deepEqual(await press(stopButtonId("c0"), "10"), []); // an old notice
  assert.deepEqual(await press(RECORD, "10"), []);
  assert.equal(stops, 0);
  assert.match((await press(STOP, "10"))[0], /^Stopping/);
  assert.match((await press(stopButtonId("c1"), "10"))[0], /^Stopping/);
  assert.equal(stops, 2);
  over = true;
  assert.deepEqual(await press(STOP, "10"), []);
  assert.ok(isStop(STOP) && isStop(stopButtonId("x")) && !isStop(RECORD));
});

test("the start notice carries this call's Stop button, and the stop takes it off", async () => {
  const sent = [];
  const edits = [];
  const channel = { send: async (m) => (sent.push(m), { id: "m", react: async () => {}, edit: async (e) => edits.push(e) }) };
  const n = makeNotices({ channel, me: { nickname: null, setNickname: async () => {} }, callId: "c1" });
  await n.start("Ann");
  assert.equal(sent[0].components[0].components[0].custom_id, stopButtonId("c1"));
  await n.stop("command");
  assert.deepEqual(edits, [{ components: [] }]);
  assert.equal(sent[1].components, undefined);
});

test("answers are private and never throw; the commands are added only when missing", async () => {
  const calls = [];
  const ok = privateAnswer({ deferReply: async (o) => calls.push(o), editReply: async (o) => calls.push(o) });
  assert.equal(await ok.hold(), true);
  await ok.say("hi");
  assert.deepEqual(calls, [{ flags: 64 }, { content: "hi", allowedMentions: { parse: [] } }]);
  const late = privateAnswer({ deferReply: async () => Promise.reject(new Error("already acknowledged")), editReply: async () => assert.fail("not ours") });
  assert.equal(await late.hold(), false);
  await late.say("hi");

  const made = [];
  const guild = (there) => ({ commands: { fetch: async () => there, create: async (c) => made.push(c.name) } });
  await ensureCommands(guild([]));
  assert.deepEqual(made.splice(0), [RECORD, STOP]);
  await ensureCommands(guild([...COMMANDS, { name: "somebody-elses", description: "x" }]));
  assert.deepEqual(made, []);
});

test("the recorder is a process of its own: detached, output to a file, and only the start is waited for", async () => {
  const closed = [];
  const child = Object.assign(new EventEmitter(), { connected: true, sent: [], unref() { this.free = true; }, send(m, sent) { this.sent.push(m); sent(); }, disconnect() { this.connected = false; } });
  let args;
  const go = () => startRecorder({ channelId: "10", node: "node", script: "/r/src/main.mjs", logFile: "/l", open: () => 7, close: (f) => closed.push(f), spawn: (...a) => ((args = a), child), timeoutMs: 50 });
  const r = go();
  assert.deepEqual(args[1], ["/r/src/main.mjs", "--channel", "10"]);
  assert.equal(args[2].detached, true);
  assert.deepEqual(args[2].stdio, ["ignore", 7, 7, "ipc"]);
  assert.ok(child.free);
  assert.deepEqual(closed, [7]);
  r.stop();
  assert.deepEqual(child.sent, [{ stop: true }]);
  child.emit("message", { recording: "dev" });
  assert.deepEqual(await r.outcome, { recording: "dev" });
  assert.equal(child.connected, false);
  r.stop(); // no longer its business
  assert.equal(child.sent.length, 1);

  const gone = go();
  child.emit("exit", 1);
  assert.match((await gone.outcome).failed, /ended \(1\)/);
  child.connected = true;
  assert.match((await go().outcome).failed, /was stopped/);
  assert.deepEqual(child.sent.at(-1), { stop: true }); // or it could still begin
  assert.equal(child.sent.length, 2);
});

test("logins slow down after failures, also across restarts, and a steady connection clears the count", async () => {
  assert.deepEqual([0, 1, 2, 3, 6, 50].map(pauseAfter), [0, 30_000, 60_000, 120_000, 600_000, 600_000]);
  let saved = { fails: 0, at: 0 };
  const state = { read: () => saved, write: (s) => (saved = s) };
  const slept = [];
  let logins = 0;
  const o = { state, now: () => 1_000_000, sleep: async (ms) => void slept.push(ms) };
  const failing = { ...o, connect: async () => (logins++, Promise.reject(new Error("no"))) };
  await keepConnected({ ...failing, rounds: 2 });
  await keepConnected({ ...failing, rounds: 1 }); // the process was started again
  assert.equal(logins, 3);
  assert.deepEqual(slept, [30_000, 60_000]);
  // the sleep that measures a steady connection ends before the connection does
  await keepConnected({ ...o, rounds: 1, connect: async () => ({ down: new Promise((r) => setTimeout(r, 5, "closed")) }) });
  assert.equal(saved.fails, 0);
});

test("the count of logins survives on disk, and a broken file is none", () => {
  const path = join(mkdtempSync(join(tmpdir(), "helper-")), "s.json");
  const s = fileState(path);
  assert.deepEqual(s.read(), { fails: 0, at: 0 });
  s.write({ fails: 2, at: 5 });
  assert.deepEqual(fileState(path).read(), { fails: 2, at: 5 });
  writeFileSync(path, "{");
  assert.deepEqual(s.read(), { fails: 0, at: 0 });
});

test("one helper per computer, and a socket left by a killed one does not count", { skip: process.platform === "win32" }, async () => {
  const path = lockPath(mkdtempSync(join(tmpdir(), "h-")));
  const first = await takeLock(path);
  assert.ok(first);
  assert.equal(await takeLock(path), null);
  await new Promise((r) => first.close(r));
  if (!existsSync(path)) writeFileSync(path, "");
  const again = await takeLock(path);
  assert.ok(again);
  again.close();
});

test("the service files: the right command, no 'hive' in the names, and a recording outlives the helper", () => {
  const t = { node: "/opt/homebrew/bin/node", script: "/a & b/helper.mjs", logFile: "/l", env: { PATH: "/x:/y" } };
  for (const name of [LABEL, UNIT, TASK]) assert.doesNotMatch(name, /hive/i); // checks M01 and M03
  const plist = launchdPlist(t);
  assert.match(plist, /<string>\/a &amp; b\/helper\.mjs<\/string>/);
  assert.match(plist, /<key>PATH<\/key><string>\/x:\/y<\/string>/);
  assert.match(plist, /AbandonProcessGroup<\/key><true\/>/);
  assert.equal(envFile({ PATH: "x", HIVE_HUB_URL: "C:\\new" }), "HIVE_HUB_URL='C:\\new'\n");
  const unit = systemdUnit(t);
  assert.match(unit, /ExecStart="\/opt\/homebrew\/bin\/node" "\/a & b\/helper\.mjs"/);
  assert.match(unit, /KillMode=process/);
  assert.match(windowsTask({ ...t, script: "C:\\it's\\helper.mjs", envPath: "C:\\e" }), /--headless "\/opt\/homebrew\/bin\/node" "--env-file=C:\\e" "C:\\it''s\\helper\.mjs"/);
});

test("the service runs a node that a Homebrew upgrade leaves in place", () => {
  const real = (p) => (p === "/opt/homebrew/bin/node" ? "/cellar/26/node" : p);
  const links = ["/opt/homebrew/bin/node"];
  assert.equal(stableNode({ exec: "/cellar/26/node", links, real, exists: () => true }), links[0]);
  assert.equal(stableNode({ exec: "/nvm/node", links, real, exists: () => true }), "/nvm/node");
  assert.equal(stableNode({ exec: "/cellar/25/node", links, real, exists: (p) => p === links[0] }), links[0]);
});
