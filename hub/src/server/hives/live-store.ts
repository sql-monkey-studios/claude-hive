// Live state of every hive in the hub's database (ADR 0002): machine reports, account liveness, check results, claims,
// the elected TM and FIREs. Each row carries its hive, so hives are stored apart (grill round 9 item 3). People's
// decisions are never stored here; they are read from the config repo (decisions.ts). Lost rows are rebuilt from the
// next reports. Times are epoch ms on the hub's clock.
import type Database from "better-sqlite3";
import type { CheckReport, CheckStatus, MachineActivity, TmHolder, UsageSnapshot } from "../../shared/core/protocol.js";
import type { MachineActivityRow } from "./machine-activity.js";

/**
 * a machine silent this long was asleep or off, so its overload clock starts over (#605). Well above a slow tick: an
 * overloaded machine reports late, and that must not hide the overload
 */
export const SLEPT_MS = 15 * 60_000;

export interface MachineRow {
  hive: string;
  machineId: string;
  /** the GitHub login the reporting connection signed in as */
  signedIn: string;
  release: string;
  reportedAt: number;
}

export interface AccountRow {
  hive: string;
  login: string;
  machineId: string;
  live: boolean;
  usage: UsageSnapshot | null;
  reportedAt: number;
}

export interface CheckRow {
  hive: string;
  machineId: string;
  id: string;
  scope: string;
  status: CheckStatus;
  detail: string;
  /** when the current run of PASS, or of not-PASS, began */
  since: number;
  reportedAt: number;
}

export interface FireRow {
  id: number;
  hive: string;
  key: string;
  /** "hub" or "machine:<login>" */
  source: string;
  text: string;
  raisedAt: number;
  clearedAt: number | null;
  /** how it was delivered, or why it was not */
  delivery: string | null;
}

export class LiveStore {
  constructor(private db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS hive_machine (hive TEXT NOT NULL, machine_id TEXT NOT NULL, signed_in TEXT NOT NULL, release TEXT NOT NULL,
        reported_at INTEGER NOT NULL, PRIMARY KEY (hive, machine_id));
      CREATE TABLE IF NOT EXISTS hive_account (hive TEXT NOT NULL, login TEXT NOT NULL, machine_id TEXT NOT NULL, live INTEGER NOT NULL, usage TEXT,
        reported_at INTEGER NOT NULL, PRIMARY KEY (hive, login, machine_id));
      CREATE TABLE IF NOT EXISTS hive_check (hive TEXT NOT NULL, machine_id TEXT NOT NULL, id TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL,
        detail TEXT NOT NULL, since INTEGER NOT NULL, reported_at INTEGER NOT NULL, PRIMARY KEY (hive, machine_id, id, scope));
      CREATE TABLE IF NOT EXISTS hive_tm (hive TEXT PRIMARY KEY, login TEXT NOT NULL, machine_id TEXT NOT NULL, since INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hive_claim (login TEXT PRIMARY KEY, machine_id TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hive_fire (id INTEGER PRIMARY KEY AUTOINCREMENT, hive TEXT NOT NULL, key TEXT NOT NULL, source TEXT NOT NULL,
        text TEXT NOT NULL, raised_at INTEGER NOT NULL, cleared_at INTEGER, delivery TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS hive_fire_open ON hive_fire (hive, key) WHERE cleared_at IS NULL;
      CREATE INDEX IF NOT EXISTS hive_fire_time ON hive_fire (hive, raised_at);
      DROP TABLE IF EXISTS hive_activity;
      CREATE TABLE IF NOT EXISTS hive_machine_activity (hive TEXT NOT NULL, machine_id TEXT NOT NULL, reported_at INTEGER NOT NULL, json TEXT NOT NULL,
        PRIMARY KEY (hive, machine_id));
      CREATE TABLE IF NOT EXISTS hive_workflow_scope (hive TEXT NOT NULL, login TEXT NOT NULL, has INTEGER, at INTEGER NOT NULL, PRIMARY KEY (hive, login));`);
    if (!(db.prepare("PRAGMA table_info(hive_tm)").all() as { name: string }[]).some((c) => c.name === "why")) db.exec("ALTER TABLE hive_tm ADD COLUMN why TEXT");
    // the machine that raised a FIRE itself (#674); null for the hub's own, and for one raised without a machine named
    if (!(db.prepare("PRAGMA table_info(hive_fire)").all() as { name: string }[]).some((c) => c.name === "machine_id")) db.exec("ALTER TABLE hive_fire ADD COLUMN machine_id TEXT");
  }

  putMachine(m: MachineRow): void {
    this.db
      .prepare(`INSERT INTO hive_machine (hive, machine_id, signed_in, release, reported_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(hive, machine_id) DO UPDATE SET signed_in = excluded.signed_in, release = excluded.release, reported_at = excluded.reported_at`)
      .run(m.hive, m.machineId, m.signedIn, m.release, m.reportedAt);
  }

  machines(hive: string): MachineRow[] {
    return this.db
      .prepare(`SELECT hive, machine_id AS machineId, signed_in AS signedIn, release, reported_at AS reportedAt FROM hive_machine WHERE hive = ? ORDER BY machine_id`)
      .all(hive) as MachineRow[];
  }

  /** every machine's newest report across the hives it serves (a machine runs one release, whichever hive it reports under) */
  latestMachines(): Pick<MachineRow, "machineId" | "release" | "reportedAt">[] {
    const rows = this.db.prepare("SELECT machine_id AS machineId, release, reported_at AS reportedAt FROM hive_machine").all() as Pick<MachineRow, "machineId" | "release" | "reportedAt">[];
    const best = new Map<string, Pick<MachineRow, "machineId" | "release" | "reportedAt">>();
    for (const r of rows) if (!best.has(r.machineId) || best.get(r.machineId)!.reportedAt < r.reportedAt) best.set(r.machineId, r);
    return [...best.values()];
  }

  /** every check result on every machine, across hives (fix verification reads its live checks here) */
  allChecks(): CheckRow[] {
    return this.db.prepare("SELECT hive, machine_id AS machineId, id, scope, status, detail, since, reported_at AS reportedAt FROM hive_check").all() as CheckRow[];
  }

  machine(hive: string, machineId: string): MachineRow | null {
    return (
      (this.db
        .prepare(`SELECT hive, machine_id AS machineId, signed_in AS signedIn, release, reported_at AS reportedAt FROM hive_machine WHERE hive = ? AND machine_id = ?`)
        .get(hive, machineId) as MachineRow | undefined) ?? null
    );
  }

  /** every hive (as stored, lowercase) this machine has reported under */
  machineHives(machineId: string): string[] {
    return (this.db.prepare(`SELECT hive FROM hive_machine WHERE machine_id = ?`).all(machineId) as { hive: string }[]).map((r) => r.hive);
  }

  /**
   * what a machine is doing now (#423): its latest activity, kept per (hive, machine) like its report (the newest wins), so a
   * member of one hive who claims another hive's machineId only ever writes the row its own hive reads
   */
  putActivity(hive: string, machineId: string, activity: MachineActivity, at: number): void {
    this.db
      .prepare(`INSERT INTO hive_machine_activity (hive, machine_id, reported_at, json) VALUES (?, ?, ?, ?)
        ON CONFLICT(hive, machine_id) DO UPDATE SET reported_at = excluded.reported_at, json = excluded.json`)
      .run(hive.toLowerCase(), machineId, at, JSON.stringify(activity));
  }

  /** the latest activity of each machine of one hive; a row that no longer parses is left out, the next report replaces it */
  activityRows(hive: string): MachineActivityRow[] {
    const rows = this.db
      .prepare("SELECT machine_id AS machineId, reported_at AS reportedAt, json FROM hive_machine_activity WHERE hive = ?")
      .all(hive.toLowerCase()) as { machineId: string; reportedAt: number; json: string }[];
    const out: MachineActivityRow[] = [];
    for (const r of rows) {
      try {
        out.push({ machineId: r.machineId, reportedAt: r.reportedAt, activity: JSON.parse(r.json) as MachineActivity });
      } catch {
        /* a corrupt row is left out */
      }
    }
    return out;
  }

  /**
   * this machine's accounts in this hive, as one report has them. Each account of a machine sends its own report (#696), so
   * only the rows of the logins this one speaks for (`speaksFor`, lower-cased) are replaced, and those `stale` says the
   * machine no longer reports are dropped
   */
  putAccounts(hive: string, machineId: string, accounts: Omit<AccountRow, "hive" | "machineId">[], speaksFor: Set<string>, stale: (row: { reportedAt: number }) => boolean): void {
    const tx = this.db.transaction(() => {
      const had = this.db.prepare("SELECT login, reported_at AS reportedAt FROM hive_account WHERE hive = ? AND machine_id = ?").all(hive, machineId) as Pick<AccountRow, "login" | "reportedAt">[];
      const del = this.db.prepare("DELETE FROM hive_account WHERE hive = ? AND login = ? AND machine_id = ?");
      for (const r of had) if (speaksFor.has(r.login.toLowerCase()) || stale(r)) del.run(hive, r.login, machineId);
      const ins = this.db.prepare("INSERT OR REPLACE INTO hive_account (hive, login, machine_id, live, usage, reported_at) VALUES (?, ?, ?, ?, ?, ?)");
      for (const a of accounts) ins.run(hive, a.login, machineId, a.live ? 1 : 0, a.usage ? JSON.stringify(a.usage) : null, a.reportedAt);
    });
    tx();
  }

  /**
   * an account's newest answer on the gh `workflow` scope (#689). Kept apart from hive_account, whose rows are dropped
   * when a machine stops reporting the account, and an asleep account must stay named
   */
  putWorkflowScope(hive: string, login: string, has: boolean | null, at: number): void {
    this.db
      .prepare("INSERT INTO hive_workflow_scope (hive, login, has, at) VALUES (?, ?, ?, ?) ON CONFLICT(hive, login) DO UPDATE SET has = excluded.has, at = excluded.at")
      .run(hive.toLowerCase(), login.toLowerCase(), has === null ? null : has ? 1 : 0, at);
  }

  /** the logins (lower-cased, sorted) whose newest answer is that the token lacks the `workflow` scope */
  noWorkflowScope(hive: string): string[] {
    return (this.db.prepare("SELECT login FROM hive_workflow_scope WHERE hive = ? AND has = 0 ORDER BY login").all(hive.toLowerCase()) as { login: string }[]).map((r) => r.login);
  }

  accounts(hive: string): AccountRow[] {
    const rows = this.db
      .prepare(`SELECT hive, login, machine_id AS machineId, live, usage, reported_at AS reportedAt FROM hive_account WHERE hive = ? ORDER BY login, machine_id`)
      .all(hive) as (Omit<AccountRow, "live" | "usage"> & { live: number; usage: string | null })[];
    return rows.map((r) => ({ ...r, live: r.live === 1, usage: r.usage ? (JSON.parse(r.usage) as UsageSnapshot) : null }));
  }

  /**
   * this machine's check results in this hive, replacing what it reported before. A check keeps its `since` while it
   * stays PASS or stays not-PASS (FAIL and UNKNOWN are one run). M07 counts FAIL (overloaded) and UNKNOWN (cannot be
   * measured) apart, since they have their own FIRE delays, and starts over after SLEPT_MS of silence: hours asleep are not
   * hours overloaded (#605). Returns the checks that are no longer reported.
   */
  putChecks(hive: string, machineId: string, checks: CheckReport[], at: number): CheckRow[] {
    const prev = new Map(this.checks(hive, machineId).map((c) => [`${c.id}\n${c.scope}`, c]));
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM hive_check WHERE hive = ? AND machine_id = ?").run(hive, machineId);
      const ins = this.db.prepare("INSERT OR REPLACE INTO hive_check (hive, machine_id, id, scope, status, detail, since, reported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const c of checks) {
        const key = `${c.id}\n${c.scope}`;
        const was = prev.get(key);
        prev.delete(key);
        const same = was !== undefined && (c.id === "M07" ? was.status === c.status && at - was.reportedAt <= SLEPT_MS : (was.status === "PASS") === (c.status === "PASS"));
        const since = was && same ? was.since : at;
        ins.run(hive, machineId, c.id, c.scope, c.status, c.detail, since, at);
      }
    });
    tx();
    return [...prev.values()];
  }

  checks(hive: string, machineId?: string): CheckRow[] {
    const sql = `SELECT hive, machine_id AS machineId, id, scope, status, detail, since, reported_at AS reportedAt FROM hive_check WHERE hive = ?${machineId === undefined ? "" : " AND machine_id = ?"} ORDER BY machine_id, id, scope`;
    return this.db.prepare(sql).all(...(machineId === undefined ? [hive] : [hive, machineId])) as CheckRow[];
  }

  tm(hive: string): TmHolder | null {
    const r = this.db.prepare("SELECT login, machine_id AS machineId, since, why FROM hive_tm WHERE hive = ?").get(hive) as (Omit<TmHolder, "why"> & { why: string | null }) | undefined;
    if (!r) return null;
    const { why, ...tm } = r;
    return why === null ? tm : { ...tm, why };
  }

  setTm(hive: string, tm: TmHolder | null): void {
    if (!tm) this.db.prepare("DELETE FROM hive_tm WHERE hive = ?").run(hive);
    else
      this.db
        .prepare("INSERT INTO hive_tm (hive, login, machine_id, since, why) VALUES (?, ?, ?, ?, ?) ON CONFLICT(hive) DO UPDATE SET login = excluded.login, machine_id = excluded.machine_id, since = excluded.since, why = excluded.why")
        .run(hive, tm.login, tm.machineId, tm.since, tm.why ?? null);
  }

  /** an account's claim: the one machine it runs on (grill round 10 item 3) */
  claim(login: string): { machineId: string; at: number } | null {
    return (this.db.prepare("SELECT machine_id AS machineId, at FROM hive_claim WHERE login = ?").get(login.toLowerCase()) as { machineId: string; at: number } | undefined) ?? null;
  }

  setClaim(login: string, machineId: string, at: number): void {
    this.db
      .prepare("INSERT INTO hive_claim (login, machine_id, at) VALUES (?, ?, ?) ON CONFLICT(login) DO UPDATE SET machine_id = excluded.machine_id, at = excluded.at")
      .run(login.toLowerCase(), machineId, at);
  }

  openFire(hive: string, key: string): FireRow | null {
    return (this.db.prepare(`${FIRE_SELECT} WHERE hive = ? AND key = ? AND cleared_at IS NULL`).get(hive, key) as FireRow | undefined) ?? null;
  }

  /** a new FIRE, or null when one for this key is already open (one FIRE per problem per episode) */
  raiseFire(hive: string, key: string, source: string, text: string, at: number, machineId: string | null = null): FireRow | null {
    const r = this.db.prepare("INSERT OR IGNORE INTO hive_fire (hive, key, source, text, raised_at, machine_id) VALUES (?, ?, ?, ?, ?, ?)").run(hive, key, source, text, at, machineId);
    if (r.changes === 0) return null;
    return this.db.prepare(`${FIRE_SELECT} WHERE id = ?`).get(r.lastInsertRowid) as FireRow;
  }

  /** end the open FIRE for this key; false when none was open */
  clearFire(hive: string, key: string, at: number): boolean {
    return this.db.prepare("UPDATE hive_fire SET cleared_at = ? WHERE hive = ? AND key = ? AND cleared_at IS NULL").run(at, hive, key).changes > 0;
  }

  /** the open FIREs machines raised themselves, each with the machine that raised it (null: none was named) */
  openMachineFires(hive: string): (Pick<FireRow, "key" | "source" | "raisedAt"> & { machineId: string | null })[] {
    return this.db
      .prepare("SELECT key, source, raised_at AS raisedAt, machine_id AS machineId FROM hive_fire WHERE hive = ? AND cleared_at IS NULL AND source LIKE 'machine:%' ORDER BY raised_at, id")
      .all(hive) as (Pick<FireRow, "key" | "source" | "raisedAt"> & { machineId: string | null })[];
  }

  /** give an open FIRE that names no machine its machine (and the key that goes with it) */
  nameFire(hive: string, from: string, to: string, machineId: string): void {
    this.db.prepare("UPDATE OR IGNORE hive_fire SET key = ?, machine_id = ? WHERE hive = ? AND key = ? AND cleared_at IS NULL").run(to, machineId, hive, from);
  }

  setDelivery(id: number, delivery: string): void {
    this.db.prepare("UPDATE hive_fire SET delivery = ? WHERE id = ?").run(delivery, id);
  }

  /** open FIREs, then the newest cleared ones, at most `limit` in all */
  fires(hive: string, limit = 50): FireRow[] {
    return this.db.prepare(`${FIRE_SELECT} WHERE hive = ? ORDER BY (cleared_at IS NULL) DESC, raised_at DESC, id DESC LIMIT ?`).all(hive, limit) as FireRow[];
  }

  /**
   * Every open FIRE, oldest first, then every one cleared at or after `since` (epoch ms), newest first (#599). No row limit:
   * a FIRE raised long ago and cleared just now is still in it. One whose problem is burning again under the same key (a FIRE
   * whose wording changed is cleared and raised again) is left out: it is not over.
   */
  recentFires(hive: string, since: number): FireRow[] {
    const cleared = this.db
      .prepare(`${FIRE_SELECT} AS f WHERE hive = ? AND cleared_at >= ? AND NOT EXISTS (SELECT 1 FROM hive_fire o WHERE o.hive = f.hive AND o.key = f.key AND o.cleared_at IS NULL) ORDER BY cleared_at DESC, id DESC`)
      .all(hive, since) as FireRow[];
    return [...this.openFires(hive), ...cleared];
  }

  openFires(hive: string): FireRow[] {
    return this.db.prepare(`${FIRE_SELECT} WHERE hive = ? AND cleared_at IS NULL ORDER BY raised_at, id`).all(hive) as FireRow[];
  }
}

const FIRE_SELECT = "SELECT id, hive, key, source, text, raised_at AS raisedAt, cleared_at AS clearedAt, delivery FROM hive_fire";
