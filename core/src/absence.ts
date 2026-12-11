// Absent accounts (#458): who the triagemaster takes tickets from, and how a paused account hands its own work over first.
//
//  - silent: no fresh machine report for the hive's absence hours (hive.json absentHours, default 16 h), whatever the reason.
//    An account the hub has never had a report from is unknown, not absent (a hub restart must not empty every account).
//  - paused: turned off on the site. A paused account whose machine still reports runs one hand-over pass (session.ts)
//    that unassigns its own tickets; the triagemaster takes what is left only once that pass is over (HANDOVER_GRACE_MS
//    with no update on the ticket), and at once from a paused account whose machine does not report (nobody can hand over).
import { absentHoursOf, type HiveConfig } from "./shared/config.js";
import type { Live } from "./resolve.js";

/** a machine report younger than this is "reporting now" (the machine reports every tick) */
export const REPORT_FRESH_MS = 15 * 60_000;
/** a paused account's ticket with no update this long is past its hand-over pass (a pass is capped at 2 h) */
export const HANDOVER_GRACE_MS = 2 * 3600_000;

export type Absence = { kind: "silent"; hours: number } | { kind: "paused"; reporting: boolean };

/** why the account counts as absent now, or null when it does not */
export function absenceOf(hive: HiveConfig, live: Live | null, login: string, now: number): Absence | null {
  const at = live?.usage?.[login]?.at ?? live?.usage?.[login.toLowerCase()]?.at;
  const reporting = typeof at === "number" && now - at < REPORT_FRESH_MS;
  if (hive.accounts[login]?.paused) return { kind: "paused", reporting };
  if (typeof at !== "number") return null;
  const limit = absentHoursOf(hive.settings) * 3600_000;
  return now - at >= limit ? { kind: "silent", hours: Math.floor((now - at) / 3600_000) } : null;
}

/** every absent account of the hive, by login */
export function absences(hive: HiveConfig, live: Live | null, now: number): Record<string, Absence> {
  const out: Record<string, Absence> = {};
  for (const login of Object.keys(hive.accounts)) {
    const a = absenceOf(hive, live, login, now);
    if (a) out[login] = a;
  }
  return out;
}

/** the triagemaster takes this account's item (ticket updated at `updatedAt`) now */
export function takeable(a: Absence, updatedAt: string, now: number): boolean {
  if (a.kind === "silent") return true;
  if (!a.reporting) return true;
  const u = Date.parse(updatedAt);
  return !Number.isFinite(u) || now - u >= HANDOVER_GRACE_MS;
}

/** how the prompt's account list says an account is absent; the fingerprint form has no hour count, so the hours moving never ends a pass */
export function absenceWords(a: Absence, hive: HiveConfig, forFingerprint: boolean): string {
  if (a.kind === "paused") return a.reporting ? "paused (assign nothing; it hands over its own tickets first, the triagemaster takes what is left)" : "paused (assign nothing; its machine is not reporting, so the triagemaster takes its tickets now)";
  return `absent (no machine report for ${forFingerprint ? `${absentHoursOf(hive.settings)}+` : `${a.hours}`} h: the triagemaster takes its tickets; assign it nothing)`;
}
