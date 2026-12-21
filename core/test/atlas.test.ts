// Check A08 (#397): can the account's Claude Code load Atlas?
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { atlasCheck, atlasReport, findAtlas, passPluginDirs } from "../src/atlas.js";
import { fakeIo } from "../src/io/fake.js";
import { expandHome } from "../src/io/types.js";
import { P } from "./helpers.js";
import { err, ok } from "../src/result.js";

const H = "/home/me";
const DIR = "~/.claude";
const SKILL = (root: string) => `${root}/skills/atlas-implement/SKILL.md`;
const installed = (o: Record<string, unknown>) => JSON.stringify({ version: 2, plugins: o });

describe("findAtlas", () => {
  it("finds Atlas synced by the organization, including the atlas~g3 folder", () => {
    expect(findAtlas(fakeIo({ home: H, files: { [SKILL(`${H}/.claude/plugins/synced/org_1/atlas`)]: "" } }), DIR)).toEqual(ok(join(`${H}/.claude/plugins/synced/org_1/atlas`)));
    expect(findAtlas(fakeIo({ home: H, files: { [SKILL(`${H}/.claude/plugins/synced/org_1/atlas~g3`)]: "" } }), DIR)).toEqual(ok(join(`${H}/.claude/plugins/synced/org_1/atlas~g3`)));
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

  it("counts a project-scoped install only when its projectPath covers a hive dir", () => {
    const path = `${H}/.claude/plugins/cache/mk/atlas/1.0`;
    const mk = (projectPath: string) =>
      fakeIo({ home: H, files: { [`${H}/.claude/plugins/installed_plugins.json`]: installed({ "atlas@mk": [{ scope: "project", projectPath, installPath: path }] }), [SKILL(path)]: "" } });
    expect(findAtlas(mk("/work/other-repo"), DIR, ["/hives/acme"])).toEqual(ok(null));
    expect(findAtlas(mk("/work/other-repo"), DIR)).toEqual(ok(null));
    expect(findAtlas(mk("/hives"), DIR, ["/hives/acme"])).toEqual(ok(path));
    expect(findAtlas(mk("/hives/ac"), DIR, ["/hives/acme"])).toEqual(ok(null));
    // a user-scoped entry always counts
    const user = fakeIo({ home: H, files: { [`${H}/.claude/plugins/installed_plugins.json`]: installed({ "atlas@mk": [{ scope: "user", installPath: path }] }), [SKILL(path)]: "" } });
    expect(findAtlas(user, DIR)).toEqual(ok(path));
  });

  it("does not count a synced Atlas that enabledPlugins switches off, matched by the marketplace its meta file names", () => {
    const root = `${H}/.claude/plugins/synced/org_1`;
    const files = (enabled: Record<string, unknown>) => ({
      [SKILL(`${root}/atlas`)]: "",
      [`${root}/atlas.meta.json`]: JSON.stringify({ marketplace_name: "JahnelGroup/atlas-plugins" }),
      [`${H}/.claude/settings.json`]: JSON.stringify({ enabledPlugins: enabled }),
    });
    expect(findAtlas(fakeIo({ home: H, files: files({ "atlas@atlas-plugins": false }) }), DIR)).toEqual(ok(null));
    expect(findAtlas(fakeIo({ home: H, files: files({ "atlas@JahnelGroup/atlas-plugins": false }) }), DIR)).toEqual(ok(null));
    expect(findAtlas(fakeIo({ home: H, files: files({ "atlas@elsewhere": false }) }), DIR)).toEqual(ok(join(`${root}/atlas`)));
    expect(findAtlas(fakeIo({ home: H, files: files({ "atlas@atlas-plugins": true }) }), DIR)).toEqual(ok(join(`${root}/atlas`)));
    // no meta file: any switched-off atlas@* counts
    const bare = { [SKILL(`${root}/atlas`)]: "", [`${H}/.claude/settings.json`]: JSON.stringify({ enabledPlugins: { "atlas@x": false } }) };
    expect(findAtlas(fakeIo({ home: H, files: bare }), DIR)).toEqual(ok(null));
  });

  it("is an error when an existing settings.json cannot be parsed", () => {
    const io = fakeIo({ home: H, files: { [SKILL(`${H}/.claude/plugins/synced/o/atlas`)]: "", [`${H}/.claude/settings.json`]: "{nope" } });
    const r = findAtlas(io, DIR);
    expect(r.ok).toBe(false);
    expect(atlasCheck("alice", DIR, r)).toMatchObject({ status: "UNKNOWN" });
  });

  it("prefers the newest synced generation, numerically", () => {
    const root = `${H}/.claude/plugins/synced/org_1`;
    const io = fakeIo({ home: H, files: { [SKILL(`${root}/atlas`)]: "", [SKILL(`${root}/atlas~g3`)]: "", [SKILL(`${root}/atlas~g10`)]: "" } });
    expect(findAtlas(io, DIR)).toEqual(ok(join(`${root}/atlas~g10`)));
    const io2 = fakeIo({ home: H, files: { [SKILL(`${root}/atlas`)]: "", [SKILL(`${root}/atlas~g3`)]: "" } });
    expect(findAtlas(io2, DIR)).toEqual(ok(join(`${root}/atlas~g3`)));
  });

  it("expands ~, ~/ and ~\\ to the home dir through one shared helper", () => {
    const io = fakeIo({ home: H });
    expect(expandHome(io, "~")).toBe(join(H));
    expect(expandHome(io, "~/.claude")).toBe(join(H, ".claude"));
    expect(expandHome(io, "~\\.claude").startsWith(join(H))).toBe(true);
    expect(expandHome(io, "/abs/.claude")).toBe("/abs/.claude");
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
    const lines = atlasReport(io, P, [{ login: "alice", claudeConfigDir: DIR, hives: ["o/h"] }, { login: "bob", claudeConfigDir: "/b/.claude", hives: ["o/h"] }], () => true);
    expect(lines[0]).toContain("alice: Atlas at ");
    expect(lines[1]).toContain("bob: Atlas is missing (A08)");
    expect(lines[1]).toContain("CLAUDE_CONFIG_DIR=/b/.claude");
  });

  // #550: Atlas is needed only by an account one of whose hives builds with it
  it("passes an account whose hives all have Atlas off, and checks one that has a hive with it on", () => {
    expect(atlasCheck("alice", DIR, ok(null), false)).toMatchObject({ status: "PASS", detail: expect.stringContaining("Atlas is off") });
    const io = fakeIo({ home: H, files: {} });
    const lines = atlasReport(io, P, [{ login: "alice", claudeConfigDir: DIR, hives: ["o/off"] }, { login: "bob", claudeConfigDir: DIR, hives: ["o/off", "o/on"] }], (h) => h === "o/on");
    expect(lines[0]).toBe("alice: Atlas is off for this account's hives: tickets are built with plain Claude Code");
    expect(lines[1]).toContain("bob: Atlas is missing (A08)");
    // no local copy of the hive's config: not known to be on, so not needed
    expect(atlasReport(io, P, [{ login: "carol", claudeConfigDir: DIR, hives: ["o/unsynced"] }])[0]).toContain("Atlas is off");
  });
});

// #575: A08 found Atlas, yet the `claude -p` pass answered `Unknown skill`: the pass names the plugin folders itself
describe("passPluginDirs", () => {
  const synced = `${H}/.claude/plugins/synced/org_1/atlas~g2`;
  const mp = `${H}/.claude/plugins/cache/official/mattpocock-skills/1.3.1`;
  const MP_MANIFEST = `${mp}/.claude-plugin/plugin.json`;
  const settingsOf = (o: Record<string, unknown>) => ({ [`${H}/.claude/settings.json`]: JSON.stringify({ enabledPlugins: o }) });
  const installedMp = { [`${H}/.claude/plugins/installed_plugins.json`]: installed({ "mattpocock-skills@official": [{ scope: "user", installPath: mp }] }), [MP_MANIFEST]: "{}" };

  it("names the very Atlas folder A08 found, so the check and the pass agree", () => {
    const io = fakeIo({ home: H, files: { [SKILL(synced)]: "" } });
    const found = findAtlas(io, DIR);
    expect(found).toEqual(ok(join(synced)));
    expect(passPluginDirs(io, DIR, [], true)).toEqual({ dirs: [join(synced)], problem: null });
  });

  it("adds mattpocock-skills when installed, after Atlas", () => {
    const io = fakeIo({ home: H, files: { [SKILL(synced)]: "", ...installedMp } });
    expect(passPluginDirs(io, DIR, [], true)).toEqual({ dirs: [join(synced), mp], problem: null });
  });

  it("leaves Atlas out when the hive builds without it, but still adds mattpocock-skills", () => {
    const io = fakeIo({ home: H, files: { [SKILL(synced)]: "", ...installedMp } });
    expect(passPluginDirs(io, DIR, [], false)).toEqual({ dirs: [mp], problem: null });
  });

  it("says Atlas is missing (never throws) when the hive wants it and none is there", () => {
    const r = passPluginDirs(fakeIo({ home: H }), DIR, [], true);
    expect(r.dirs).toEqual([]);
    expect(r.problem).toContain("A08");
  });

  it("says why when Atlas cannot be looked for", () => {
    const io = fakeIo({ home: H, files: { [`${H}/.claude/settings.json`]: "{nope" } });
    expect(passPluginDirs(io, DIR, [], true).problem).toContain("cannot read");
  });

  it("finds mattpocock-skills synced by the organization (newest generation), not only installed (review of #576)", () => {
    const root = `${H}/.claude/plugins/synced/org_1`;
    const files = { [`${root}/mattpocock-skills/.claude-plugin/plugin.json`]: "{}", [`${root}/mattpocock-skills~g2/.claude-plugin/plugin.json`]: "{}", [`${root}/mattpocock-skills-extra/.claude-plugin/plugin.json`]: "{}" };
    expect(passPluginDirs(fakeIo({ home: H, files }), DIR, [], false)).toEqual({ dirs: [join(`${root}/mattpocock-skills~g2`)], problem: null });
  });

  it("skips a synced mattpocock-skills that settings.json switches off or that has no manifest", () => {
    const root = `${H}/.claude/plugins/synced/org_1`;
    const files = { [`${root}/mattpocock-skills/.claude-plugin/plugin.json`]: "{}", [`${root}/mattpocock-skills.meta.json`]: JSON.stringify({ marketplace_name: "official" }) };
    expect(passPluginDirs(fakeIo({ home: H, files: { ...files, ...settingsOf({ "mattpocock-skills@official": false }) } }), DIR, [], false).dirs).toEqual([]);
    expect(passPluginDirs(fakeIo({ home: H, files: { [`${root}/mattpocock-skills/README.md`]: "" } }), DIR, [], false).dirs).toEqual([]);
  });

  it("says why when mattpocock-skills cannot be looked for (unreadable installed_plugins.json)", () => {
    const io = fakeIo({ home: H, files: { [`${H}/.claude/plugins/installed_plugins.json`]: "{nope" } });
    expect(passPluginDirs(io, DIR, [], false).problem).toContain("mattpocock-skills");
  });

  it("skips a mattpocock-skills that settings.json switches off, one with no manifest, and a project install outside the hive", () => {
    expect(passPluginDirs(fakeIo({ home: H, files: { ...installedMp, ...settingsOf({ "mattpocock-skills@official": false }) } }), DIR, [], false).dirs).toEqual([]);
    const bare = { [`${H}/.claude/plugins/installed_plugins.json`]: installed({ "mattpocock-skills@official": [{ scope: "user", installPath: mp }] }) };
    expect(passPluginDirs(fakeIo({ home: H, files: bare }), DIR, [], false).dirs).toEqual([]);
    const proj = { [`${H}/.claude/plugins/installed_plugins.json`]: installed({ "mattpocock-skills@official": [{ scope: "project", projectPath: "/elsewhere", installPath: mp }] }), [MP_MANIFEST]: "{}" };
    expect(passPluginDirs(fakeIo({ home: H, files: proj }), DIR, ["/hives/acme"], false).dirs).toEqual([]);
  });
});
