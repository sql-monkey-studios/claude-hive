// The usage stops, pure and import-free so the hub gets the same rules through scripts/sync-core.mjs: the keys of
// accounts/<login>.json "limits" with their defaults, and when an account is at its 5-hour or weekly stop.

/** the keys of accounts/<login>.json "limits", with their defaults and allowed ranges */
export const LIMITS = {
  /** 5-hour stop: at this % of the 5-hour window the account starts nothing until the window resets */
  fiveHourStop: { dflt: 90, min: 1, max: 100 },
  /** weekly stop: at this % of the week the account starts nothing, except in the resetSpendHours before the reset */
  weeklyStop: { dflt: 100, min: 1, max: 100 },
  /** the hours before the weekly reset in which the weekly stop does not apply (that window spends what is left) */
  resetSpendHours: { dflt: 24, min: 0, max: 72 },
  /** AHEAD when the 5-hour use is this many points over the target */
  paceMargin: { dflt: 10, min: 5, max: 20 },
  /** 1: a reserve account, which takes new tickets only while a regular account cannot work */
  reserve: { dflt: 0, min: 0, max: 1 },
} as const;
export type LimitKey = keyof typeof LIMITS;

/** the part of an account's limits the weekly stop reads */
export interface WeeklyLimits {
  weeklyStop: number;
  resetSpendHours: number;
}

/** the stop limits of an account's `limits` object, defaults filled in */
export function stopLimits(limits: Record<string, number>): { fiveHourStop: number; weeklyStop: number; resetSpendHours: number } {
  return {
    fiveHourStop: limits.fiveHourStop ?? LIMITS.fiveHourStop.dflt,
    weeklyStop: limits.weeklyStop ?? LIMITS.weeklyStop.dflt,
    resetSpendHours: limits.resetSpendHours ?? LIMITS.resetSpendHours.dflt,
  };
}

/**
 * At the weekly stop, so start no work at all: used >= the account's weekly stop outside the resetSpendHours before the
 * reset (an unknown reset counts as outside), or at 100% with the reset ahead or unknown, grace or not. Unknown use: no.
 */
export function weeklyStopped(used: number | null, resetsAt: number | null, l: WeeklyLimits, now: number): boolean {
  if (used === null) return false;
  if (used >= 100 && (resetsAt === null || resetsAt > now)) return true;
  return weeklyCapped(used, resetsAt, l, now);
}

/** the weekly stop proper, without the 100% rule */
export function weeklyCapped(used: number, resetsAt: number | null, l: WeeklyLimits, now: number): boolean {
  if (used < l.weeklyStop) return false;
  return resetsAt === null || resetsAt - now > l.resetSpendHours * 3600_000;
}

/** at the 5-hour stop with the window still open (an unknown reset counts as open) */
export function fiveHourStopped(used: number | null, resetsAt: number | null, stop: number, now: number): boolean {
  return used !== null && used >= stop && (resetsAt === null || resetsAt > now);
}
