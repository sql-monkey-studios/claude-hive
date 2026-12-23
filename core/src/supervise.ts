// Children of the daemon (spec module 5): start what should run, stop what should not, restart with backoff, and stop
// restarting a crash loop (5 starts in 30 min) so check M06 FAILs instead of the machine spinning forever.
import { join } from "node:path";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import type { ChildSpec } from "./resolve.js";

export const CRASH_LOOP_STARTS = 5;
export const CRASH_LOOP_WINDOW_MS = 30 * 60_000;

export interface ChildRecord {
  id: string;
  kind: string;
  pid: number | null;
  /** epoch ms of each start inside the crash-loop window */
  starts: number[];
  /** set when the supervisor gave up restarting it */
  crashLoop: boolean;
  lastError: string | null;
  /** what it runs, so a hive whose config is unreadable keeps its children as they were */
  spec?: ChildSpec;
}

export interface SuperviseReport {
  started: string[];
  stopped: string[];
  problems: { id: string; error: string }[];
  records: ChildRecord[];
}

/** a child's own log file: its id with the characters a file name cannot hold replaced (session:owner/repo:login → session_owner_repo_login.log) */
export function childLogFile(p: Paths, id: string): string {
  return join(p.logs, `${id.replace(/[^A-Za-z0-9_.-]/g, "_")}.log`);
}

export function readChildren(io: Io, p: Paths): ChildRecord[] {
  const r = readJson<ChildRecord[]>(io, p.children);
  return r.ok && Array.isArray(r.value) ? r.value : [];
}

export function supervise(io: Io, p: Paths, desired: ChildSpec[]): SuperviseReport {
  const now = io.now();
  const prev = new Map(readChildren(io, p).map((c) => [c.id, c]));
  const report: SuperviseReport = { started: [], stopped: [], problems: [], records: [] };
  const want = new Set(desired.map((c) => c.id));

  for (const [id, rec] of prev) {
    if (want.has(id)) continue;
    if (rec.pid !== null && io.alive(rec.pid)) {
      // the whole tree (#636): a session child's claude and its tool shells lead groups of their own
      const k = io.killTree(rec.pid, identity(rec));
      if (k.ok) report.stopped.push(id);
      else report.problems.push({ id, error: k.error });
      if (!k.ok) report.records.push(rec);
    }
  }

  for (const spec of desired) {
    const rec: ChildRecord = prev.get(spec.id) ?? { id: spec.id, kind: spec.kind, pid: null, starts: [], crashLoop: false, lastError: null };
    rec.starts = rec.starts.filter((t) => now - t < CRASH_LOOP_WINDOW_MS);
    // #647: a live child that runs something else than is now wanted is ended and started again
    let restart = false;
    if (rec.pid !== null && io.alive(rec.pid)) {
      if (!rec.spec || sameCommand(rec.spec, spec)) {
        // no recorded spec: what it runs is unknown, so it is left alone and the record keeps none to compare with
        if (rec.spec) rec.spec = spec;
        report.records.push(rec);
        continue;
      }
      const k = io.killTree(rec.pid, identity(rec));
      if (!k.ok) {
        // no second copy: the record keeps the old spec, so the next tick tries again
        report.problems.push({ id: spec.id, error: k.error });
        report.records.push(rec);
        continue;
      }
      report.stopped.push(spec.id);
      restart = true;
    }
    rec.spec = spec;
    // a deliberate restart is no crash: it neither waits for the window nor counts in it
    if (!restart && rec.starts.length >= CRASH_LOOP_STARTS) {
      rec.crashLoop = true;
      rec.pid = null;
      report.problems.push({ id: spec.id, error: `crash loop: started ${rec.starts.length} times in 30 min; not restarting until the window passes` });
      report.records.push(rec);
      continue;
    }
    rec.crashLoop = false;
    const s = io.spawn(spec.cmd, spec.args, { cwd: spec.cwd, env: spec.env, logFile: childLogFile(p, spec.id) });
    if (s.ok) {
      rec.pid = s.value.pid;
      if (!restart) rec.starts.push(now);
      rec.lastError = null;
      report.started.push(spec.id);
    } else {
      rec.pid = null;
      rec.starts.push(now);
      rec.lastError = s.error;
      report.problems.push({ id: spec.id, error: s.error });
    }
    report.records.push(rec);
  }

  const w = writeJson(io, p.children, report.records);
  if (!w.ok) report.problems.push({ id: "children.json", error: w.error });
  return report;
}

/** only what is on the command line: a launcher must give the same answer every tick, or its child restarts every tick */
const sameCommand = (a: ChildSpec, b: ChildSpec) => JSON.stringify([a.cmd, a.args]) === JSON.stringify([b.cmd, b.args]);

/**
 * The words a recorded pid's command line must hold to be taken for that child and not a stranger on a reused pid: its
 * command and hive (`session <hive>`, `merger <hive>`).
 */
const identity = (rec: ChildRecord) => rec.spec?.args.slice(1, 3);

/** on daemon exit: stop every child it recorded, and everything each one started (#636) */
export function stopAll(io: Io, p: Paths): void {
  for (const rec of readChildren(io, p)) if (rec.pid !== null && io.alive(rec.pid)) io.killTree(rec.pid, identity(rec));
  writeJson(io, p.children, []);
}
