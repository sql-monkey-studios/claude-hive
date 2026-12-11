// The hive's weekly budget (#470): what the switched-in accounts may still spend this week, weighted by plan. Pure: `now`
// is passed in.
import { PLAN_WEIGHT, PLANS, type Plan } from "./core/config.js";

export { PLAN_WEIGHT, PLANS, type Plan };

export const PLAN_LABEL: Record<Plan, string> = { pro: "Pro", max5: "Max 5x", max20: "Max 20x" };

export interface BudgetAccount {
  handle: string;
  displayName: string;
  /** switched in: a switched-out or paused account is not part of the budget */
  active: boolean;
  plan: Plan;
  /** % of the weekly window used, null when its machine has not reported */
  weekly: number | null;
  /** the weekly stop, % used */
  weeklyStop: number;
  /** hours before the weekly reset in which the stop is ignored */
  resetSpendHours: number;
  /** epoch s the weekly window resets, null when unknown */
  weeklyResetAt: number | null;
}

export interface BudgetSegment {
  handle: string;
  displayName: string;
  plan: Plan;
  /** this account's share of the bar, 0-1 */
  share: number;
  /** how much of its own segment is used, 0-1; null when its usage is unknown */
  used: number | null;
  /** % of the week used, as reported */
  weekly: number | null;
  /** the stop in force now: 100 inside the reset window, else the weekly stop */
  stop: number;
  weeklyResetAt: number | null;
}

export interface Budget {
  /** % of the hive's weekly budget left, over the accounts whose usage is known; null when none is */
  leftPct: number | null;
  segments: BudgetSegment[];
}

/** the stop in force now: inside the last resetSpendHours before the reset the account may spend to 100% */
export function effectiveStop(a: BudgetAccount, now: number): number {
  if (a.weeklyResetAt !== null && now < a.weeklyResetAt && now >= a.weeklyResetAt - a.resetSpendHours * 3600) return 100;
  return a.weeklyStop;
}

export function hiveBudget(accounts: BudgetAccount[], now: number): Budget {
  const ins = accounts.filter((a) => a.active);
  const sized = ins.map((a) => {
    const stop = effectiveStop(a, now);
    return { a, stop, width: PLAN_WEIGHT[a.plan] * Math.max(stop, 0) };
  });
  const total = sized.reduce((n, s) => n + s.width, 0);
  let known = 0;
  let spent = 0;
  const segments = sized.map(({ a, stop, width }) => {
    const usedPct = a.weekly === null ? null : Math.min(Math.max(a.weekly, 0), stop);
    if (usedPct !== null) {
      known += width;
      spent += PLAN_WEIGHT[a.plan] * usedPct;
    }
    return {
      handle: a.handle,
      displayName: a.displayName,
      plan: a.plan,
      share: total > 0 ? width / total : 0,
      used: usedPct === null ? null : stop <= 0 ? 1 : usedPct / stop,
      weekly: a.weekly,
      stop,
      weeklyResetAt: a.weeklyResetAt,
    };
  });
  return { leftPct: known > 0 ? Math.round(((known - spent) / known) * 100) : null, segments };
}
