// Looking at the game (#635, Windows #711): the window list and the camera are faked. Every name is invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { checkConfig } from "../src/config.mjs";
import { startText } from "../src/notices.mjs";
import { discordStream, gameWindow, makeScreen } from "../src/screen.mjs";
import { edgeProfiles, makeWindowsScreen } from "../src/screen-windows.mjs";

const win = (app, title = "", id = 1) => ({ id, app, title, width: 800, height: 600 });
const GAMES = ["lantern", "Lantern 3"];

test("only a studio game's window is ever chosen, the front one first", () => {
  for (const w of [win("Lantern 3"), win("Godot", "Lantern 3 (DEBUG)"), win("Google Chrome", "Lantern 3 by some-body - Google Chrome"), win("Google Chrome", "Lantern 3 - Google Chrome – Ann"), win("Safari", "Lantern 3")]) {
    assert.equal(gameWindow([win("Mail", "Lantern 3"), w], GAMES), w, w.app);
  }
  for (const w of [win("Discord", "Lantern 3"), win("Terminal", "lantern"), win("Godot", "main.tscn - Lantern 3 - Godot Engine"), win("Google Chrome", "Lantern 3 crashes · Issue #4"), win("Google Chrome", "Inbox"), win("Google Chrome", "Lantern 3 - Wikipedia"), win("Google Chrome", "Lantern 3 by Ann - Google Docs - Google Chrome"), win("Google Chrome", "Lantern 3 by ann · Pull Request #4 · x/y - Google Chrome"), win("Google Chrome", "Lantern 3 - Google Search - Google Chrome"), win("Godot", ""), { ...win("Lantern 3"), width: 40 }]) {
    assert.equal(gameWindow([w], GAMES), null, `${w.app}: ${w.title}`);
  }
  assert.equal(gameWindow([win("Lantern 3", "", 7), win("Lantern 3", "", 8)], GAMES).id, 7);
  assert.equal(gameWindow([win("", "")], []), null);
});

test("a stream popped out of Discord is taken; Discord's main window, or one that cannot be told apart, never", () => {
  const popped = win("Discord", "ann's stream", 5);
  const main = win("Discord", "#general | Studio - Discord");
  assert.equal(discordStream([main, popped]), popped);
  assert.equal(discordStream([popped]), null); // it could be the main window under another name
  for (const title of ["#general | Studio - Discord", "@bob - Discord", "Discord", "Friends – Discord", "Discord | #general | Studio", "#general | Studio", "Discord Updater", "", "  "]) assert.equal(discordStream([main, win("Discord", title)]), null, title);
  assert.equal(discordStream([main, win("Mail", "ann's stream"), { ...popped, width: 50 }]), null);
});

function setup({ allowed = true, locked = false, windows = [win("Lantern 3", "", 42)], fail, streaming, mayKeep, platform = "darwin" } = {}) {
  let now = 100_000;
  let shots = 0;
  const calls = [];
  const logs = [];
  const removed = [];
  const timers = [];
  const state = { windows };
  const exec = (bin, args, _o, cb) => {
    calls.push([bin, ...args]);
    if (bin === fail) return cb(new Error("it broke"));
    cb(null, bin === "osascript" ? JSON.stringify({ allowed, locked, windows: state.windows }) : "");
  };
  const fs = { mkdtemp: async (p) => `${p}x`, readFile: async () => Buffer.from(`shot ${++shots}`), rm: async (d) => void removed.push(d) };
  const screen = makeScreen({ games: GAMES, who: "Ann", streaming, allowed: mayKeep, platform, exec, fs, dir: "/t", now: () => now, timers: { setTimeout: (fn) => (timers.push(fn), {}), clearTimeout: () => {} }, log: (m) => logs.push(m) });
  const settle = () => new Promise((r) => setTimeout(r, 2));
  /** the watch's next picture, `ms` later */
  const later = async (ms) => {
    now += ms;
    timers.shift()();
    await settle();
  };
  return { screen, calls, logs, removed, state, timers, settle, later, now: () => now };
}

test("it watches all the time; a question gets the picture from before it, from when it began, and one from now", async () => {
  const s = setup();
  s.screen.start();
  await s.settle();
  for (let i = 0; i < 6; i++) await s.later(2_500);
  const seen = await s.screen.look(s.now() - 2_000);
  assert.equal(seen.who, "Ann");
  assert.equal(seen.problem, null);
  assert.deepEqual(seen.shots.map((v) => v.at), [105_000, 112_500, 115_000]);
  const shots = s.calls.filter((c) => c[0] === "screencapture");
  assert.ok(shots.length === 8 && shots.every((c) => c.includes("-l42")));
  assert.equal(s.removed.length, 8);
  assert.equal(s.logs.length, 1);
  // closed: nothing is kept and no further picture is planned
  const planned = s.timers.length;
  s.screen.close();
  await s.later(2_500);
  assert.equal(s.timers.length, planned - 1);
});

test("when the game cannot be seen it says why, and the log says it once each time it changes", async () => {
  const cases = [
    [{ windows: [win("Mail", "Inbox")] }, /no window of a studio game/],
    [{ allowed: false }, /Screen Recording/],
    [{ locked: true }, /locked/],
    [{ fail: "screencapture" }, /taking a picture/],
    [{ platform: "linux" }, /only when a Mac or a Windows PC/],
    [{ windows: [win("Discord", "#general | Studio - Discord")]}, /no window/],
  ];
  for (const [o, why] of cases) {
    const s = setup(o);
    for (let i = 0; i < 2; i++) {
      const seen = await s.screen.look(0);
      assert.deepEqual(seen.shots, []);
      assert.match(seen.problem, why);
    }
    assert.equal(s.logs.filter((l) => /CANNOT see/.test(l)).length, 1);
    if (!o.fail) assert.ok(!s.calls.some((c) => c[0] === "screencapture"));
  }
  const s = setup();
  await s.screen.look(0);
  s.state.windows = [];
  await s.screen.look(0);
  s.state.windows = [win("Lantern 3")];
  await s.screen.look(0);
  assert.deepEqual(s.logs.map((l) => /CANNOT/.test(l)), [false, true, false]);
});

test("a popped-out stream is taken only while somebody in the call shares one, beside the game's own window", async () => {
  const main = win("Discord", "#general | Studio - Discord", 41);
  const windows = [win("Lantern 3", "", 42), main, win("Discord", "ann's stream", 43)];
  const on = await setup({ windows, streaming: () => ["2"] }).screen.look(0);
  assert.deepEqual(on.shots.map((x) => x.what), ["the game's own window", "the stream somebody shares in Discord"]);
  assert.equal(on.unseen, null);
  assert.equal((await setup({ windows }).screen.look(0)).shots.length, 1);
  // shared, not popped out, while the recorder's own game is open: that is said, or the wrong game would be described as theirs
  const inside = setup({ windows: windows.slice(0, 2), streaming: () => ["2"] });
  assert.match((await inside.screen.look(0)).unseen, /not popped out/);
  assert.match(inside.logs[0], /CANNOT see the stream/);
  // somebody who shared opts out: no picture from then is sent, though somebody else goes on sharing, and no new one is taken while they do
  const out = new Set();
  let sharers = ["2", "3"];
  const s = setup({ windows, streaming: () => sharers, mayKeep: (id) => !out.has(id) });
  s.screen.start();
  await s.settle();
  out.add("3");
  const barred = await s.screen.look(s.now());
  assert.ok(barred.shots.length === 2 && barred.shots.every((x) => /own window/.test(x.what)));
  assert.match(barred.unseen, /opted out/);
  // the only thing to see was their stream, and they opted out while the picture was being taken
  let asked = 0;
  const alone = await setup({ windows: windows.slice(1), streaming: () => ["3"], mayKeep: () => ++asked === 1 }).screen.look(0);
  assert.deepEqual(alone.shots, []);
  assert.match(alone.problem, /opted out/);
  sharers = ["2"];
  assert.deepEqual((await s.screen.look(s.now())).shots.map((x) => /stream/.test(x.what)), [false, false, true]);
});

test("it is on unless the config says otherwise, and the start notice says it only when the bot can see", () => {
  const base = { hubUrl: "https://x.y", discordUserId: "12345", whisperModel: "m" };
  assert.equal(checkConfig(base, {}).screen, true);
  for (const v of [false, "false", 0]) assert.equal(checkConfig({ ...base, screen: v }, {}).screen, false);
  assert.match(startText("Ann", null, true, true), /watches the game's window.*on Ann's screen; the latest pictures/);
  for (const args of [[true, false], [false, true]]) assert.doesNotMatch(startText("Ann", null, ...args), /pictures/);
});

/** stands in for the Windows helper process: JSON lines in and out, answered by `answer`; undefined is no answer */
function fakeHelper(answer) {
  const spawned = [];
  const spawn = (bin, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: false, requests: [] });
    child.kill = () => {
      child.killed = true;
      queueMicrotask(() => child.emit("close", null));
    };
    createInterface({ input: child.stdin }).on("line", async (line) => {
      const q = JSON.parse(line);
      child.requests.push(q);
      const a = await answer(q);
      if (a !== undefined) child.stdout.write(`${JSON.stringify({ n: q.n, ok: true, ...a })}\n`);
    });
    spawned.push({ bin, args, options, child });
    return child;
  };
  return { spawn, spawned };
}

/** a window as the Windows helper lists it: `app` is the process name, the title as Windows has it */
const listed = (app, title = "", id = 1, more = {}) => ({ id, app, title, width: 800, height: 600, minimized: false, ...more });

function pc({ windows = [listed("Lantern 3", "", 42)], locked = false, shot = (q) => ({ jpeg: Buffer.from(`window ${q.id}`).toString("base64") }), ...o } = {}) {
  const helper = fakeHelper((q) => (q.op === "list" ? { locked, windows } : shot(q)));
  const logs = [];
  const never = () => assert.fail("Windows runs no other program and writes no file");
  const screen = makeScreen({ games: GAMES, who: "Ann", platform: "win32", spawn: helper.spawn, exec: never, fs: { mkdtemp: never, readFile: never, rm: never }, log: (m) => logs.push(m), ...o });
  const requests = () => helper.spawned.flatMap((h) => h.child.requests);
  const shots = () => requests().filter((q) => q.op === "shot");
  return { screen, helper, logs, requests, shots };
}
const pictured = (seen) => seen.shots.map((x) => String(x.jpeg));

test("on Windows one hidden helper lists the windows and pictures the game's; no file is written; closing ends it", async () => {
  const s = pc();
  for (let i = 0; i < 2; i++) assert.deepEqual(pictured(await s.screen.look(0)), ["window 42"]);
  assert.equal(s.helper.spawned.length, 1);
  const { bin, args, options, child } = s.helper.spawned[0];
  assert.equal(bin, "powershell.exe");
  assert.match(args.at(-1), /screen-windows\.ps1$/);
  assert.equal(options.windowsHide, true);
  const { op, id, app, title, width } = s.shots()[0];
  assert.deepEqual({ op, id, app, title, width }, { op: "shot", id: 42, app: "Lantern 3", title: "", width: 1280 });
  s.screen.close();
  assert.equal(child.killed, true);
  await s.screen.look(0);
  assert.equal(s.helper.spawned.length, 1);
});

test("Windows' process names and Edge's titles are matched as a Mac's are; a page about the game still is not", async () => {
  const edge = "Microsoft\u200b Edge";
  const godot = "Godot_v4.6.2-stable_win64";
  for (const [app, title] of [
    ["Lantern 3", "Lantern 3 (DEBUG)"],
    [godot, "Lantern 3 (DEBUG)"],
    ["chrome", "Lantern 3 - Google Chrome"],
    ["msedge", `Lantern 3 - Profile 1 - ${edge}`],
    ["msedge", `Lantern 3 - [InPrivate] - ${edge}`],
    ["msedge", `Lantern 3 and 2 more pages - Personal - ${edge}`],
    ["msedge", `Lantern 3 by some-body - Work - ${edge}`],
    ["msedge", `Lantern 3 - ${edge}`],
    ["firefox", "Lantern 3 — Mozilla Firefox"],
    ["brave", "Lantern 3 - Brave"],
  ]) {
    const s = pc({ windows: [listed(app, title, 7)] });
    assert.deepEqual(pictured(await s.screen.look(0)), ["window 7"], `${app}: ${title}`);
    // the helper is asked for the window as Windows names it, so that it can tell whether it is still that one
    assert.deepEqual([s.shots()[0].app, s.shots()[0].title], [app, title]);
  }
  for (const [app, title] of [
    ["chrome", "Lantern 3 - Wikipedia - Google Chrome"],
    ["msedge", `Lantern 3 - Wikipedia - Personal - ${edge}`],
    ["msedge", `Lantern 3 - Google Docs - ${edge}`],
    ["msedge", `Lantern 3 - Wikipedia and 1 more page - Profile 1 - ${edge}`],
    [godot, "main.tscn - Lantern 3 - Godot Engine"],
    ["explorer", "Lantern 3"],
  ]) {
    const s = pc({ windows: [listed(app, title)] });
    assert.deepEqual((await s.screen.look(0)).shots, [], `${app}: ${title}`);
    assert.deepEqual(s.shots(), []);
  }
  for (const app of ["Discord", "DiscordPTB", "DiscordCanary"]) {
    const s = pc({ windows: [listed(app, "#general | Studio - Discord", 1), listed(app, "ann's stream", 2)], streaming: () => ["2"] });
    assert.deepEqual(pictured(await s.screen.look(0)), ["window 2"], app);
  }
});

test("a minimized window is never pictured, and when the only game window is minimized that is what it says", async () => {
  const down = { minimized: true };
  const only = pc({ windows: [listed("Lantern 3", "", 7, down)] });
  assert.match((await only.screen.look(0)).problem, /minimized/);
  assert.deepEqual(only.shots(), []);
  assert.match(only.logs[0], /CANNOT see the game: .*minimized/);
  assert.deepEqual(pictured(await pc({ windows: [listed("Lantern 3", "", 7, down), listed("Lantern 3", "", 8)] }).screen.look(0)), ["window 8"]);
  const main = listed("Discord", "#general | Studio - Discord", 1, down);
  const stream = pc({ windows: [listed("Lantern 3", "", 7), main, listed("Discord", "ann's stream", 2, down)], streaming: () => ["2"] });
  const seen = await stream.screen.look(0);
  assert.deepEqual(pictured(seen), ["window 7"]);
  assert.match(seen.unseen, /minimized/);
});

test("on Windows too it says why: screen locked, a black or empty picture", async () => {
  const locked = pc({ locked: true });
  assert.match((await locked.screen.look(0)).problem, /locked/);
  assert.deepEqual(locked.shots(), []);
  for (const [answer, why] of [[{ ok: false, error: "the picture came out black" }, /black/], [{ jpeg: "" }, /empty/]]) {
    const s = pc({ shot: () => answer });
    const seen = await s.screen.look(0);
    assert.deepEqual(seen.shots, []);
    assert.equal(seen.problem, "taking a picture of the game failed");
    assert.ok(s.logs.some((l) => why.test(l)), s.logs.join());
  }
});

test("a helper that does not answer in time is ended and another started; the first answer may take longer", async () => {
  let slow = 60;
  const helper = fakeHelper(() => (slow === null ? undefined : new Promise((r) => setTimeout(() => r({ locked: false, windows: [] }), slow))));
  const windows = makeWindowsScreen({ spawn: helper.spawn, timeoutMs: 20, startMs: 2_000 });
  assert.deepEqual((await windows.list()).windows, []); // it compiles first
  slow = null;
  await assert.rejects(windows.list(), /in time/);
  assert.equal(helper.spawned[0].child.killed, true);
  slow = 60;
  assert.deepEqual((await windows.list()).windows, []);
  assert.equal(helper.spawned.length, 2);
  windows.close();
});

test("Edge writes the profile's name into the title: a name the member gave is read from Edge, nothing else is taken", async () => {
  const state = JSON.stringify({ profile: { info_cache: { Default: { name: "Ann (work+home)" }, "Profile 1": { name: "" } } } });
  assert.deepEqual(edgeProfiles({ env: { LOCALAPPDATA: "/l" }, read: () => state }), ["Ann (work+home)"]);
  assert.deepEqual(edgeProfiles({ env: {}, read: () => state }), []);
  assert.deepEqual(edgeProfiles({ env: { LOCALAPPDATA: "/l" }, read: () => "not json" }), []);
  const titles = ["Lantern 3 - Ann (work+home) - Microsoft\u200b Edge", "Lantern 3 and 2 more pages - Ann (work+home) - Microsoft\u200b Edge", "Lantern 3 - Wikipedia - Microsoft\u200b Edge"];
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill() {} });
    child.stdin.on("data", (d) => {
      const { n } = JSON.parse(String(d));
      child.stdout.write(`${JSON.stringify({ n, ok: true, locked: false, windows: titles.map((title, id) => ({ id, app: "msedge", title, width: 800, height: 600 })) })}\n`);
    });
    return child;
  };
  const screen = makeWindowsScreen({ spawn, profiles: () => ["Ann (work+home)"] });
  const { windows } = await screen.list();
  screen.close();
  assert.deepEqual(windows.map((w) => Boolean(gameWindow([w], GAMES))), [true, true, false]);
});

test("one picture that fails does not take the other with it, and the log says it once", async () => {
  const main = listed("Discord", "#general | Studio - Discord", 41);
  const windows = [listed("Lantern 3", "", 42), main, listed("Discord", "ann's stream", 43)];
  for (const broken of [42, 43]) {
    const s = pc({ windows, streaming: () => ["2"], shot: (q) => (q.id === broken ? { ok: false, error: "the picture came out black" } : { jpeg: Buffer.from(`window ${q.id}`).toString("base64") }) });
    let seen;
    for (let i = 0; i < 2; i++) seen = await s.screen.look(0);
    assert.deepEqual(pictured(seen), [`window ${85 - broken}`]);
    if (broken === 42) assert.deepEqual([seen.problem, seen.partial], ["taking a picture of the game failed", true]);
    else assert.deepEqual([seen.problem, seen.unseen, seen.partial], [null, "taking a picture of it failed", undefined]);
    assert.equal(s.logs.filter((l) => /came out black/.test(l)).length, 1);
    s.screen.close();
  }
});

test("a browser page that another window wholly covers is not drawn, so it is not pictured and the bot says why", async () => {
  const page = { ...listed("chrome", "Lantern 3 - Google Chrome", 7), covered: true };
  const s = pc({ windows: [page] });
  const seen = await s.screen.look(0);
  assert.deepEqual(seen.shots, []);
  assert.match(seen.problem, /completely covered/);
  assert.deepEqual(s.shots(), []);
  s.screen.close();
});

test("a helper that never answered is not started again for half a minute", async () => {
  const helper = fakeHelper(() => undefined);
  let now = 1_000;
  const windows = makeWindowsScreen({ spawn: helper.spawn, startMs: 10, now: () => now });
  await assert.rejects(windows.list(), /in time/);
  now += 29_000;
  await assert.rejects(windows.list(), /in time/);
  assert.equal(helper.spawned.length, 1);
  now += 2_000;
  await assert.rejects(windows.list(), /in time/);
  assert.equal(helper.spawned.length, 2);
  windows.close();
});

test("when only the shared stream was found and its picture fails, the game's own reason is still the one given", async () => {
  const main = listed("Discord", "#general | Studio - Discord", 41);
  const stream = listed("Discord", "ann's stream", 43);
  for (const [game, why] of [
    [[listed("Lantern 3", "", 42, { minimized: true })], /minimized/],
    [[{ ...listed("chrome", "Lantern 3 - Google Chrome", 42), covered: true }], /completely covered/],
    [[], /no window of a studio game/],
  ]) {
    const s = pc({ windows: [...game, main, stream], streaming: () => ["2"], shot: () => ({ ok: false, error: "the picture came out black" }) });
    const seen = await s.screen.look(0);
    assert.deepEqual(seen.shots, []);
    assert.match(seen.problem, why);
    assert.equal(seen.unseen, "taking a picture of it failed");
    s.screen.close();
  }
});
