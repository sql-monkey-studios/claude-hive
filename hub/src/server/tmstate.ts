// The triagemaster's state record (issue #149, "Hub chat is the TM"). hive-tm-state.sh writes it each beacon tick; the TM's
// voice runner sends it as a `tm-state` frame over its authenticated socket; the hub keeps the latest per project and turns it
// into `context.tm` for the chat voice. Only the project's current triagemaster may report, and every string is scrubbed and
// capped, because the record comes from a machine and goes into a model's context.
import type Database from "better-sqlite3";
import { BEACON_STALE_SEC, TM_STATE_STALE_SEC, isTicketMakerMode, type AccountState, type TmContext, type TmWorker } from "../shared/types.js";
import { scrub } from "./scrub.js";

/** what is stored: times are absolute (epoch seconds), so ages stay right between ticks */
export interface TmRecord {
  holder: string;
  tickAt: number;
  ticketMaker: TmContext["ticketMaker"];
  nudgeMinutes: number | null;
  lastAction: { text: string; at: number | null } | null;
  activity: { text: string; at: number | null } | null;
  unassigned: TmContext["unassigned"];
  /** since = epoch seconds the PR was opened */
  reviewQueue: { pr: number; title: string; state: string; holder: string | null; since: number }[];
  asks: { from: string; text: string; since: number }[];
  decisions: TmContext["decisions"];
  workers: { handle: string; atStop: boolean | null; assigned: number | null; ready: number | null; idleWithWork: boolean; reason: string | null }[];
}

const MAX_ROWS = 20;
const str = (v: unknown, n: number): string => scrub(typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "").text;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : null);
const int = (v: unknown): number => num(v) ?? 0;
const arr = (v: unknown): Record<string, unknown>[] =>
  (Array.isArray(v) ? v : []).filter((x): x is Record<string, unknown> => !!x && typeof x === "object").slice(0, MAX_ROWS);
const HANDLE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const handleOrNull = (v: unknown): string | null => (typeof v === "string" && HANDLE.test(v) ? v : null);

/** a record from the wire, or null when it is not one. `now` caps a tick time that claims to be in the future. */
export function sanitizeTm(raw: unknown, now: number): TmRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const holder = handleOrNull(r.holder);
  const tickAt = num(r.tickAt);
  if (!holder || tickAt === null) return null;
  const at = Math.min(tickAt, now);
  const note = (v: unknown) => {
    const o = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
    const text = o ? str(o.text, 200) : "";
    return text ? { text, at: num(o!.at) } : null;
  };
  return {
    holder,
    tickAt: at,
    ticketMaker: isTicketMakerMode(r.ticketMaker) ? r.ticketMaker : null,
    nudgeMinutes: num(r.nudgeMinutes),
    lastAction: note(r.lastAction),
    activity: note(r.activity),
    unassigned: arr(r.unassigned).map((u) => ({
      number: int(u.number), title: str(u.title, 100), reason: str(u.reason, 200), offeredTo: handleOrNull(u.offeredTo),
      offeredAt: num(u.offeredAt), firstSeenAt: num(u.firstSeenAt),
    })),
    reviewQueue: arr(r.reviewQueue).map((p) => ({
      pr: int(p.pr), title: str(p.title, 100), state: str(p.state, 30), holder: handleOrNull(p.holder), since: at - Math.max(0, int(p.ageSec)),
    })),
    asks: arr(r.asks).map((a) => ({ from: str(a.from, 40), text: str(a.text, 160), since: at - Math.max(0, int(a.ageSec)) })),
    decisions: arr(r.decisions).map((d) => ({ at: int(d.at), ticket: int(d.ticket), to: str(d.to, 40), reason: str(d.reason, 200) })).slice(-10),
    workers: arr(r.workers)
      .map((w) => ({
        handle: handleOrNull(w.handle) ?? "", atStop: typeof w.atStop === "boolean" ? w.atStop : null, assigned: num(w.assigned),
        ready: num(w.ready), idleWithWork: w.idleWithWork === true, reason: w.reason ? str(w.reason, 120) : null,
      }))
      .filter((w) => w.handle),
  };
}

export class TmStore {
  /** one report per project and holder (issue #250): a report from an account the hub does not (yet) call the TM is kept, not dropped */
  private cache = new Map<string, { rec: TmRecord; received: number }>();
  private key = (project: string, holder: string) => `${project}\u0000${holder.toLowerCase()}`;

  constructor(private db: Database.Database, private now: () => number = () => Math.floor(Date.now() / 1000)) {
    // the old table held one row per project; a row per project and holder replaces it (its rows are carried over)
    db.exec("CREATE TABLE IF NOT EXISTS tm_state (project TEXT PRIMARY KEY, json TEXT NOT NULL, received INTEGER NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS tm_reports (project TEXT NOT NULL, holder TEXT NOT NULL, json TEXT NOT NULL, received INTEGER NOT NULL, PRIMARY KEY (project, holder))");
    for (const row of db.prepare("SELECT project, json, received FROM tm_state").all() as { project: string; json: string; received: number }[]) {
      try {
        const rec = JSON.parse(row.json) as TmRecord;
        db.prepare("INSERT OR IGNORE INTO tm_reports (project, holder, json, received) VALUES (?, ?, ?, ?)").run(row.project, rec.holder.toLowerCase(), row.json, row.received);
      } catch {
        /* a corrupt row is dropped */
      }
    }
    for (const row of db.prepare("SELECT project, holder, json, received FROM tm_reports").all() as { project: string; holder: string; json: string; received: number }[]) {
      try {
        this.cache.set(this.key(row.project, row.holder), { rec: JSON.parse(row.json) as TmRecord, received: row.received });
      } catch {
        /* a corrupt row is dropped: the next tick replaces it */
      }
    }
  }

  /** keep a report; false when it is not a valid record, or the tick is older than the one held from the same holder */
  put(project: string, raw: unknown): boolean {
    const rec = sanitizeTm(raw, this.now());
    if (!rec) return false;
    const k = this.key(project, rec.holder);
    const cur = this.cache.get(k);
    if (cur && cur.rec.tickAt > rec.tickAt) return false;
    this.cache.set(k, { rec, received: this.now() });
    this.db
      .prepare("INSERT INTO tm_reports (project, holder, json, received) VALUES (?, ?, ?, ?) ON CONFLICT(project, holder) DO UPDATE SET json = excluded.json, received = excluded.received")
      .run(project, rec.holder.toLowerCase(), JSON.stringify(rec), this.now());
    return true;
  }

  /** the report held for this project from this account, if any */
  private held(project: string, holder: string | null) {
    return holder ? this.cache.get(this.key(project, holder)) : undefined;
  }

  /** the newest report held for the project from any account other than `not` (who the hub calls the TM) */
  private otherReport(project: string, not: string | null) {
    let best: TmRecord | null = null;
    for (const [k, v] of this.cache)
      if (k.startsWith(`${project}\u0000`) && v.rec.holder.toLowerCase() !== (not ?? "").toLowerCase() && (!best || v.rec.tickAt > best.tickAt)) best = v.rec;
    return best;
  }

  /** the accounts the project's TM says are idle with ready work: stalls it is handling. Empty when its report is stale. */
  stalls(project: string, current: string | null): { handle: string; reason: string | null }[] {
    const held = this.held(project, current);
    if (!held || this.now() - held.rec.tickAt > TM_STATE_STALE_SEC) return [];
    return held.rec.workers.filter((w) => w.idleWithWork).map((w) => ({ handle: w.handle, reason: w.reason }));
  }

  /**
   * The chat's view of one project's report, with ages as of now and the worker rows merged with the hub's own beacon reading.
   * `current` is the project's triagemaster right now. Null only when the game has none. With a TM but no report from it
   * (never reported, or only another account did) the hub's own view is served, `reported: false`, so the chat never has
   * nothing to say about the TM (issue #250); a report from anyone else is not passed off as the TM's.
   */
  context(project: string, accounts: AccountState[], current: string | null): TmContext | null {
    if (!current) return null;
    const held = this.held(project, current);
    const rec: TmRecord | null = held?.rec ?? null;
    const now = this.now();
    const age = (at: number | null) => (at === null ? null : Math.max(0, now - at));
    const extra = new Map((rec?.workers ?? []).map((w) => [w.handle.toLowerCase(), w]));
    const workers: TmWorker[] = accounts.map((a) => {
      const x = extra.get(a.handle.toLowerCase());
      const beaconAgeSec = a.usage?.at ? Math.max(0, now - a.usage.at) : null;
      return {
        handle: a.handle, role: a.role, active: a.active,
        weeklyUsed: a.usage?.weekly ?? null, fiveHourUsed: a.usage?.fiveHour ?? null, agents: a.usage?.agents ?? null,
        beaconAgeSec, beaconStale: beaconAgeSec === null || beaconAgeSec > BEACON_STALE_SEC,
        atStop: x?.atStop ?? null, assigned: x?.assigned ?? null, ready: x?.ready ?? null, idleWithWork: x?.idleWithWork ?? false, reason: x?.reason ?? null,
      };
    });
    if (!rec) {
      return {
        holder: current, reported: false, otherReporter: this.otherReport(project, current)?.holder ?? null,
        tickAt: null, tickAgeSec: null, stale: true, ticketMaker: null, nudgeMinutes: null, lastAction: null, activity: null,
        unassigned: [], reviewQueue: [], asks: [], decisions: [], workers,
      };
    }
    const tickAgeSec = Math.max(0, now - rec.tickAt);
    // the triagemaster ticks before it sends its beacon, which is hourly: a fresh tick proves it is alive, so its own beacon is not called stale
    for (const w of workers) if (w.handle.toLowerCase() === rec.holder.toLowerCase() && tickAgeSec <= TM_STATE_STALE_SEC) w.beaconStale = false;
    return {
      holder: rec.holder, reported: true, tickAt: rec.tickAt, tickAgeSec, stale: tickAgeSec > TM_STATE_STALE_SEC,
      ticketMaker: rec.ticketMaker, nudgeMinutes: rec.nudgeMinutes,
      lastAction: rec.lastAction && { ...rec.lastAction, ageSec: age(rec.lastAction.at) },
      activity: rec.activity && { ...rec.activity, ageSec: age(rec.activity.at) },
      unassigned: rec.unassigned,
      reviewQueue: rec.reviewQueue.map((p) => ({ pr: p.pr, title: p.title, state: p.state, holder: p.holder, ageSec: Math.max(0, now - p.since) })),
      asks: rec.asks.map((a) => ({ from: a.from, text: a.text, ageSec: Math.max(0, now - a.since) })),
      decisions: rec.decisions,
      workers,
    };
  }
}
