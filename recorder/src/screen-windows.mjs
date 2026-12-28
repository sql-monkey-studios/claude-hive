// Windows' side of watching the game (screen.mjs, #711): the list of windows and a picture of one, from one PowerShell process that
// stays running (screen-windows.ps1) and is spoken to in JSON lines, since starting one for every picture is too slow. No window
// of its own shows and no file is written: the picture comes back in the answer.
import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./screen-windows.ps1", import.meta.url));
const TIMEOUT_MS = 3_000;
/** a helper's first answer: it compiles its code before it gives one */
const START_MS = 20_000;
/** a helper that never answered is not started again sooner: starting one compiles its code, again and again it would be felt */
const RESTART_MS = 30_000;

// Windows names a window's program by its process; these become the names the shared matching knows. Any other keeps its own
const APPS = { chrome: "Google Chrome", msedge: "Microsoft Edge", firefox: "Firefox", brave: "Brave Browser", discord: "Discord", discordptb: "Discord", discordcanary: "Discord" };
// Edge puts how many other tabs there are, and its profile, between the page's title and its own name (which has a zero-width
// space in it). Only the names of profiles are taken there: taking anything would take "Match 3 - Wikipedia" for the game
const OWN_PROFILES = ["Personal", "Work", "School", "Guest", "Profile \\d+", "\\[InPrivate\\]", "\\[Guest\\]"];
const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const edgeEnd = (profiles) => new RegExp(`(?: and \\d+ more pages?)?(?: - (?:${[...OWN_PROFILES, ...profiles.map(literal)].join("|")}))? - Microsoft\\W*Edge$`);

/** the names the member's Edge profiles have, which Edge writes into a window's title; none when Edge cannot say */
export function edgeProfiles({ env = process.env, read = readFileSync } = {}) {
  try {
    const state = JSON.parse(read(join(env.LOCALAPPDATA, "Microsoft", "Edge", "User Data", "Local State"), "utf8"));
    return Object.values(state.profile.info_cache).map((p) => p.name).filter((n) => typeof n === "string" && n !== "");
  } catch {
    return [];
  }
}

/** {list(), shoot(window), close()}: list gives {locked, windows}, front to back; shoot a JPEG of a listed window, `width` wide */
export function makeWindowsScreen({ width = 1280, quality = 70, spawn = nodeSpawn, timeoutMs = TIMEOUT_MS, startMs = START_MS, restartMs = RESTART_MS, profiles = edgeProfiles, now = Date.now } = {}) {
  let helper = null; // {child, waiting: Map(request number to {resolve, reject}), ready, noise, stop(why)}
  let closed = false;
  let asked = 0;
  let broken = null; // {until, error}: the last helper ended before it ever answered
  let edge = null; // read once, with the first list

  function start() {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const mine = { child, waiting: new Map(), ready: false, noise: "" };
    const end = (e) => {
      if (mine.ended) return; // killing it says it ended once more
      mine.ended = true;
      if (helper === mine) helper = null; // the next request starts another
      if (!mine.ready) broken = { until: now() + restartMs, error: e };
      for (const w of mine.waiting.values()) w.reject(e);
      mine.waiting.clear();
    };
    mine.stop = (why) => {
      end(new Error(why));
      child.kill();
    };
    child.on("error", end);
    child.on("close", (code) => end(new Error(`the window helper ended (${code})${mine.noise ? `: ${mine.noise.replace(/\s+/g, " ")}` : ""}`)));
    child.stdin.on("error", () => {}); // it has ended, which "close" tells
    child.stderr.on("data", (d) => (mine.noise = `${mine.noise}${d}`.slice(-300).trim()));
    createInterface({ input: child.stdout }).on("line", (line) => {
      let answer;
      try {
        answer = JSON.parse(line);
      } catch {
        return;
      }
      const w = mine.waiting.get(answer.n);
      if (!w) return;
      mine.waiting.delete(answer.n);
      mine.ready = true;
      answer.ok ? w.resolve(answer) : w.reject(new Error(answer.error));
    });
    // the recorder must be able to end while it runs; it ends by itself when its input closes
    for (const x of [child, child.stdin, child.stdout, child.stderr]) x.unref?.();
    return mine;
  }

  function ask(request) {
    if (closed) return Promise.reject(new Error("the window helper is closed"));
    if (!helper && broken && now() < broken.until) return Promise.reject(broken.error);
    const mine = (helper ??= start());
    const n = ++asked;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => mine.stop("the window helper did not answer in time"), mine.ready ? timeoutMs : startMs);
      const done = (settle) => (value) => {
        clearTimeout(timer);
        settle(value);
      };
      mine.waiting.set(n, { resolve: done(resolve), reject: done(reject) });
      mine.child.stdin.write(`${JSON.stringify({ n, ...request })}\n`);
    });
  }

  return {
    async list() {
      const { locked, windows } = await ask({ op: "list" });
      edge ??= edgeEnd(profiles());
      return {
        locked,
        windows: windows.map((w) => {
          const process = w.app.toLowerCase();
          // `own` is the window as Windows names it: the helper pictures it only while it is still that
          return { ...w, app: APPS[process] ?? w.app, title: process === "msedge" ? w.title.replace(edge, " - Microsoft Edge") : w.title, own: { app: w.app, title: w.title } };
        }),
      };
    },
    async shoot(w) {
      const { jpeg } = await ask({ op: "shot", id: w.id, ...w.own, width, quality });
      const picture = Buffer.from(jpeg, "base64");
      if (!picture.length) throw new Error("the picture came out empty");
      return picture;
    },
    close() {
      closed = true;
      helper?.stop("the window helper is closed");
    },
  };
}
