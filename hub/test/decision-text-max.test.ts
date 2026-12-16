import { describe, expect, it } from "vitest";
import { DECISION_TEXT_MAX as core } from "../src/shared/core/decisions.js";
import { DECISION_TEXT_MAX } from "../src/shared/types.js";

describe("DECISION_TEXT_MAX", () => {
  it("is the same limit in the hub's types and the core's shared decisions (#564)", () => {
    expect(DECISION_TEXT_MAX).toBe(core);
  });
});
