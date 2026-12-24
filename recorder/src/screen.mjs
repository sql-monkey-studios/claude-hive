// What the member who runs the recorder is looking at (#635): pictures of a studio game's own window on this computer, for a
// question that member asks. On unless `"screen": false` in their config (owner, 2026-12-24); only macOS, only a window that is one of the games (never
// the whole screen, another app, or Discord). One picture is taken when they begin to speak, since the question reaches the bot
// seconds later, and one when it does. They stay in memory, a few seconds' worth, and leave this computer only with a question.
import { execFile as nodeExecFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** enough to read a game's text, small enough to be quick */
const WIDTH = 1280;
const TIMEOUT_MS = 3_000;
/** speech starts again after every short pause: no more than one picture in this time */
const APART_MS = 1_000;
const KEEP = 6;
const KEEP_MS = 60_000;
/** a picture taken this far from the moment the question began is not of that moment */
const NEAR_MS = 2_500;

// every window on the screen, front to back; whether this program may take pictures of windows (macOS asks the member the first time)
const LIST = `
ObjC.import("CoreGraphics");
ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
ObjC.bindFunction("CGRequestScreenCaptureAccess", ["bool", []]);
function run() {
  const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || [];
  return JSON.stringify({
    allowed: Boolean($.CGPreflightScreenCaptureAccess() || $.CGRequestScreenCaptureAccess()),
    windows: all.map((w) => ({ id: w.kCGWindowNumber, app: w.kCGWindowOwnerName || "", title: w.kCGWindowName || "", width: w.kCGWindowBounds.Width, height: w.kCGWindowBounds.Height })),
  });
}`;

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

/** `glance()` when the member begins to speak; `look(since)` for a question that began at `since`: [{at, jpeg}], oldest first */
export function makeScreen({ games, exec = nodeExecFile, fs = { mkdtemp, readFile, rm }, dir = tmpdir(), now = Date.now, log = () => {} }) {
  let kept = [];
  let last = -Infinity;
  const said = new Set();
  const once = (m) => said.has(m) || (said.add(m), log(m));
  const run = (bin, args) =>
    new Promise((resolve, reject) => exec(bin, args, { timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(String(out)))));

  async function take() {
    const at = now();
    let work = null;
    try {
      const { allowed, windows } = JSON.parse(await run("osascript", ["-l", "JavaScript", "-e", LIST]));
      if (!allowed) {
        once("macOS does not let this terminal take pictures of windows (System Settings, Privacy & Security, Screen Recording), so the bot answers WITHOUT seeing the game");
        return null;
      }
      const w = gameWindow(windows, games);
      if (!w) return null;
      work = await fs.mkdtemp(join(dir, "hive-look-"));
      const file = join(work, "game.jpg");
      await run("screencapture", ["-x", "-o", "-t", "jpg", `-l${w.id}`, file]);
      await run("sips", ["--resampleWidth", String(WIDTH), "-s", "formatOptions", "70", file]);
      return { at, jpeg: await fs.readFile(file) };
    } catch (e) {
      once(`could not take a picture of the game, so the bot answers WITHOUT seeing it: ${e instanceof Error ? e.message.trim().split("\n").at(-1) : e}`);
      return null;
    } finally {
      if (work) await fs.rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    glance() {
      if (now() - last < APART_MS) return;
      last = now();
      const shot = { at: last, taken: take() };
      kept = [...kept.filter((k) => last - k.at < KEEP_MS), shot].slice(-KEEP);
    },
    async look(since) {
      const near = kept.filter((k) => Math.abs(k.at - since) <= NEAR_MS).sort((a, b) => Math.abs(a.at - since) - Math.abs(b.at - since))[0];
      return (await Promise.all([near?.taken, take()])).filter(Boolean);
    },
    close: () => void (kept = []),
  };
}
