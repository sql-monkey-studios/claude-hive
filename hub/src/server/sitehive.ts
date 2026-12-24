// The site at / on the new hive (core/, docs/spec/core.md). The original site was built for the old hive's channel
// beacons; this reads the site's hive instead: its tabs from the config repo's projects.json, its accounts from
// accounts/<login>.json and the machines' reports (hives/live-store.ts), the TM the hub elected, open FIREs and failing
// checks. A snapshot is taken on a timer so the store's synchronous reads (state, health) stay synchronous. What the hive
// did (checks starting or stopping failing, TM changes) is recorded in the hub DB as the snapshots change, for the
// activity feed; FIREs keep their own history in hive_fire.
import type Database from "better-sqlite3";
import type { HubConfig, ProjectConfig } from "./config.js";
import { DEFAULT_ACCOUNT, type HiveDecisions } from "./hives/decisions.js";
import { successionOrder } from "./hives/election.js";
import type { FireRow } from "./hives/live-store.js";
import { NO_MACHINES_KEY, type HiveView } from "./hives/protocol.js";
import { workflowScopeFix } from "../shared/core/scopes.js";
import type { Account } from "./github.js";
import type { HealthReason } from "../shared/health.js";
import { etStamp } from "../shared/pace.js";
import type { AccountLimits, AccountState, ChannelMessage, SourceStatus, TicketMakerMode, Usage } from "../shared/types.js";
import { RESERVED_TAB_IDS } from "../shared/types.js";
import type { UsageSnapshot } from "../shared/core/protocol.js";
import { accountNow, type MachineActivityRow } from "./hives/machine-activity.js";

export interface SiteSnapshot {
  hive: string;
  /** epoch ms of the read */
  at: number;
  view: HiveView;
  /** the config repo's files (the last good read when the newest failed); null when never read */
  decisions: HiveDecisions | null;
  /** why the newest config read failed, if it did */
  error: string | null;
}

/** what the store reads from the site's hive */
export interface SiteReader {
  snapshot(): SiteSnapshot | null;
  /** the hive's own events since epoch s, oldest first */
  events(sinceS: number): ChannelMessage[];
  /** every open FIRE, then the ones cleared since epoch ms (#599) */
  fires(since: number): FireEntry[];
}

export interface SiteHiveDeps {
  hive: string;
  view(hive: string): Promise<HiveView>;
  /** LiveStore.recentFires; the hive's name in lower case */
  recentFires(hive: string, since: number): FireRow[];
  decisions: { get(hive: string): Promise<{ decisions: HiveDecisions | null; error: string | null }> };
  db: Database.Database;
  /** epoch ms */
  now?: () => number;
}

/** recorded events are kept this long */
const KEEP_S = 30 * 24 * 3600;
const lc = (s: string) => s.toLowerCase();
type CheckKey = [machineId: string, id: string, scope: string];

export class SiteHive implements SiteReader {
  private snap: SiteSnapshot | null = null;
  private now: () => number;

  constructor(private d: SiteHiveDeps) {
    this.now = d.now ?? Date.now;
    d.db.exec(`CREATE TABLE IF NOT EXISTS site_hive_seen (hive TEXT PRIMARY KEY, failing TEXT NOT NULL, tm TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS site_hive_event (id INTEGER PRIMARY KEY AUTOINCREMENT, hive TEXT NOT NULL, at INTEGER NOT NULL,
        kind TEXT NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS site_hive_event_time ON site_hive_event (hive, at);`);
  }

  get hive(): string {
    return this.d.hive;
  }

  snapshot(): SiteSnapshot | null {
    return this.snap;
  }

  /** read the hive now; records what changed since the last read */
  async refresh(): Promise<SiteSnapshot> {
    const [view, dec] = await Promise.all([this.d.view(this.d.hive), this.d.decisions.get(this.d.hive)]);
    this.record(view);
    this.snap = { hive: this.d.hive, at: this.now(), view, decisions: dec.decisions, error: dec.error };
    return this.snap;
  }

  /** checks that started or stopped failing and TM changes since the last read (nothing on the very first read) */
  private record(view: HiveView): void {
    const db = this.d.db;
    const key = lc(this.d.hive);
    const nowS = Math.floor(this.now() / 1000);
    const failing = new Map<string, { k: CheckKey; c: HiveView["failing"][number] }>();
    for (const c of view.failing) failing.set(JSON.stringify([c.machineId, c.id, c.scope]), { k: [c.machineId, c.id, c.scope], c });
    const tm = view.tm ? `${view.tm.login}@${view.tm.machineId}` : "";
    const row = db.prepare("SELECT failing, tm FROM site_hive_seen WHERE hive = ?").get(key) as { failing: string; tm: string } | undefined;
    const add = db.prepare("INSERT INTO site_hive_event (hive, at, kind, who, text) VALUES (?, ?, ?, ?, ?)");
    if (row) {
      const was = new Set((JSON.parse(row.failing) as CheckKey[]).map((k) => JSON.stringify(k)));
      for (const [s, { c }] of failing)
        if (!was.has(s)) add.run(key, Math.min(nowS, Math.floor(c.since / 1000)), "FAILING", c.machineId, `${c.id} ${c.scope} is ${c.status}: ${c.detail}`);
      for (const s of was)
        if (!failing.has(s)) {
          const [machineId, id, scope] = JSON.parse(s) as CheckKey;
          add.run(key, nowS, "PASSING", machineId, `${id} ${scope} is no longer failing`);
        }
      if (row.tm !== tm) {
        const prev = row.tm ? row.tm.split("@")[0] : null;
        if (view.tm) add.run(key, Math.min(nowS, Math.floor(view.tm.since / 1000)), "TM", view.tm.login, `holds the triagemaster role now (machine ${view.tm.machineId})${prev && lc(prev) !== lc(view.tm.login) ? `, after ${prev}` : ""}`);
        else add.run(key, nowS, "TM", "hub", `no triagemaster: ${prev ?? "the holder"} stepped down and no live, unpaused account can take it`);
      }
    }
    db.prepare("INSERT INTO site_hive_seen (hive, failing, tm) VALUES (?, ?, ?) ON CONFLICT(hive) DO UPDATE SET failing = excluded.failing, tm = excluded.tm").run(
      key,
      JSON.stringify([...failing.values()].map((f) => f.k)),
      tm,
    );
    db.prepare("DELETE FROM site_hive_event WHERE hive = ? AND at < ?").run(key, nowS - KEEP_S);
  }

  /** an agent-channel message of the site's hive (#383), kept with the other events so it shows in the activity feed */
  note(hive: string, kind: string, who: string, text: string, atMs: number): void {
    if (lc(hive) !== lc(this.d.hive)) return;
    this.d.db.prepare("INSERT INTO site_hive_event (hive, at, kind, who, text) VALUES (?, ?, ?, ?, ?)").run(lc(this.d.hive), Math.floor(atMs / 1000), kind, who, text);
  }

  fires(since: number): FireEntry[] {
    return this.d.recentFires(lc(this.d.hive), since).map(fireEntry);
  }

  events(sinceS: number): ChannelMessage[] {
    const rows = this.d.db
      .prepare("SELECT id, at, kind, who, text FROM site_hive_event WHERE hive = ? AND at >= ? ORDER BY at, id")
      .all(lc(this.d.hive), sinceS) as { id: number; at: number; kind: string; who: string; text: string }[];
    const out: ChannelMessage[] = rows.map((r) => ({ id: `ev-${r.id}`, time: r.at, from: r.who, type: r.kind, text: r.text }));
    for (const f of this.snap?.view.fires ?? []) {
      const from = fireFrom(f.source);
      const raised = Math.floor(f.raisedAt / 1000);
      if (raised >= sinceS) out.push({ id: `fire-${f.id}`, time: raised, from, type: "FIRE", text: f.text });
      if (f.clearedAt !== null && Math.floor(f.clearedAt / 1000) >= sinceS) out.push({ id: `fire-${f.id}-cleared`, time: Math.floor(f.clearedAt / 1000), from, type: "CLEARED", text: f.text });
    }
    // stable: within one second, recorded events keep their order and come before FIREs
    return out.sort((a, b) => a.time - b.time);
  }
}

/** "hub" or "machine:<login>" -> who raised it */
const fireFrom = (source: string) => (source.startsWith("machine:") ? source.slice(8) : source);

/** the hive's open FIREs, oldest first, in the fires panel's shape */
export function openFires(s: SiteSnapshot): ChannelMessage[] {
  return s.view.fires
    .filter((f) => f.clearedAt === null)
    .map((f) => ({ id: `fire-${f.id}`, time: Math.floor(f.raisedAt / 1000), from: fireFrom(f.source), type: "FIRE", text: f.text }))
    .sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
}

/** a FIRE as the terminal's `hive fires` reads it (#599); times are epoch ms */
export interface FireEntry {
  id: number;
  from: string;
  text: string;
  raisedAt: number;
  clearedAt: number | null;
}

export const fireEntry = (f: FireRow): FireEntry => ({ id: f.id, from: fireFrom(f.source), text: f.text, raisedAt: f.raisedAt, clearedAt: f.clearedAt });

/** the config repo read, as a source status */
export function siteSource(s: SiteSnapshot | null): SourceStatus {
  if (!s) return { ok: false, at: null, error: "the hive's config repo is not read yet" };
  return s.error ? { ok: false, at: null, error: s.error } : { ok: true, at: Math.floor(s.at / 1000), error: null };
}

export type SiteProject = ProjectConfig & { paused: boolean; ticketMaker: TicketMakerMode | null };

/**
 * The site's tabs: the hive's projects.json, in its order. A repo hub.config.json already lists keeps its id and name
 * (so links and chat tabs stay put); a new one is named after its repo. The studio repo is the Studio page, never a tab.
 * Before the config repo has ever been read, hub.config.json's projects stand in.
 */
export function siteProjects(config: HubConfig, d: HiveDecisions | null): SiteProject[] {
  if (!d) return config.projects.map((p) => ({ ...p, paused: false, ticketMaker: null }));
  // a project id never equals a tab key the hub keeps for itself (#469): a repo named studio gets studio-2, its own tab and chat
  const used = new Set<string>([...RESERVED_TAB_IDS, ...config.projects.map((p) => p.id)]);
  const out: SiteProject[] = [];
  for (const e of d.projects) {
    if (out.some((p) => lc(p.repo) === lc(e.repo))) continue;
    const known = config.projects.find((p) => lc(p.repo) === lc(e.repo));
    if (known) {
      out.push({ ...known, repo: e.repo, paused: e.paused, ticketMaker: e.ticketMaker });
      continue;
    }
    const name = e.repo.split("/")[1]!;
    const base = lc(name).replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    out.push({ id, name, repo: e.repo, topicEnv: "", paused: e.paused, ticketMaker: e.ticketMaker });
  }
  return out;
}

/** a usage report from core (#333) as the account card's usage, with the reset times when the machine reports them */
export function toUsage(u: UsageSnapshot): Usage {
  return {
    fiveHour: u.fiveHour,
    fiveHourReset: u.fiveHourResetsAt ? new Date(u.fiveHourResetsAt).toISOString() : null,
    weekly: u.weekly,
    weeklyReset: u.weeklyResetsAt ? new Date(u.weeklyResetsAt).toISOString() : null,
    agents: null,
    at: Math.floor(u.at / 1000),
    mode: null,
    pace: null,
    paceWhy: null,
    lastWindow: null,
    ticketMaker: null,
  };
}

/** core's throttle reason (core/src/throttle.ts) in plain words: "throttled: cpu=99% mem=5%free" -> "processor at 99%, 5% memory free" */
export function overloadWords(detail: string): string {
  const text = detail.replace(/^throttled: /, "");
  const note = text.indexOf(" ("); // "(last known; sampling now fails: ...)": free text, kept as it is
  const words = (note < 0 ? text : text.slice(0, note))
    .split(" ")
    .map((w) =>
      w
        .replace(/^cpu=(.+)$/, "processor at $1")
        .replace(/^heat=cpu-limit-(.+)$/, "hot, slowed to $1")
        .replace(/^heat=(\d+)C$/, "hot, $1°C")
        .replace(/^load=([\d.]+)\/(\d+)cpu$/, "load $1 on $2 cores")
        .replace(/^mem=(\d+)%free$/, "$1% memory free"),
    )
    .join(", ");
  return note < 0 ? words : words + text.slice(note);
}

/** the stops core uses when accounts/<login>.json sets none (core/src/pace.ts LIMITS) */
export const CORE_LIMIT_DEFAULTS = { fiveHourStop: 90, weeklyStop: 100 };

/**
 * Every account of the hive: the config repo's accounts/ files plus any account a machine reports, in succession order.
 * Online: a machine reporting it is not stale. Usage: its newest report. Display names come from the old roster when
 * it knows the login.
 */
export function siteAccounts(s: SiteSnapshot, roster: Account[] = [], activity: MachineActivityRow[] = []): AccountState[] {
  const { view, decisions } = s;
  const stale = new Map(view.machines.map((m) => [m.machineId, m.stale]));
  // what the machines are doing (#423): a machine the hub hears from counts; a silent one's activity is no longer "now"
  const machines = activity.map((r) => ({ machineId: r.machineId, fresh: stale.get(r.machineId) === false, reportedAt: r.reportedAt, activity: r.activity }));
  const overloaded = new Map(view.failing.filter((c) => c.id === "M07" && c.status === "FAIL" && stale.get(c.machineId) === false).map((c) => [c.machineId, overloadWords(c.detail)]));
  const logins = new Map<string, string>();
  for (const k of Object.keys(decisions?.accounts ?? {})) logins.set(k, k);
  for (const a of view.accounts) logins.set(lc(a.login), a.login);
  const tm = view.tm ? lc(view.tm.login) : null;
  return [...logins]
    .map(([k, login]) => ({ login, ...(decisions?.accounts[k] ?? DEFAULT_ACCOUNT) }))
    .sort(successionOrder)
    .map((a) => {
      const rows = view.accounts.filter((r) => lc(r.login) === lc(a.login));
      const seen = rows.length ? Math.max(...rows.map((r) => r.reportedAt)) : null;
      const usage = rows.map((r) => r.usage).filter((u): u is UsageSnapshot => !!u).sort((x, y) => y.at - x.at)[0];
      const known = roster.find((r) => lc(r.handle) === lc(a.login));
      return {
        handle: a.login,
        displayName: known?.displayName ?? a.login,
        role: lc(a.login) === tm ? "triagemaster" : "dev",
        lastSeen: seen === null ? null : Math.floor(seen / 1000),
        online: rows.some((r) => stale.get(r.machineId) === false),
        active: !a.paused,
        usage: usage ? toUsage(usage) : null,
        paused: a.paused,
        maxWorkers: a.maxWorkers,
        machines: [...new Set(rows.map((r) => r.machineId))],
        overloaded: rows.filter((r) => r.live).map((r) => overloaded.get(r.machineId)).find((w) => w !== undefined) ?? null,
        workflowFix: view.noWorkflowScope.includes(lc(a.login)) ? workflowScopeFix(a.login) : null,
        now: accountNow(s.hive, a.login, machines),
      } satisfies AccountState;
    });
}

/** an account's stops as the Studio page's limits */
export function siteLimits(s: SiteSnapshot, login: string): AccountLimits {
  const a = s.decisions?.accounts[lc(login)] ?? DEFAULT_ACCOUNT;
  return {
    fiveHour: a.limits.fiveHourStop ?? CORE_LIMIT_DEFAULTS.fiveHourStop,
    weekly: a.limits.weeklyStop ?? CORE_LIMIT_DEFAULTS.weeklyStop,
    autoFile: null,
    maxWorkers: a.maxWorkers,
  };
}

/**
 * The hive's own health reasons: the config repo unreadable, no TM, every open FIRE (red), no machine reporting (red) and a
 * failing check (amber). What already has an open FIRE is told once, by the FIRE. One silent machine or an overloaded one
 * is a status on its account's card, not a reason (#605).
 */
export function siteReasons(s: SiteSnapshot, nowMs: number): HealthReason[] {
  const { view } = s;
  const now = Math.floor(nowMs / 1000);
  const out: HealthReason[] = [];
  const open = view.fires.filter((f) => f.clearedAt === null);
  const fired = new Set(open.map((f) => f.key));
  if (s.error) out.push({ level: "red", key: "config", text: `the hub cannot read ${s.hive}'s config repo: ${s.error}` });
  if (!view.tm) out.push({ level: "red", key: "tm-down", text: "no triagemaster is alive" });
  for (const f of open) out.push({ level: "red", key: `fire:${f.id}`, text: `FIRE from ${fireFrom(f.source)}: ${f.text.length > 100 ? `${f.text.slice(0, 99).trimEnd()}…` : f.text}` });
  if (view.machines.length && view.machines.every((m) => m.stale) && !fired.has(NO_MACHINES_KEY))
    out.push({ level: "red", key: NO_MACHINES_KEY, text: `no machine is reporting since ${etStamp(Math.floor(Math.max(...view.machines.map((m) => m.reportedAt)) / 1000), now)}` });
  // as the hub's FIREs: a silent machine's checks are not live, and "no TM" once (above), not per check
  const silent = new Set(view.machines.filter((m) => m.stale).map((m) => m.machineId));
  const told = new Set<string>();
  for (const c of view.failing) {
    if (silent.has(c.machineId) || (!view.tm && (c.id === "P02" || c.id === "P08"))) continue;
    if (c.id === "M07" && c.status === "FAIL") continue;
    const wide = c.scope.startsWith("project:") || c.scope.startsWith("hive:");
    if (wide && told.has(`${c.id}:${c.scope}`)) continue;
    told.add(`${c.id}:${c.scope}`);
    if (!fired.has(`check:${c.machineId}:${c.id}:${c.scope}`))
      out.push({ level: "amber", key: `check:${c.machineId}:${c.id}:${c.scope}`, text: `${c.id} ${c.scope} on ${c.machineId} is ${c.status}: ${c.detail}` });
  }
  return out;
}
