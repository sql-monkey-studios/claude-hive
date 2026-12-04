// TM election (spec section 5): the hub alone elects, from the config repo's succession order and liveness from
// machine reports. Machines never elect. Pure: the same inputs give the same TM.
import type { TmHolder } from "../../shared/core/protocol.js";
import type { AccountDecision } from "./decisions.js";

export interface LiveAccount {
  login: string;
  /** the machine it is live on (its claimed machine when it has a claim) */
  machineId: string;
}

/** succession ascending, unnumbered accounts after numbered ones, then by login so ties break the same way everywhere */
export function successionOrder(a: { login: string; succession: number | null }, b: { login: string; succession: number | null }): number {
  if (a.succession !== b.succession) {
    if (a.succession === null) return 1;
    if (b.succession === null) return -1;
    return a.succession - b.succession;
  }
  return a.login.toLowerCase().localeCompare(b.login.toLowerCase());
}

/**
 * The best live, unpaused account in succession order holds the TM role. The holder keeps its `since` while it stays
 * the best; any change of account or machine is a new term. Nobody live: no TM.
 */
export function elect(live: LiveAccount[], accounts: Record<string, AccountDecision>, current: TmHolder | null, now: number, fallback: AccountDecision): TmHolder | null {
  const ranked = live
    .map((l) => ({ ...l, ...(accounts[l.login.toLowerCase()] ?? fallback) }))
    .filter((c) => !c.paused)
    .sort(successionOrder);
  const best = ranked[0];
  if (!best) return null;
  if (current && current.login.toLowerCase() === best.login.toLowerCase() && current.machineId === best.machineId) return current;
  return { login: best.login, machineId: best.machineId, since: now };
}
