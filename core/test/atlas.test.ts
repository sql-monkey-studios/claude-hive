// Check A08 (#397): can the account's Claude Code load Atlas?
import { describe, expect, it } from "vitest";
import { atlasCheck, atlasReport, findAtlas } from "../src/atlas.js";
import { fakeIo } from "../src/io/fake.js";
import { err, ok } from "../src/result.js";

const H = "/home/me";
const DIR = "~/.claude";
const SKILL = (root: string) => `${root}/skills/atlas-implement/SKILL.md`;
const installed = (o: Record<string, unknown>) => JSON.stringify({ version: 2, plugins: o });

describe("findAtlas", () => {
  it("finds Atlas synced by the organization, including the atlas~g3 folder", () => {
    expect(findAtlas(fakeIo({ home: H, files: { [SKILL(`${H}/.claude/plugins/synced/org_1/atlas`)]: "" } }), DIR)).toEqual(ok(`${H}/.claude/plugins/synced/org_1/atlas`));
    expect(findAtlas(fakeIo({ home: H, files: { [SKILL(`${H}/.claude/plugins/synced/org_1/atlas~g3`)]: "" } }), DIR)).toEqual(ok(`${H}/.claude/plugins/synced/org_1/atlas~g3`));
  });

  it("finds Atlas in installed_plugins.json", () => {
    const path = `${H}/.claude/plugins/cache/mk/atlas/1.0`;
    const io = fakeIo({ home: H, files: { [`${H}/.claude/plugins/installed_plugins.json`]: installed({ "atlas@mk": [{ installPath: path }] }), [SKILL(path)]: "" } });
    expect(findAtlas(io, DIR)).toEqual(ok(path));
  });

  it("does not count an installed Atlas that settings.json disables", () => {
    const path = `${H}/.claude/plugins/cache/mk/atlas/1.0`;
    const io = fakeIo({
      home: H,
      files: {
        [`${H}/.claude/plugins/installed_plugins.json`]: installed({ "atlas@mk": [{ installPath: path }] }),
        [SKILL(path)]: "",
        [`${H}/.claude/settings.json`]: JSON.stringify({ enabledPlugins: { "atlas@mk": false } }),
      },
    });
    expect(findAtlas(io, DIR)).toEqual(ok(null));
  });

  it("does not count a plugin folder that lacks the atlas-implement skill", () => {
    const io = fakeIo({ home: H, files: { [`${H}/.claude/plugins/synced/org_1/atlas/README.md`]: "" } });
    expect(findAtlas(io, DIR)).toEqual(ok(null));
  });

  it("is an error, not a missing plugin, when installed_plugins.json cannot be read", () => {
    const io = fakeIo({ home: H, files: { [`${H}/.claude/plugins/installed_plugins.json`]: "{not json" } });
    const r = findAtlas(io, DIR);
    expect(r.ok).toBe(false);
  });

  it("finds nothing on a bare config dir", () => {
    expect(findAtlas(fakeIo({ home: H }), "/elsewhere/.claude")).toEqual(ok(null));
  });
});

describe("atlasCheck / atlasReport", () => {
  it("PASSes when found, FAILs with the fix when missing, UNKNOWN when unreadable or not looked for", () => {
    expect(atlasCheck("alice", DIR, ok("/x/atlas"))).toMatchObject({ id: "A08", scope: "account:alice", status: "PASS" });
    expect(atlasCheck("alice", DIR, ok(null))).toMatchObject({ status: "FAIL", detail: expect.stringContaining("CLAUDE_CONFIG_DIR=~/.claude") });
    expect(atlasCheck("alice", DIR, err("boom"))).toMatchObject({ status: "UNKNOWN", detail: "boom" });
    expect(atlasCheck("alice", DIR, undefined)).toMatchObject({ status: "UNKNOWN" });
  });

  it("reports one line per account, with the fix for a missing Atlas", () => {
    const io = fakeIo({ home: H, files: { [SKILL(`${H}/.claude/plugins/synced/o/atlas`)]: "" } });
    const lines = atlasReport(io, [{ login: "alice", claudeConfigDir: DIR }, { login: "bob", claudeConfigDir: "/b/.claude" }]);
    expect(lines[0]).toContain("alice: Atlas at ");
    expect(lines[1]).toContain("bob: Atlas is missing (A08)");
    expect(lines[1]).toContain("CLAUDE_CONFIG_DIR=/b/.claude");
  });
});
