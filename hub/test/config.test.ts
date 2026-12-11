import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig, siteHive } from "../src/server/config.js";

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

it("shows the first served hive on the site unless hive names another, which must be served", () => {
  const f = join(mkdtempSync(join(tmpdir(), "cfg-")), "hub.config.json");
  const base = { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "T" }] };
  expect(siteHive(base)).toBeNull();
  expect(siteHive({ ...base, hives: ["o/one", "o/two"] })).toBe("o/one");
  writeFileSync(f, JSON.stringify({ ...base, hives: ["o/one", "o/two"], hive: "o/two" }));
  expect(siteHive(loadConfig(f))).toBe("o/two");
  writeFileSync(f, JSON.stringify({ ...base, hives: ["o/one"], hive: "o/other" }));
  expect(() => loadConfig(f)).toThrow(/must be one of hives/);
});

it("loads the config `hive create` writes: no projects, one served hive", () => {
  const f = join(mkdtempSync(join(tmpdir(), "cfg-")), "hub.config.json");
  writeFileSync(f, JSON.stringify({ hiveName: "new-hive", studioName: "new-hive", projects: [], hives: ["acme/new-hive"] }, null, 2) + "\n");
  const c = loadConfig(f);
  expect(c.projects).toEqual([]);
  expect(siteHive(c)).toBe("acme/new-hive");
  // still refused when the hub serves nothing
  writeFileSync(f, JSON.stringify({ hiveName: "h", studioName: "s", projects: [] }));
  expect(() => loadConfig(f)).toThrow(/needs hiveName and projects/);
  writeFileSync(f, JSON.stringify({ hiveName: "h", studioName: "s", projects: [], hives: [] }));
  expect(() => loadConfig(f)).toThrow(/needs hiveName and projects/);
});

it("warns, and does not refuse, when a leftover studio key names the old studio repo (#476)", () => {
  const f = join(mkdtempSync(join(tmpdir(), "cfg-")), "hub.config.json");
  const base = { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "T" }] };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  writeFileSync(f, JSON.stringify({ ...base, studio: { repo: "o/studio" } }));
  expect(loadConfig(f).projects).toHaveLength(1);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toMatch(/studio.*ignored/);
  // even a malformed one is only a warning now
  writeFileSync(f, JSON.stringify({ ...base, studio: { repo: "not a repo" } }));
  expect(() => loadConfig(f)).not.toThrow();
});
