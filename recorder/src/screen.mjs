// The bot watches the game (#635): while a call is recorded, a picture of the studio game's own window on the recording computer
// every few seconds, for any question asked in the call. On unless `"screen": false` in that member's config (owner, 2026-12-24); on
// macOS and Windows (#711); only a game's window, or a stream popped out of Discord while somebody in the call shares one: never the
// whole screen or another app. The pictures stay in memory, half a minute's worth, and leave this computer only with a question.
// When it cannot see the game it knows why, so that the bot can say so. The system gives two things, the list of windows and a
// picture of one of them (here for macOS, screen-windows.mjs for Windows); everything else is the same on both.
import { execFile as nodeExecFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeWindowsScreen } from "./screen-windows.mjs";

/** enough to read a game's text, small enough to be quick */
const WIDTH = 1280;
const TIMEOUT_MS = 3_000;
const EVERY_MS = 2_500;
/** half a minute */
const KEEP = 12;
/** besides the newest picture, a question gets the one from when it began and one from this long before, for "what was that?" */
const BEFORE_MS = 8_000;
const BARRED = "streams are not looked at when somebody who opted out shares";
const STREAM = "the stream somebody shares in Discord";
const FAILED = "taking a picture of the game failed";
const COVERED = "the game's page in the browser is completely covered there, by another window or by being off the screen, so the browser is not drawing it";
/** a picture taken this far from the moment asked for is not of that moment */
const NEAR_MS = 3_000;

// every window on the screen, front to back; whether this program may take pictures of windows (macOS asks the member the first time)
const LIST = `
ObjC.import("CoreGraphics");
ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
ObjC.bindFunction("CGRequestScreenCaptureAccess", ["bool", []]);
ObjC.bindFunction("CGSessionCopyCurrentDictionary", ["@", []]);
function run() {
  const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || [];
  const session = ObjC.deepUnwrap($.CGSessionCopyCurrentDictionary()) || {};
  return JSON.stringify({
    locked: Boolean(session.CGSSessionScreenIsLocked),
    allowed: Boolean($.CGPreflightScreenCaptureAccess() || $.CGRequestScreenCaptureAccess()),
    windows: all.map((w) => ({ id: w.kCGWindowNumber, app: w.kCGWindowOwnerName || "", title: w.kCGWindowName || "", width: w.kCGWindowBounds.Width, height: w.kCGWindowBounds.Height })),
  });
}`;

/** whether macOS lets this program take pictures of windows; `ask` shows its question, once. null: it could not be found out */
export function screenAllowed({ ask = false, exec = nodeExecFile } = {}) {
  const script = `
ObjC.import("CoreGraphics");
ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
ObjC.bindFunction("CGRequestScreenCaptureAccess", ["bool", []]);
function run() { return String(Boolean($.CGPreflightScreenCaptureAccess()${ask ? " || $.CGRequestScreenCaptureAccess()" : ""})); }`;
  return new Promise((r) => exec("osascript", ["-l", "JavaScript", "-e", script], { timeout: TIMEOUT_MS }, (e, out) => r(e ? null : String(out).trim() === "true")));
}

const plain = (s) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const BROWSERS = new Set(["googlechrome", "safari", "firefox", "arc", "microsoftedge", "bravebrowser"]);
const BROWSER_END = / [-–—] (?:Google Chrome|Mozilla Firefox|Microsoft\W*Edge|Brave)(?: [-–—(].*)?$/;

/** the front window that is one of `games` (names), or null: the game's own app, a run from Godot, or its page in a browser */
export function gameWindow(windows, games) {
  const names = games.map(plain).filter(Boolean);
  return (
    windows.find(({ app, title, width, height }) => {
      if (width < 200 || height < 150) return false;
      const owner = plain(app);
      if (names.includes(owner)) return true;
      // not the editor, whose title has the scene and "Godot Engine" in it
      if (owner.startsWith("godot")) return names.some((n) => plain(title) === n || plain(title) === `${n}debug`);
      // the game's own page is called "Match 3" or "Match 3 by somebody", then perhaps the browser's name; anything else after the
      // name is a page about the game, or about something else with that name
      return BROWSERS.has(owner) && names.includes(plain(title.replace(BROWSER_END, "").replace(/ by (?:(?! [-–—|·] ).)+$/, "")));
    }) ?? null
  );
}

/**
 * a stream popped out of Discord into its own window, or null. Never Discord's main window ("#general | Studio - Discord"): it shows
 * messages. So that window has to be there too, known by its name, and any other with "Discord" in its title or none is not taken
 */
export function discordStream(windows) {
  const all = windows.filter((w) => w.app === "Discord");
  if (!all.some((w) => /[-–—|] Discord$/.test(w.title.trim()))) return null;
  return all.find(({ title, width, height, minimized }) => !minimized && width >= 200 && height >= 150 && title.trim() !== "" && !/discord|\|/i.test(title)) ?? null;
}

/** the names of the games among the checkouts: the folder's and the one in project.godot, which its window has */
export async function gameNames(repos, read = readFile) {
  const names = [];
  for (const r of repos) {
    const project = await read(join(r.dir, "project.godot"), "utf8").catch(() => null);
    if (project === null) continue;
    names.push(r.name);
    const title = /^config\/name="([^"]+)"/m.exec(project)?.[1];
    if (title) names.push(title);
  }
  return names;
}

/** macOS' list of windows and its picture of one, through the system's own tools */
function macScreen({ exec, fs, dir }) {
  const run = (bin, args) =>
    new Promise((resolve, reject) => exec(bin, args, { timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(String(out)))));
  return {
    list: async () => JSON.parse(await run("osascript", ["-l", "JavaScript", "-e", LIST])),
    async shoot(w) {
      const work = await fs.mkdtemp(join(dir, "hive-look-"));
      try {
        const file = join(work, "game.jpg");
        await run("screencapture", ["-x", "-o", "-t", "jpg", `-l${w.id}`, file]);
        await run("sips", ["--resampleWidth", String(WIDTH), "-s", "formatOptions", "70", file]);
        return await fs.readFile(file);
      } finally {
        await fs.rm(work, { recursive: true, force: true }).catch(() => {});
      }
    },
    close() {},
  };
}

/**
 * @param o.games      gameNames
 * @param o.who        the member whose computer this is
 * @param o.streaming  () => the user ids of those in the call who share their screen in Discord
 * @param o.allowed    (userId) => whether they did not opt out. Whose stream a window shows cannot be told, so one of them is enough
 * @returns start() to watch, look(since) for a question that began at `since`, close(). look gives {who, shots: [{at, jpeg, what}],
 *          problem, unseen}: the pictures, oldest first, why the game cannot be seen right now, and why a shared stream cannot, or null
 */
export function makeScreen({ games, who, streaming = () => [], allowed: mayKeep = () => true, platform = process.platform, exec = nodeExecFile, spawn, fs = { mkdtemp, readFile, rm }, dir = tmpdir(), now = Date.now, timers = { setTimeout, clearTimeout }, log = () => {} }) {
  let kept = []; // [{at, shots}]
  let timer = null;
  let closed = false;
  let said = null;
  let failures = new Set(); // what failed in the last look, so that the log says each once
  const system = platform === "darwin" ? macScreen({ exec, fs, dir }) : platform === "win32" ? makeWindowsScreen({ width: WIDTH, spawn }) : null;

  /** {shots, problem}; never throws */
  async function see() {
    if (!system) return { shots: [], problem: "seeing the game works only when a Mac or a Windows PC records the call" };
    const at = now();
    try {
      // only macOS asks the member whether windows may be pictured
      const { allowed = true, locked, windows } = await system.list();
      if (!allowed) return { shots: [], problem: "macOS does not let the recorder take pictures of windows: allow it in System Settings, Privacy and Security, Screen Recording" };
      if (locked) return { shots: [], problem: "that computer's screen is locked" };
      const sharers = streaming();
      const shared = sharers.length > 0;
      const barred = !sharers.every(mayKeep);
      // a minimized window has nothing to picture, and a browser does not draw a page that is wholly covered: what it gave would be old
      const open = windows.filter((w) => !w.minimized && !w.covered);
      const found = [
        { w: gameWindow(open, games), what: "the game's own window" },
        { w: shared && !barred ? discordStream(windows) : null, what: STREAM, sharers },
      ].filter((f) => f.w);
      const poppedDown = () => discordStream(windows.map((w) => ({ ...w, minimized: false })));
      const unseen = shared && !found.some((f) => f.what === STREAM) ? (barred ? BARRED : poppedDown() ? "the window it is popped out into is minimized" : "it is not popped out into its own window beside Discord's main one") : null;
      // one picture that fails does not take the other with it
      const taken = await Promise.allSettled(found.map(async (f) => ({ at, jpeg: await system.shoot(f.w), what: f.what, sharers: f.sharers ?? [] })));
      const shots = taken.filter((t) => t.status === "fulfilled").map((t) => t.value);
      const failed = taken.flatMap((t, i) => (t.status === "rejected" ? [{ what: found[i].what, why: reason(t.reason) }] : []));
      say(failed.map((f) => `taking a picture of ${f.what} failed: ${f.why}`));
      const streamFailed = failed.some((f) => f.what === STREAM);
      let problem = null;
      if (!found.some((f) => f.what !== STREAM) && !shots.length) {
        const missing = "no window of a studio game is open and visible there; it may be closed, minimized or on another desktop";
        const drawn = windows.filter((w) => !w.minimized);
        problem = gameWindow(drawn, games) ? COVERED : gameWindow(windows, games) ? "the game's window is minimized there" : missing;
      } else if (failed.some((f) => f.what !== STREAM)) problem = FAILED;
      return { shots, problem, unseen: streamFailed ? "taking a picture of it failed" : unseen };
    } catch (e) {
      say([`${FAILED}: ${reason(e)}`]);
      return { shots: [], problem: FAILED };
    }
  }

  const reason = (e) => (e instanceof Error ? e.message.trim().split("\n").at(-1) : String(e));
  function say(lines) {
    for (const line of lines) if (!failures.has(line) && !closed) log(line);
    failures = new Set(lines);
  }

  /** see(), said in the log whenever it changes: a bot that went blind is not found out by asking it */
  async function take() {
    const seen = await see();
    const state = `${seen.problem ? `the bot CANNOT see the game: ${seen.problem}` : `the bot sees ${seen.shots.map((x) => x.what).join(" and ")}`}${seen.unseen ? `; it CANNOT see the stream shared in Discord: ${seen.unseen}` : ""}`;
    if (state !== said && !closed) log(state);
    said = state;
    return seen;
  }

  async function watch() {
    const { shots } = await take();
    if (closed) return;
    if (shots.length) kept = [...kept, { at: shots[0].at, shots }].slice(-KEEP);
    timer = timers.setTimeout(() => void watch(), EVERY_MS);
    timer.unref?.();
  }

  const near = (at) => kept.filter((k) => Math.abs(k.at - at) <= NEAR_MS).sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0];

  return {
    start: () => void watch(),
    async look(since) {
      const earlier = [near(since - BEFORE_MS), near(since)].filter(Boolean);
      const { shots, problem, unseen = null } = await take();
      // somebody who shared when a picture was taken may have opted out since, also while the newest was
      const all = [...new Set(earlier)].flatMap((k) => k.shots).concat(shots);
      const may = all.filter((x) => x.sharers.every(mayKeep));
      const nothing = !may.length && all.length > 0;
      // `partial`: the problem is with one picture only, and another one is of right now
      const partial = !nothing && problem && shots.length ? { partial: true } : {};
      return { who, shots: may, problem: nothing ? BARRED : problem, unseen: may.length < all.length ? BARRED : unseen, ...partial };
    },
    close() {
      closed = true;
      timers.clearTimeout(timer);
      system?.close();
      kept = [];
    },
  };
}
