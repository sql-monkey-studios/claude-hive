// Automatic releases and auto-upgrade (spec core.md section 10, #521, #593): with the hive setting on, the hub tags green
// main as the next release, has one machine try it, and then moves the hive's pin; the machines upgrade themselves to it.
// It never downgrades, and a hive with the setting off is never touched. Every failure is logged and tried again on the
// next run; the rollout's state is hive.json's `trial`, so a hub restart loses nothing.
import { RELEASE_RE } from "../../shared/types.js";
import { parseHiveSettings, rolloutOf, type HiveSettings, type ReleaseTrial } from "../../shared/core/config.js";
import { isMachineCode } from "../verify.js";
import type { CheckRow } from "./live-store.js";
import type { Parsed } from "../../shared/core/protocol.js";

/** where release tags come from: the repo the machines clone a release from (core/src/release.ts CLAUDE_HIVE_GIT) */
export const RELEASE_REPO = "sql-monkey-studios/claude-hive";
/** how often the hub looks for a newer tag */
export const AUTO_UPGRADE_MS = 10 * 60_000;

/** semver order of two release tags (vX.Y.Z or vX.Y.Z-pre): negative, zero or positive; a release beats its prereleases */
export function compareRelease(a: string, b: string): number {
  const split = (t: string) => {
    const [core, pre] = t.slice(1).split(/-(.*)/s) as [string, string | undefined];
    return { nums: core.split(".").map(Number), pre: pre === undefined ? null : pre.split(".") };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i]! - y.nums[i]!;
  if (x.pre === null || y.pre === null) return x.pre === y.pre ? 0 : x.pre === null ? 1 : -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (!pn && p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** the newest release tag among `tags` (others ignored), or null when there is none */
export function newestRelease(tags: string[]): string | null {
  return tags.filter((t) => RELEASE_RE.test(t)).reduce<string | null>((best, t) => (best === null || compareRelease(t, best) > 0 ? t : best), null);
}

/** the tag after `tag`: its last number plus one (v2.0.0-alpha.20 → v2.0.0-alpha.21) */
export const nextRelease = (tag: string): string => tag.replace(/(\d+)(?!.*\d)/, (n) => String(Number(n) + 1));

/** the last release whose machines do not know a trial (#593): up to it the pin moves for every machine at once */
export const LAST_WITHOUT_TRIAL = "v2.0.0-alpha.20";

/** a machine as the rollout sees it: its newest report in this hive */
export interface RolloutMachine {
  machineId: string;
  login: string;
  release: string;
  /** when that report arrived, epoch ms */
  reportedAt: number;
  /** false once it has stopped reporting */
  fresh: boolean;
  /** it serves another hive too, whose pin it must also follow, so it cannot try a release for this one */
  shared: boolean;
}
export type RolloutCheck = Pick<CheckRow, "machineId" | "id" | "scope" | "status" | "detail" | "since">;

/** what one run does: the change to hive.json, the FIRE to raise (text) or clear (null), and the log line */
export interface RolloutStep {
  change?: { release?: string; trial?: ReleaseTrial | null };
  fire?: string | null;
  say: string;
}

const MIN = 60_000;
/** a machine too busy or hot (M07) says nothing about the release it runs */
const NOT_THE_RELEASE = new Set(["M07"]);

/**
 * the next step of a rollout (#593): name a first machine, watch it, then move the pin for everyone or stop. Null: nothing
 * to do now. A check counts against the release only when it broke after the trial began and no other machine has it too.
 */
export function rolloutStep(s: Pick<HiveSettings, "release" | "autoUpgrade" | "trial" | "rollout">, newest: string | null, machines: RolloutMachine[], checks: RolloutCheck[], tmMachine: string | null, now: number): RolloutStep | null {
  const { healthyMinutes, limitHours } = rolloutOf(s);
  const t = s.trial;
  // switched off mid-trial: forget it, so switching on again does not judge it by an old clock
  if (!s.autoUpgrade) return t ? { change: { trial: null }, fire: null, say: `auto-upgrade is off; the trial of ${t.release} ends` } : null;
  if (!RELEASE_RE.test(s.release)) return null;
  if (t && compareRelease(t.release, s.release) <= 0) return { change: { trial: null }, fire: null, say: `the pin is at ${s.release}; the trial of ${t.release} is over` };

  const start = (): RolloutStep | null => {
    if (!newest || compareRelease(newest, s.release) <= 0) return null;
    if (compareRelease(s.release, LAST_WITHOUT_TRIAL) <= 0) return { change: { release: newest, trial: null }, fire: null, say: `pinned to ${newest} (${s.release} cannot try a release on one machine)` };
    const fresh = machines.filter((m) => m.fresh && RELEASE_RE.test(m.release));
    if (!fresh.length) return null;
    // a machine serving two hives cannot run two releases; when every machine does, there is nobody to go first
    const able = fresh.filter((m) => !m.shared);
    if (!able.length) return { change: { release: newest, trial: null }, fire: null, say: `pinned to ${newest}: every machine serves another hive too, so none can try it first` };
    // best first: on the pin (one whose upgrades keep failing must not stop every release), not the machine the last
    // release stopped on, not the triagemaster's (it also runs the mergers)
    const rank = (m: RolloutMachine) => (m.release === s.release ? 0 : 4) + (m.machineId === t?.machineId ? 2 : 0) + (m.machineId === tmMachine ? 1 : 0);
    const first = able.reduce((best, m) => (rank(m) < rank(best) ? m : best));
    // the last trial's machine, still off the pin: what that release broke there is still broken, not old news
    const baseline = t?.machineId === first.machineId && first.release !== s.release ? { baseline: t.baseline ?? t.since } : {};
    return { change: { trial: { release: newest, machineId: first.machineId, since: now, ...baseline } }, fire: null, say: `${first.login}'s machine tries ${newest} first` };
  };

  if (!t) return start();
  const newer = newest !== null && compareRelease(newest, t.release) > 0;
  if (t.stopped) return newer ? start() : null;

  const m = machines.find((x) => x.machineId === t.machineId);
  const who = m ? `${m.login}'s machine` : `machine ${t.machineId}`;
  const late = now - t.since >= limitHours * 60 * MIN;
  const stop = (why: string): RolloutStep => ({
    change: { trial: { ...t, stopped: why } },
    fire: `release ${t.release} stopped on its first machine: ${why}. The other machines stay on ${s.release}; the next release tries again.`,
    say: `${t.release} stopped: ${why}`,
  });

  if (!m?.fresh) {
    if (t.silent) return newer ? start() : null;
    // asleep and broken look the same from here: say so and wait for it, never move the others
    return late
      ? { change: { trial: { ...t, silent: true } }, fire: `${who} went first to release ${t.release} and has not been heard from. If it is asleep, wake it; if not, the release broke it. The other machines stay on ${s.release}.`, say: `${t.release} waits: ${who} is silent` }
      : null;
  }
  if (t.silent) return { change: { trial: { release: t.release, machineId: t.machineId, since: now, baseline: t.baseline ?? t.since } }, fire: null, say: `${who} reports again; its trial of ${t.release} starts over` };
  if (m.release !== t.release) return late ? stop(`${who} still runs ${m.release} after ${limitHours} h`) : null;
  if (t.runningSince === undefined) return { change: { trial: { ...t, runningSince: now } }, say: `${who} runs ${t.release}` };

  const healthy = healthyMinutes * MIN;
  const running = t.runningSince;
  const own = checks.filter((c) => c.machineId === t.machineId && !NOT_THE_RELEASE.has(c.id));
  // another machine excuses a check only while it reports: a silent one's checks are last known, not live
  const others = new Set(machines.filter((x) => x.fresh && x.machineId !== t.machineId).map((x) => x.machineId));
  const broken = own.filter((c) => c.status !== "PASS" && c.since > (t.baseline ?? t.since) && !checks.some((o) => others.has(o.machineId) && o.id === c.id && o.scope === c.scope && o.status !== "PASS"));
  // a check that came back only just now was broken for part of the healthy time
  const settling = own.some((c) => c.status === "PASS" && c.since > running && now - c.since < healthy);
  const lasting = broken.find((c) => c.status === "FAIL" && now - Math.max(c.since, running) >= healthy);
  if (lasting) return stop(`${lasting.id} ${lasting.scope} has failed there for ${Math.round((now - lasting.since) / MIN)} min: ${lasting.detail}`);
  // the machine itself must have reported at the end of that time, not only have been seen before it
  if (!broken.length && !settling && m.reportedAt - running >= healthy) return { change: { release: t.release, trial: null }, fire: null, say: `pinned to ${t.release}: ${who} ran it for ${healthyMinutes} min with nothing newly failing` };
  if (broken.length && late) return stop(`${broken[0]!.id} ${broken[0]!.scope} is ${broken[0]!.status} there: ${broken[0]!.detail}`);
  return null;
}

/** what the hub reads and writes to cut a release; every read answers or gives an error */
export interface ReleaseSource {
  /** whether the hub's token may push to the repo: only the hub of a hive that develops Claude Hive cuts releases */
  canPush(repo: string): Promise<Parsed<boolean>>;
  /** when a tag was made, epoch ms */
  tagDate(repo: string, tag: string): Promise<Parsed<number>>;
  /** the newest commit of main whose CI finished green, or null */
  greenHead(repo: string): Promise<Parsed<string | null>>;
  compare(repo: string, base: string, head: string): Promise<Parsed<{ ahead: boolean; files: string[]; merged: string[] }>>;
  createTag(repo: string, tag: string, sha: string, message: string): Promise<Parsed<null>>;
}

/** GitHub lists at most this many files in a comparison; at the cap the rest are unknown, so machine code is assumed */
const COMPARE_FILES_MAX = 300;

/** tag green main when it holds machine code the newest release lacks (#593). The new tag, or null when there is nothing to cut */
export async function cutRelease(gh: ReleaseSource, newest: string, everyHours: number, now: number): Promise<Parsed<string | null>> {
  const none = { ok: true as const, value: null };
  const push = await gh.canPush(RELEASE_REPO);
  if (!push.ok) return push;
  if (!push.value) return none;
  const made = await gh.tagDate(RELEASE_REPO, newest);
  if (!made.ok) return made;
  if (now - made.value < everyHours * 60 * MIN) return none;
  const head = await gh.greenHead(RELEASE_REPO);
  if (!head.ok) return head;
  if (!head.value) return none;
  const diff = await gh.compare(RELEASE_REPO, newest, head.value);
  if (!diff.ok) return diff;
  if (!diff.value.ahead || !(isMachineCode(diff.value.files) || diff.value.files.length >= COMPARE_FILES_MAX)) return none;
  const tag = nextRelease(newest);
  const cut = await gh.createTag(RELEASE_REPO, tag, head.value, [`${tag}: released by the hub`, "", ...diff.value.merged.map((m) => `- ${m}`)].join("\n"));
  return cut.ok ? { ok: true, value: tag } : { ok: false, error: `tagging ${tag} failed: ${cut.error}` };
}

export interface AutoUpgradeDeps {
  hive: string;
  /** the hive's hive.json text, null when missing */
  settingsText(): Promise<Parsed<string | null>>;
  tags(): Promise<Parsed<string[]>>;
  releases: ReleaseSource;
  /** what the hub knows about the hive's machines now */
  live(): { machines: RolloutMachine[]; checks: RolloutCheck[]; tmMachine: string | null };
  /** the login the hub's token belongs to: the bump is committed as it */
  hubLogin(): Promise<Parsed<string>>;
  /** save the change, unless hive.json no longer has the pin and switch this run read (a member changed them meanwhile) */
  write(login: string, change: { release?: string; trial?: ReleaseTrial | null }, read: { release: string; autoUpgrade: boolean }): Promise<{ ok: true } | { ok: false; error: string }>;
  /** raise (text) or clear (null) the hive's FIRE about cutting a release, or about rolling one out */
  fire(what: "cut" | "rollout", text: string | null): Promise<void>;
  now(): number;
  log(line: string): void;
}

/** a failure to cut that time does not mend: the hub may not write the tag, or may not read what it needs */
const NEEDS_A_PERSON = /^tagging |answered (401|403) /;

/** one run: cut a release when one is due, then take the rollout's next step. Returns the step taken, or null */
export async function autoUpgradeTick(d: AutoUpgradeDeps): Promise<RolloutStep | null> {
  const text = await d.settingsText();
  if (!text.ok) return (d.log(`auto-upgrade: reading ${d.hive}/hive.json failed: ${text.error}`), null);
  if (text.value === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.value);
  } catch {
    return (d.log(`auto-upgrade: ${d.hive}/hive.json is not JSON`), null);
  }
  const settings = parseHiveSettings(raw);
  if (!settings.ok) return (d.log(`auto-upgrade: ${settings.error}`), null);
  if (!settings.value.autoUpgrade && !settings.value.trial) return null;
  const tags = await d.tags();
  if (!tags.ok) return (d.log(`auto-upgrade: reading ${RELEASE_REPO}'s tags failed: ${tags.error}`), null);
  let newest = newestRelease(tags.value);
  if (newest && settings.value.autoUpgrade) {
    const cut = await cutRelease(d.releases, newest, rolloutOf(settings.value).everyHours, d.now());
    if (!cut.ok) {
      d.log(`auto-upgrade: ${cut.error}`);
      if (NEEDS_A_PERSON.test(cut.error)) await d.fire("cut", `the hub cannot release Claude Hive: ${cut.error}`);
    } else {
      await d.fire("cut", null);
      if (cut.value) {
        newest = cut.value;
        d.log(`auto-upgrade: released ${newest}`);
      }
    }
  }
  const live = d.live();
  const step = rolloutStep(settings.value, newest, live.machines, live.checks, live.tmMachine, d.now());
  if (!step) return null;
  const me = await d.hubLogin();
  if (!me.ok) return (d.log(`auto-upgrade: the hub token's login: ${me.error}`), null);
  if (step.change) {
    const w = await d.write(me.value, step.change, { release: settings.value.release, autoUpgrade: settings.value.autoUpgrade });
    if (!w.ok) return (d.log(`auto-upgrade: ${d.hive}: ${step.say}: not saved: ${w.error}`), null);
  }
  if (step.fire !== undefined) await d.fire("rollout", step.fire);
  d.log(`auto-upgrade: ${d.hive}: ${step.say}`);
  return step;
}
