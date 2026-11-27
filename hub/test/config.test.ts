import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/server/config.js";

afterEach(() => vi.restoreAllMocks());

it("warns once that a leftover owners key is ignored", () => {
  const f = join(mkdtempSync(join(tmpdir(), "cfg-")), "hub.config.json");
  const base = { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "T" }] };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  writeFileSync(f, JSON.stringify({ ...base, owners: ["x"] }));
  loadConfig(f);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toMatch(/owners.*ignored/);
  writeFileSync(f, JSON.stringify(base));
  loadConfig(f);
  expect(warn).toHaveBeenCalledTimes(1);
});
