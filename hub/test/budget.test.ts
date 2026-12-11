import { describe, expect, it } from "vitest";
import { type BudgetAccount, effectiveStop, hiveBudget } from "../src/shared/budget.js";

const NOW = 1_800_000_000;
const acct = (handle: string, over: Partial<BudgetAccount> = {}): BudgetAccount => ({
  handle,
  displayName: handle,
  active: true,
  plan: "pro",
  weekly: 0,
  weeklyStop: 80,
  resetSpendHours: 24,
  weeklyResetAt: NOW + 3 * 86400,
  ...over,
});

describe("hiveBudget (#470)", () => {
  it("splits the bar evenly between equal Pro accounts", () => {
    const b = hiveBudget([acct("a", { weekly: 40 }), acct("b", { weekly: 0 })], NOW);
    expect(b.segments.map((s) => s.share)).toEqual([0.5, 0.5]);
    expect(b.segments[0].used).toBe(0.5);
    expect(b.segments[1].used).toBe(0);
    expect(b.leftPct).toBe(75);
  });

  it("weights a Max 5x account five times a Pro", () => {
    const b = hiveBudget([acct("pro", { weekly: 80 }), acct("max", { plan: "max5", weekly: 0 })], NOW);
    expect(b.segments[0].share).toBeCloseTo(1 / 6);
    expect(b.segments[1].share).toBeCloseTo(5 / 6);
    // the spent Pro is a sixth of the budget
    expect(b.leftPct).toBe(83);
  });

  it("counts an account past its stop as fully spent, never below zero left", () => {
    const b = hiveBudget([acct("a", { weekly: 95 })], NOW);
    expect(b.segments[0].used).toBe(1);
    expect(b.leftPct).toBe(0);
  });

  it("raises the stop to 100 in the last hours before the weekly reset", () => {
    const a = acct("a", { weekly: 90, weeklyResetAt: NOW + 3600 });
    expect(effectiveStop(a, NOW)).toBe(100);
    const b = hiveBudget([a], NOW);
    expect(b.segments[0].stop).toBe(100);
    expect(b.leftPct).toBe(10);
    // outside the window the configured stop holds
    expect(effectiveStop(acct("b", { weeklyResetAt: NOW + 2 * 86400 }), NOW)).toBe(80);
    expect(effectiveStop(acct("c", { weeklyResetAt: null }), NOW)).toBe(80);
  });

  it("leaves switched-out accounts out of the bar", () => {
    const b = hiveBudget([acct("a", { weekly: 0 }), acct("b", { active: false, weekly: 80 })], NOW);
    expect(b.segments.map((s) => s.handle)).toEqual(["a"]);
    expect(b.segments[0].share).toBe(1);
    expect(b.leftPct).toBe(100);
  });

  it("reports nothing left when no account has reported usage", () => {
    const b = hiveBudget([acct("a", { weekly: null })], NOW);
    expect(b.segments[0].used).toBeNull();
    expect(b.leftPct).toBeNull();
  });
});
