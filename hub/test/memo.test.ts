import { describe, expect, it } from "vitest";
import { ttlMemo } from "../src/server/memo.js";

describe("ttlMemo", () => {
  it("computes once per window, then again once the window has passed", () => {
    let t = 1000;
    let calls = 0;
    const get = ttlMemo(() => ++calls, 10_000, () => t);
    expect(get()).toBe(1);
    t += 9_999;
    expect(get()).toBe(1);
    t += 1;
    expect(get()).toBe(2);
    expect(calls).toBe(2);
  });
});
