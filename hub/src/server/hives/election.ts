// TM election (spec section 5): the hub alone elects, from the config repo's succession order and liveness from
// machine reports. Machines never elect. An account at its usage stop, or whose session check A04 FAILs, is skipped
// while another is eligible, with hysteresis both ways. Pure apart from the memory it is handed to update.
import { PROTOCOL_TICK_MS, type TmHolder, type UsageSnapshot } from "../../shared/core/protocol.js";
import { fiveHourStopped, stopLimits, weeklyStopped } from "../../shared/core/stops.js";
import type { AccountDecision } from "./decisions.js";

/** a usage snapshot this old or older says nothing about now, so it never makes an account ineligible */
export const USAGE_FRESH_MS = 30 * 60_000;
/** a skipped account must be eligible this long, without a break, before it takes the role back from a sitting holder */
export const HANDBACK_MS = 10 * 60_000;
/**
 * a sitting holder is replaced once it has been ineligible this long without a break (2 protocol ticks). Time, not a
 * count of elections: the hub also elects on every report and claim, so two elections can be a second apart.
 */
export const SKIP_MS = 2 * PROTOCOL_TICK_MS;

export interface LiveAccount {
  login: string;
  /** the machine it is live on (its claimed machine when it has a claim) */
  machineId: string;
  /** the snapshot from the machine report chosen for this account; null when none */
  usage?: UsageSnapshot | null;
  /** the detail of a FAILing A04 (session check) for this account, null when it does not FAIL */
  a04Fail?: string | null;
}

/** hysteresis state for one hive, keyed by lowercase login */
export interface ElectionMemory {
  /** when the account's current run of ineligibility began */
  ineligibleSince: Record<string, number>;
  /** when an account that was ineligible became eligible again, held while it stays eligible */
  eligibleSince: Record<string, number>;
}

export const newElectionMemory = (): ElectionMemory => ({ ineligibleSince: {}, eligibleSince: {} });

/** succession ascending, unnumbered accounts after numbered ones, then by login so ties break the same way everywhere */
export function successionOrder(a: { login: string; succession: number | null }, b: { login: string; succession: number | null }): number {
  if (a.succession !== b.succession) {
    if (a.succession === null) return 1;
    if (b.succession === null) return -1;
    return a.succession - b.succession;
  }
  return a.login.toLowerCase().localeCompare(b.login.toLowerCase());
}

/** why this account should be skipped now, or null when it is eligible */
function skipReason(c: LiveAccount & AccountDecision, now: number): string | null {
  const l = stopLimits(c.limits ?? {});
  const u = c.usage;
  if (u && now - u.at < USAGE_FRESH_MS) {
    if (u.fiveHour !== null && fiveHourStopped(u.fiveHour, u.fiveHourResetsAt ?? null, l.fiveHourStop, now)) return `${c.login} at its 5-hour stop (${u.fiveHour}% >= ${l.fiveHourStop}%)`;
    if (u.weekly !== null && weeklyStopped(u.weekly, u.weeklyResetsAt ?? null, l, now)) return `${c.login} at its weekly stop (${u.weekly}% >= ${l.weeklyStop}%)`;
  }
  if (c.a04Fail) return `${c.login}'s session FAILs A04: ${c.a04Fail}`;
  return null;
}

/**
 * The best eligible live, unpaused account in succession order holds the TM role. The holder keeps its `since` while it
 * stays the one; any change of account or machine is a new term. Nobody live: no TM. A sitting holder that turns
 * ineligible keeps the role until it has been ineligible for SKIP_MS; a skipped account takes the role back only
 * after HANDBACK_MS of continuous eligibility. When no one is eligible the best live account holds, as before.
 * `memory` is updated in place.
 */
export function elect(
  live: LiveAccount[],
  accounts: Record<string, AccountDecision>,
  current: TmHolder | null,
  now: number,
  fallback: AccountDecision,
  memory: ElectionMemory = newElectionMemory(),
): TmHolder | null {
  const ranked = live
    .map((l) => ({ ...l, ...(accounts[l.login.toLowerCase()] ?? fallback) }))
    .filter((c) => !c.paused)
    .sort(successionOrder)
    .map((c) => ({ c, key: c.login.toLowerCase(), reason: null as string | null }));
  const present = new Set(ranked.map((r) => r.key));
  for (const k of Object.keys(memory.ineligibleSince)) if (!present.has(k)) delete memory.ineligibleSince[k];
  for (const k of Object.keys(memory.eligibleSince)) if (!present.has(k)) delete memory.eligibleSince[k];
  for (const r of ranked) {
    r.reason = skipReason(r.c, now);
    if (r.reason) {
      memory.ineligibleSince[r.key] ??= now;
      delete memory.eligibleSince[r.key];
    } else if (memory.ineligibleSince[r.key] !== undefined) {
      delete memory.ineligibleSince[r.key];
      memory.eligibleSince[r.key] = now;
    }
  }

  const term = (r: (typeof ranked)[number], why: string): TmHolder => {
    if (current && current.login.toLowerCase() === r.key && current.machineId === r.c.machineId) return current;
    return { login: r.c.login, machineId: r.c.machineId, since: now, why };
  };
  const first = ranked[0];
  if (!first) return null;
  const holder = current ? ranked.find((r) => r.key === current.login.toLowerCase() && r.c.machineId === current.machineId) : undefined;
  const best = ranked.find((r) => r.reason === null);
  // nobody eligible: a live holder stays (moving the role would not help), else plain succession
  if (!best) return holder ? current : term(first, "succession; every live account is at a stop or failing");

  const skipped = ranked.slice(0, ranked.indexOf(best)).find((r) => r.reason !== null)?.reason;
  if (!holder) return term(best, skipped ?? "succession");
  if (holder === best) return current;
  const holderOut = holder.reason !== null && now - (memory.ineligibleSince[holder.key] ?? now) >= SKIP_MS;
  if (holderOut) return term(best, holder.reason!);
  if (ranked.indexOf(best) < ranked.indexOf(holder)) {
    const since = memory.eligibleSince[best.key];
    if (since === undefined) return term(best, "succession");
    if (now - since >= HANDBACK_MS) return term(best, `${best.c.login} recovered`);
  }
  return current;
}
