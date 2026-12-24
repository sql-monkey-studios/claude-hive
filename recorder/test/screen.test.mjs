// Looking at the game (#635): the window list and the camera are faked. Every name is invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkConfig } from "../src/config.mjs";
import { startText } from "../src/notices.mjs";
import { discordStream, gameWindow, makeScreen } from "../src/screen.mjs";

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
    [{ platform: "win32" }, /only when a Mac/],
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
