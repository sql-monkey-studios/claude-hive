// core/src/shared is what the hub's build copies into hub/src/shared/core/ (#344); a file can only be copied alone if
// it imports nothing.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = join(dirname(fileURLToPath(import.meta.url)), "../src/shared");

describe("core/src/shared", () => {
  it("has files, and none of them imports anything", () => {
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
    expect(files).toContain("config.ts");
    for (const f of files) expect(readFileSync(join(dir, f), "utf8"), f).not.toMatch(/^\s*(import|export\s.*\sfrom)\s/m);
  });
});
