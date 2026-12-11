import { describe, expect, it } from "vitest";
import { PLAN_WEIGHT, parseAccount } from "../src/shared/config.js";

// #470: an account's Claude plan weights its share of the hive's weekly budget
describe("account plan", () => {
  it("defaults to pro when the file names none", () => {
    const r = parseAccount("alice", {});
    expect(r.ok && r.value.plan).toBe("pro");
  });

  it("reads each known plan", () => {
    for (const plan of ["pro", "max5", "max20"]) {
      const r = parseAccount("alice", { plan });
      expect(r.ok && r.value.plan).toBe(plan);
    }
  });

  it("rejects an unknown plan", () => {
    const r = parseAccount("alice", { plan: "team" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("plan");
  });

  it("weights Max 5x and Max 20x by their multiple of Pro", () => {
    expect(PLAN_WEIGHT).toEqual({ pro: 1, max5: 5, max20: 20 });
  });
});
