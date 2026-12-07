import { describe, expect, it } from "vitest";
import * as pace from "../src/pace.js";
import { fiveHourStopped, stopLimits, weeklyStopped } from "../src/shared/stops.js";

describe("stops", () => {
  it("pace re-exports the stop rules", () => {
    expect(pace.fiveHourStopped).toBe(fiveHourStopped);
    expect(pace.weeklyStopped).toBe(weeklyStopped);
  });
  it("fills the stop limits with their defaults", () => {
    expect(stopLimits({})).toEqual({ fiveHourStop: 90, weeklyStop: 100, resetSpendHours: 24 });
    expect(stopLimits({ fiveHourStop: 80 }).fiveHourStop).toBe(80);
  });
});
