// The one health light (issue #180): green / amber / red, rolled up from signals the hub already has. Pure: no I/O, `now` passed in.
// Red = something needs a person or the TM now; amber = degraded but handled; green = silence. The owner is pinged only for red
// that lasts (nextEpisode), once per episode.
import { beaconIsStale, beaconSeen, etStamp, paceWhy } from "./pace.js";
import type { TmReason } from "./tmliveness.js";
import type { Usage } from "./types.js";

export type HealthLevel = "green" | "amber" | "red";

export interface HealthReason {
  level: "amber" | "red";
  /** stable id, for tests and for telling one problem from another */
  key: string;
  text: string;
  /** the project it belongs to, set only when the light covers more than one project */
  scope?: string;
}

export interface Health {
  level: HealthLevel;
  /** the one plain-language line for when it is not green; null when green */
  line: string | null;
  /** worst first */
  reasons: HealthReason[];
}

/** a switched-in account's machine, as the hub hears it */
export interface HealthMachine {
  handle: string;
  /** epoch s of its last HELLO or USAGE */
  lastSeen: number | null;
  usage: Usage | null;
}

export interface HealthProject {
  id: string;
  name: string;
  /** the tmHolder verdict for this project */
  tm: { holder: string | null; reason: TmReason };
  fires: { id: string; time: number; from: string; text: string }[];
  /** updatedAt = epoch s of the PR's last change (a label counts) */
  prs: { number: number; title: string; state: string; draft: boolean; updatedAt: number | null }[];
  /** stalls the TM itself reported and is handling (an account idle with ready work) */
  stalls: { handle: string; reason: string | null }[];
}

export interface HealthFacts {
  now: number;
  machines: HealthMachine[];
  projects: HealthProject[];
  /** a daemon whose supervisor is crash-loop backing off (issue #219: the beacon's bo=, filled by the store). Amber once it has lasted
   *  BACKOFF_AMBER_SEC, red past BACKOFF_RED_SEC; `since` (epoch s) absent counts as the amber age. */
  backoff?: { handle: string; daemon: string; since?: number }[];
  /** failed weekly recovery drills (red): one per machine whose beacon carries drill=fail (issue #181), filled by the store */
  drills?: { key: string; text: string }[];
  /** machines not running the hive code on their game's main (filled by the store from the beacon's hive= and each game's MANIFEST):
   *  modified = hand-edited hive files (red at once: such a checkout cannot fast-forward); old = another version; unreported = a beacon
   *  with no version (code older than version reporting). old and unreported are amber for CODE_RED_SEC from `since`, then red. */
  /** reasons computed elsewhere (fix verification: verify.ts), added as they are */
  extra?: HealthReason[];
  code?: { handle: string; game?: string; state: "old" | "modified" | "unreported" | "nomanifest"; version: string | null; since: number }[];
}

/** a FIRE stays red this long (the hive log shows 24 h; a day-old fire is history) */
export const FIRE_RED_SEC = 6 * 3600;
/** a review-passed, non-draft PR that has sat this long unmerged is a stuck merge */
export const MERGE_STUCK_SEC = 2 * 3600;
/** a daemon backing off this long is a crash loop, not a blip: amber (the beacon already waits 3 min before it reports one) */
export const BACKOFF_AMBER_SEC = 3 * 60;
/** backing off this long (the supervisor's longest wait is 30 min) means the daemon is down: red, like any red that lasts */
export const BACKOFF_RED_SEC = 30 * 60;
/** a machine off its game's main hive code this long is not updating itself: red (the watchdog pulls every few minutes) */
export const CODE_RED_SEC = 30 * 60;
/** a window this full (% used, before its reset) is near its cap */
export const QUOTA_NEAR_PCT = 90;

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export function rollup(f: HealthFacts): Health {
  const { now } = f;
  const out: HealthReason[] = [];
  const multi = f.projects.length > 1;
  const add = (level: "amber" | "red", key: string, text: string, scope?: string) =>
    out.push({ level, key, text, ...(multi && scope ? { scope } : {}) });

  // a live TM ticks before it beacons (hourly), so its own beacon is not called stale
  const liveTm = new Set(f.projects.filter((p) => p.tm.reason === "leased" || p.tm.reason === "takeover").map((p) => p.tm.holder?.toLowerCase()));

  const down = new Set<string>();
  for (const m of f.machines) {
    const seen = m.usage ? beaconSeen(m.usage, m.lastSeen) : m.lastSeen;
    if (beaconIsStale(seen, now) && !liveTm.has(m.handle.toLowerCase())) {
      add("red", `machine-down:${m.handle}`, seen === null ? `${m.handle}'s machine has never reported` : `${m.handle}'s machine is offline (silent since ${etStamp(seen, now)})`);
      down.add(m.handle.toLowerCase());
      continue;
    }
    const u = m.usage;
    if (!u) continue;
    if (u.tmCrash) add("amber", `tm-crash:${m.handle}`, `${m.handle}'s headless claude session is crash-looping (${u.tmCrash} short passes in a row); it holds no triagemaster lease`);
    if (u.throttled) add("amber", `machine-throttled:${m.handle}`, `${m.handle}'s machine is throttled${u.throttleWhy ? ` (${u.throttleWhy.replace(/,/g, ", ")})` : ""}`);
    else if (u.pace === "UNKNOWN") add("amber", `pace-unknown:${m.handle}`, `${m.handle}: pace unknown (${paceWhy(u.paceWhy)})`);
    else {
      const near = (used: number | null, reset: string | null) => used !== null && used >= QUOTA_NEAR_PCT && !!reset && Date.parse(reset) / 1000 > now;
      if (near(u.weekly, u.weeklyReset)) add("amber", `quota:${m.handle}:weekly`, `${m.handle} has used ${u.weekly}% of the weekly quota`);
      else if (near(u.fiveHour, u.fiveHourReset)) add("amber", `quota:${m.handle}:5h`, `${m.handle} has used ${u.fiveHour}% of the 5-hour quota`);
    }
  }
  for (const b of f.backoff ?? []) {
    if (down.has(b.handle.toLowerCase())) continue; // an offline machine's last beacon says nothing about now
    const age = b.since === undefined ? BACKOFF_AMBER_SEC : now - b.since;
    if (age < BACKOFF_AMBER_SEC) continue;
    const key = `backoff:${b.handle}:${b.daemon}`, mins = Math.floor(age / 60);
    if (age >= BACKOFF_RED_SEC) add("red", key, `${b.handle}'s ${b.daemon} has been crash-looping for ${mins} min and is stopped`);
    else add("amber", key, `${b.handle}'s ${b.daemon} keeps crashing and is backing off (${mins} min)`);
  }

  for (const c of f.code ?? []) {
    if (down.has(c.handle.toLowerCase())) continue; // an offline machine is already red
    const key = `old-code:${c.handle}${c.game ? `:${c.game}` : ""}`, age = now - c.since, mins = Math.floor(age / 60);
    const where = c.game ? `${c.handle}'s ${c.game} checkout` : `${c.handle}'s machine`;
    if (c.state === "modified")
      add("red", key, `${where} runs hand-edited hive files (${c.version ?? "?"}), so it cannot update itself: move the edit into claude-hive and reset the checkout`);
    else if (age >= CODE_RED_SEC)
      add("red", key, c.state === "unreported"
        ? `${where} runs hive code too old to report its version (${mins} min): it is not updating`
        : c.state === "nomanifest"
          ? `${where} has no usable hive MANIFEST (${mins} min): re-run claude-hive's install.sh there`
          : `${where} has run old hive code (${c.version}) for ${mins} min: it is not updating`);
    else if (c.state === "nomanifest") add("amber", key, `${where} has no usable hive MANIFEST: re-run claude-hive's install.sh there`);
    else add("amber", key, `${where} is not on its game's hive code yet (${c.version ?? "no version"}); it updates within minutes`);
  }

  for (const p of f.projects) {
    if (p.tm.reason === "leased" || p.tm.reason === "takeover") {
      /* alive */
    } else if (p.tm.reason === "eligible") add("amber", `tm-quiet:${p.id}`, `${p.tm.holder ?? "the triagemaster"} is not ticking as triagemaster`, p.name);
    else add("red", `tm-down:${p.id}`, "no triagemaster is alive", p.name);
    for (const x of p.fires) {
      if (now - x.time <= FIRE_RED_SEC) add("red", `fire:${p.id}:${x.id}`, `FIRE from ${x.from}: ${short(x.text, 100)}`, p.name);
    }
    for (const pr of p.prs) {
      if (pr.state === "review passed" && !pr.draft && pr.updatedAt !== null && now - pr.updatedAt >= MERGE_STUCK_SEC)
        add("red", `merge-stuck:${p.id}:${pr.number}`, `PR #${pr.number} passed review ${Math.floor((now - pr.updatedAt) / 3600)}h ago and has not merged`, p.name);
    }
    for (const s of p.stalls) add("amber", `stall:${p.id}:${s.handle}`, `${s.handle} is idle with ready work${s.reason ? ` (${short(s.reason, 80)})` : ""}; the TM is on it`, p.name);
  }
  for (const d of f.drills ?? []) add("red", `drill:${d.key}`, `recovery drill failed: ${d.text}`);
  for (const x of f.extra ?? []) add(x.level, x.key, x.text, x.scope);

  const reasons = [...out.filter((r) => r.level === "red"), ...out.filter((r) => r.level === "amber")];
  if (!reasons.length) return { level: "green", line: null, reasons };
  const first = reasons[0];
  const head = `${first.scope ? `${first.scope}: ` : ""}${first.text}`;
  return { level: first.level, line: reasons.length > 1 ? `${head} (+${reasons.length - 1} more)` : head, reasons };
}

/** one red episode's bookkeeping, so the owner hears about a red once */
export interface Episode {
  /** epoch s the current red began; null when none */
  redSince: number | null;
  /** epoch s it first stopped being red; null while red */
  clearSince: number | null;
  pinged: boolean;
}
export const NO_EPISODE: Episode = { redSince: null, clearSince: null, pinged: false };
/** red this long without the TM clearing it is worth the owner's attention */
export const RED_PING_AFTER_SEC = 30 * 60;
/** an episode ends only after this long out of red, so a flap between red and amber is one episode */
export const RED_CLEAR_SEC = 10 * 60;

export function nextEpisode(prev: Episode, level: HealthLevel, now: number): { episode: Episode; ping: boolean } {
  if (level === "red") {
    const redSince = prev.redSince ?? now;
    const ping = !prev.pinged && now - redSince >= RED_PING_AFTER_SEC;
    return { episode: { redSince, clearSince: null, pinged: prev.pinged || ping }, ping };
  }
  if (prev.redSince === null) return { episode: prev, ping: false };
  const clearSince = prev.clearSince ?? now;
  if (now - clearSince >= RED_CLEAR_SEC) return { episode: NO_EPISODE, ping: false };
  return { episode: { ...prev, clearSince }, ping: false };
}
