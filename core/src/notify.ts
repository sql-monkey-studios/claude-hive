// The one FIRE path on a machine (spec section 7, module 11, #328). A FIRE is a problem a person must act on that the
// hive cannot fix. Most FIREs are raised by the hub from machine reports; a machine raises its own only for what the
// hub cannot see: a crash loop, being blocked by the old system, and the hub itself being unreachable. While the hub
// is unreachable the machine also raises any check that has been failing for 5 minutes, because nobody else can.
// One FIRE per problem per episode; it clears when the problem does. Every raise and clear goes to fires.log.
// Delivery: the hub first; ntfy when the hub cannot be reached and the hive has a topic; undelivered FIREs are retried
// every tick and shown first by `hive status`.
import { join } from "node:path";
import type { CheckResult } from "./checks/types.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { err, ok, type Result } from "./result.js";

export const RAISE_AFTER_MS = 5 * 60_000;

export interface FireRecord {
  key: string;
  scope: string;
  text: string;
  /** when the problem was first seen in this episode */
  since: number;
  /** when it was raised (sent for delivery); null while it is younger than RAISE_AFTER_MS */
  raisedAt: number | null;
  deliveredVia: "hub" | "ntfy" | null;
  lastError: string | null;
}

export interface FireState {
  /** first tick the hub could not be reached in the current outage; null while it is reachable */
  hubDownSince: number | null;
  open: Record<string, FireRecord>;
  /** FIREs the hub holds open that this machine has cleared but not yet told the hub about: sent again each tick */
  clearing?: Record<string, FireRecord>;
}

export interface Delivery {
  /** the hub's `fire` message (#326); absent until the hub protocol exists */
  hub?: (f: FireRecord) => Promise<Result<void>>;
  /** the hub's `fire` message with `clear`: ends on the hub a FIRE this machine raised there */
  hubClear?: (f: FireRecord) => Promise<Result<void>>;
  /** the ntfy topic of the hive a FIRE belongs to (machine-wide FIREs: the first served hive with one), or null */
  ntfyTopic: (scope: string) => string | null;
  ntfyServer?: string;
}

const stateFile = (p: Paths) => join(p.cache, "fires.json");
/** the FIREs this machine raised, one line each (the machine's activity shows its tail, #423) */
export const firesLog = (p: Paths) => join(p.logs, "fires.log");
const logFile = firesLog;

export function readFires(io: Io, p: Paths): FireState {
  const r = readJson<FireState>(io, stateFile(p));
  return r.ok && r.value && typeof r.value === "object" && r.value.open ? r.value : { hubDownSince: null, open: {} };
}

function appendLog(io: Io, p: Paths, line: string): Result<void> {
  const prev = io.exists(logFile(p)) ? io.readFile(logFile(p)) : ok("");
  if (!prev.ok) return prev;
  return io.writeFile(logFile(p), prev.value + `${new Date(io.now()).toISOString()} ${line}\n`);
}

/** the problems this machine must raise itself this tick, keyed so one problem is one FIRE */
export function machineProblems(results: CheckResult[], hubDown: boolean): { key: string; scope: string; text: string; now: boolean }[] {
  const out: { key: string; scope: string; text: string; now: boolean }[] = [];
  for (const r of results) {
    if (r.status === "PASS") continue;
    const key = `${r.id}|${r.scope}`;
    // a crash loop and the old-system block are raised by the machine straight away: the hub may never hear of them
    if (r.id === "M06" || r.id === "D01" || r.id === "D00") out.push({ key, scope: r.scope, text: `${r.id} ${r.detail}`, now: true });
    // the hub raises everything else from reports; with the hub down, the machine does it after RAISE_AFTER_MS
    else if (hubDown) out.push({ key, scope: r.scope, text: `${r.id} ${r.detail}`, now: false });
  }
  return out;
}

async function deliver(io: Io, f: FireRecord, d: Delivery, hubDown: boolean): Promise<Result<"hub" | "ntfy">> {
  const errors: string[] = [];
  if (d.hub && !hubDown) {
    const h = await d.hub(f);
    if (h.ok) return ok("hub");
    errors.push(`hub: ${h.error}`);
  } else errors.push(d.hub ? "hub unreachable" : "no hub connection yet");
  const topic = d.ntfyTopic(f.scope);
  if (topic) {
    const r = await io.http(`${d.ntfyServer ?? "https://ntfy.sh"}/${encodeURIComponent(topic)}`, {
      method: "POST",
      headers: { Title: "Hive FIRE", Priority: "urgent", Tags: "fire" },
      body: `${f.scope}: ${f.text}`.slice(0, 3800),
    });
    if (r.ok && r.value.status < 300) return ok("ntfy");
    errors.push(`ntfy: ${r.ok ? `HTTP ${r.value.status}` : r.error}`);
  } else errors.push("no ntfy topic");
  return err(errors.join("; "));
}

/**
 * Update FIRE episodes from this tick's results and deliver what is due. `hubReachable` is whether this tick's report
 * reached the hub. Returns the FIREs still undelivered.
 */
export async function processFires(io: Io, p: Paths, results: CheckResult[], hubReachable: boolean, d: Delivery): Promise<FireRecord[]> {
  const now = io.now();
  const st = readFires(io, p);
  st.hubDownSince = hubReachable ? null : (st.hubDownSince ?? now);
  const hubDown = st.hubDownSince !== null && now - st.hubDownSince >= RAISE_AFTER_MS;
  const problems = machineProblems(results, !hubReachable);
  if (st.hubDownSince !== null) problems.push({ key: "H02|hub", scope: "machine", text: "the hub cannot be reached", now: false });

  const active = new Set(problems.map((x) => x.key));
  const clearing = (st.clearing ??= {});
  for (const [key, rec] of Object.entries(st.open)) {
    if (active.has(key)) continue;
    if (rec.raisedAt !== null) appendLog(io, p, `CLEARED ${key}`);
    // the hub keeps a FIRE it was given open until told otherwise (a machine-raised FIRE has no report to end it)
    if (rec.deliveredVia === "hub") clearing[key] = rec;
    delete st.open[key];
  }
  for (const [key, rec] of Object.entries(clearing)) {
    // a new episode of the same problem: the hub's FIRE is still the right one, so it is not cleared
    if (active.has(key) || !d.hubClear) {
      delete clearing[key];
      continue;
    }
    if (!hubReachable) continue;
    const r = await d.hubClear(rec);
    if (r.ok) {
      delete clearing[key];
      appendLog(io, p, `CLEARED ${key} on the hub`);
    }
  }
  for (const x of problems) {
    const rec: FireRecord = st.open[x.key] ?? { key: x.key, scope: x.scope, text: x.text, since: now, raisedAt: null, deliveredVia: null, lastError: null };
    rec.text = x.text;
    st.open[x.key] = rec;
    if (rec.raisedAt === null && (x.now || now - rec.since >= RAISE_AFTER_MS)) {
      rec.raisedAt = now;
      appendLog(io, p, `FIRE ${x.key}: ${x.text}`);
    }
    if (rec.raisedAt !== null && rec.deliveredVia === null) {
      const r = await deliver(io, rec, d, hubDown || !hubReachable);
      if (r.ok) {
        rec.deliveredVia = r.value;
        rec.lastError = null;
        appendLog(io, p, `DELIVERED ${x.key} via ${r.value}`);
      } else rec.lastError = r.error;
    }
  }
  writeJson(io, stateFile(p), st);
  return Object.values(st.open).filter((f) => f.raisedAt !== null && f.deliveredVia === null);
}
