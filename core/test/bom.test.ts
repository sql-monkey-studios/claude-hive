import { describe, expect, it } from "vitest";
import { readJson, stripBom } from "../src/io/types.js";
import type { Io } from "../src/io/types.js";

describe("readJson and a byte-order mark", () => {
  it("reads a file Windows PowerShell wrote with a BOM (it stopped the whole hive, 2026-12-07)", () => {
    const io = { readFile: () => ({ ok: true, value: '\uFEFF{ "succession": 2 }' }) } as unknown as Io;
    expect(readJson(io, "accounts/agage-JG.json")).toEqual({ ok: true, value: { succession: 2 } });
  });
  it("leaves text without a BOM alone", () => {
    expect(stripBom("{}")).toBe("{}");
    expect(stripBom("")).toBe("");
  });
});
