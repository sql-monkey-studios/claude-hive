// Who holds the triagemaster role (issue #185): the ONE rule, shared by the hub and every machine. This is the hub's copy;
// the scripts' copy is template/tools/agents/hive-tm-liveness.sh. Both must pass template/tools/agents/tests/tm-liveness-vectors.json
// (hub/test/tmliveness.test.ts and template/tools/agents/tests/tm-liveness.sh run the same vectors). Spec: hive.md "TM liveness".
//
// An account is ELIGIBLE when it is in (the caller passes only accounts that are in, in queue order), was heard (any
// channel message or tick) within TM_HEARD_SEC, is not at its 5h or weekly stop, is not throttled, and (#242) its beacon does not say repo_access=0.
// It is LEASED when it is eligible and its newest tick (hive-tm-tick.sh: its TM loop is healthy) is at most TM_LEASE_SEC old.
// An unexpired #hive failover takeover counts as a tick at the takeover's message time.
// Holder: (1) an unexpired takeover whose taker is eligible and leased; (2) else the first eligible, leased account in the
// queue, unless an incumbent (#214, a machine with a stale hub relay) ranks above it and is eligible: then the incumbent; (3) else the first eligible account (nobody ticks: an older hive, or a bootstrap); (4) else the account whose stop
// lifts soonest; (5) else the queue head.

/** a tick older than this ends the lease: the TM loop has not run healthy for 30 min */
export const TM_LEASE_SEC = 1800;
/** heard nothing (message or tick) for this long: offline (the beacon's hourly keepalive plus 15 min slack) */
export const TM_HEARD_SEC = 4500;

export interface TmAccountFacts {
  handle: string;
  /** epoch s of the newest channel message from it (any type), or null */
  heard: number | null;
  /** epoch s of its newest tick (hub-stamped, or a channel TICK), or null */
  tick: number | null;
  /** 0 = not at a stop; else the epoch s its 5h or weekly stop lifts (-1 = at a stop, lift unknown) */
  stopUntil: number;
  throttled?: boolean;
  /** (#242) false when its beacon says repo_access=0 (it cannot read the studio repo or push to a stacked repo): not eligible.
   * Undefined (no fact, an old install) stays eligible, so a rollout never strands the role. */
  repoAccess?: boolean;
}

export interface TmTakeover {
  holder: string;
  /** epoch s of the TM "<h> until failover <exp>" message */
  at: number;
  until: number;
}

export interface TmFacts {
  now: number;
  /** the accounts that are in, best first (the studio queue) */
  queue: TmAccountFacts[];
  takeover?: TmTakeover | null;
  /** (#214) only from a machine whose hub relay went stale: the previous holder. It stays while eligible against a LOWER-ranked
   * leased pick, because a stale relay cannot show its lease. The hub never sets it. */
  incumbent?: string | null;
}

export type TmReason = "takeover" | "leased" | "eligible" | "incumbent" | "soonest-free" | "queue-head" | "none";

export interface TmVerdict {
  holder: string | null;
  reason: TmReason;
}

export function tmHolder(f: TmFacts): TmVerdict {
  const { now } = f;
  const to = f.takeover && f.takeover.until > now ? f.takeover : null;
  const tickOf = (a: TmAccountFacts) => {
    let t = a.tick;
    if (to && to.holder.toLowerCase() === a.handle.toLowerCase() && (t === null || to.at > t)) t = to.at;
    return t;
  };
  const eligible = (a: TmAccountFacts) => {
    const t = tickOf(a);
    const heard = Math.max(a.heard ?? -Infinity, t ?? -Infinity);
    return heard !== -Infinity && now - heard <= TM_HEARD_SEC && a.stopUntil === 0 && !a.throttled && a.repoAccess !== false;
  };
  const leased = (a: TmAccountFacts) => {
    const t = tickOf(a);
    return eligible(a) && t !== null && now - t <= TM_LEASE_SEC;
  };
  if (to) {
    const a = f.queue.find((x) => x.handle.toLowerCase() === to.holder.toLowerCase());
    if (a && leased(a)) return { holder: a.handle, reason: "takeover" };
  }
  const l = f.queue.find(leased);
  if (l) {
    const inc = f.incumbent?.toLowerCase();
    const i = inc ? f.queue.slice(0, f.queue.indexOf(l)).find((x) => x.handle.toLowerCase() === inc && eligible(x)) : undefined;
    return i ? { holder: i.handle, reason: "incumbent" } : { holder: l.handle, reason: "leased" };
  }
  const e = f.queue.find(eligible);
  if (e) return { holder: e.handle, reason: "eligible" };
  let best: TmAccountFacts | null = null;
  for (const a of f.queue) if (a.stopUntil > 0 && (!best || a.stopUntil < best.stopUntil)) best = a;
  if (best) return { holder: best.handle, reason: "soonest-free" };
  if (f.queue.length) return { holder: f.queue[0].handle, reason: "queue-head" };
  return { holder: null, reason: "none" };
}

/**
 * Why each account ranked above the holder was passed over (issue #272: "why is X the TM" must be answered from state, with the
 * rule and the cause). One line per skipped account, in queue order, e.g. "at its usage stop until 2026-12-03T17:00:00Z" or
 * "its machine sent no TM tick for 41 min (the lease is 30 min)".
 */
export function tmSkips(f: TmFacts, holder: string | null): { handle: string; why: string }[] {
  const { now } = f;
  const out: { handle: string; why: string }[] = [];
  const min = (s: number) => `${Math.max(1, Math.round(s / 60))} min`;
  for (const a of f.queue) {
    if (holder && a.handle.toLowerCase() === holder.toLowerCase()) break;
    const heard = Math.max(a.heard ?? -Infinity, a.tick ?? -Infinity);
    let why: string;
    if (heard === -Infinity) why = "nothing heard from its machine";
    else if (now - heard > TM_HEARD_SEC) why = `nothing heard from its machine for ${min(now - heard)} (offline after ${min(TM_HEARD_SEC)})`;
    else if (a.stopUntil > 0) why = `at its usage stop until ${new Date(a.stopUntil * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")}`;
    else if (a.stopUntil < 0) why = "at its usage stop (lift time unknown)";
    else if (a.throttled) why = "its machine is throttled";
    else if (a.repoAccess === false) why = "it cannot read the studio repo or push to a stacked repo";
    else if (a.tick === null) why = "its machine has sent no TM tick (its TM loop is not running healthy)";
    else if (now - a.tick > TM_LEASE_SEC) why = `its machine sent no TM tick for ${min(now - a.tick)} (the lease is ${min(TM_LEASE_SEC)})`;
    else why = "it ranks above, but the holder has a takeover or incumbency";
    out.push({ handle: a.handle, why });
  }
  return out;
}
