import { describe, expect, it } from "vitest";
import { readHiveSettings } from "../src/install.js";
import type { GhAs } from "../src/io/ghas.js";

const HIVE_JSON = '{ "name": "Test", "hubUrl": "https://hub.example.com", "release": "v2.0.0", "autoUpgrade": true }';
const ghReturning = (body: string) => ({ api: async () => ({ ok: true, value: body }) }) as unknown as GhAs;

describe("hive install reads hive.json with a byte-order mark", () => {
  it("reads a hive.json Windows PowerShell wrote with a BOM (the daemon and hub already do)", async () => {
    const r = await readHiveSettings(ghReturning("﻿" + HIVE_JSON), "ann", "acme/hive");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.name).toBe("Test");
  });
  it("still reports real bad JSON", async () => {
    const r = await readHiveSettings(ghReturning("{"), "ann", "acme/hive");
    expect(r.ok).toBe(false);
  });
});
