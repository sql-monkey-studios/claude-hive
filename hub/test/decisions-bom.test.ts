import { describe, expect, it } from "vitest";
import { json } from "../src/server/hives/decisions.js";

describe("config JSON with a byte-order mark", () => {
  it("parses (Windows PowerShell writes one; it stopped the whole hive, 2026-12-07)", () => {
    expect(json("accounts/agage-JG.json", '\uFEFF{ "paused": false }')).toEqual({ ok: true, value: { paused: false } });
  });
  it("still reports real bad JSON", () => {
    expect(json("a.json", "{").ok).toBe(false);
  });
});
