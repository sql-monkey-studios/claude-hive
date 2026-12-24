// Looking at the game (#635): the window list and the camera are faked. Every name is invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkConfig } from "../src/config.mjs";
import { startText } from "../src/notices.mjs";
import { gameWindow, makeScreen } from "../src/screen.mjs";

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

function setup({ allowed = true, windows = [win("Lantern 3", "", 42)], fail } = {}) {
  let now = 100_000;
  let shots = 0;
  const calls = [];
  const logs = [];
  const removed = [];
  const exec = (bin, args, _o, cb) => {
    calls.push([bin, ...args]);
    if (bin === fail) return cb(new Error("it broke"));
    cb(null, bin === "osascript" ? JSON.stringify({ allowed, windows }) : "");
  };
  const fs = { mkdtemp: async (p) => `${p}x`, readFile: async () => Buffer.from(`shot ${++shots}`), rm: async (d) => void removed.push(d) };
  const screen = makeScreen({ games: GAMES, exec, fs, dir: "/t", now: () => now, log: (m) => logs.push(m) });
  return { screen, calls, logs, removed, pass: (ms) => (now += ms), now: () => now };
}

test("a question gets the picture from when it began and one from now; files are deleted, and only that window is taken", async () => {
  const s = setup();
  s.screen.glance();
  const since = s.now();
  s.pass(4_000);
  s.screen.glance(); // they went on speaking: not the moment of the question
  s.pass(500);
  const seen = await s.screen.look(since);
  assert.deepEqual(seen.map((v) => v.at), [100_000, 104_500]);
  const shots = s.calls.filter((c) => c[0] === "screencapture");
  assert.ok(shots.length === 3 && shots.every((c) => c.includes("-l42")));
  assert.equal(s.removed.length, 3);
});

test("no game window, no permission or a failure: no picture is taken or sent, and a fault is logged once", async () => {
  const none = setup({ windows: [win("Mail", "Inbox")] });
  assert.deepEqual(await none.screen.look(0), []);
  assert.equal(none.logs.length, 0);
  const denied = setup({ allowed: false });
  const broken = setup({ fail: "screencapture" });
  for (const s of [denied, broken]) {
    assert.deepEqual(await s.screen.look(0), []);
    assert.deepEqual(await s.screen.look(0), []);
    assert.equal(s.logs.length, 1);
    assert.match(s.logs[0], /WITHOUT seeing/);
  }
  for (const s of [none, denied]) assert.ok(!s.calls.some((c) => c[0] === "screencapture"));
});

test("it is on unless the config says otherwise, and the start notice says it only when the bot can see", () => {
  const base = { hubUrl: "https://x.y", discordUserId: "12345", whisperModel: "m" };
  assert.equal(checkConfig(base, {}).screen, true);
  for (const v of [false, "false", 0]) assert.equal(checkConfig({ ...base, screen: v }, {}).screen, false);
  assert.match(startText("Ann", null, true, true), /pictures of the game window on Ann's screen/);
  for (const args of [[true, false], [false, true]]) assert.doesNotMatch(startText("Ann", null, ...args), /pictures/);
});
