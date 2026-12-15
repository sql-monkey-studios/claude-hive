// `hive install` and `hive join` (#335): a new machine needs only its gh login and one command.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { install, joinHive, latestTag, listHives, withAccount, type InstallOptions } from "../src/install.js";
import { GhAs } from "../src/io/ghas.js";
import { out, type FakeIo } from "../src/io/fake.js";
import { readJson } from "../src/io/types.js";
import { currentRelease } from "../src/release.js";
import type { MachineConfig } from "../src/shared/config.js";
import { ok } from "../src/result.js";
import { HIVE, P, SYNCED_ATLAS_SKILL, world } from "./helpers.js";

const NODE = "/usr/local/bin/node";
const NPM = "/usr/local/lib/node_modules/npm/bin/npm-cli.js";
/** the member plugin files a built release must hold (#496) */
const MEMBER_FILES = ["plugin-member/.claude-plugin/plugin.json", "plugin-member/hooks/hooks.json"];
const SETTINGS = { name: "Acme", hubUrl: "https://hub.example", release: "v2.0.1", autoUpgrade: false, atlas: true };

/** a machine with no machine.json yet, where releases build and alice can see the Acme hive */
function fresh(): FakeIo {
  const io = world({ [NPM]: "" });
  io.remove(P.machineFile);
  io.on("git clone", (args) => (io.writeFile(join(args[args.length - 1]!, "core", "package.json"), "{}"), out("")))
    .on(`${NODE} ${NPM} ci`, out(""))
    .on(`${NODE} ${NPM} run build`, (_a, o) => {
      for (const f of ["dist/cli.js", "dist/plugin/guard.js", "plugin/rules/hive.md", ...MEMBER_FILES]) io.writeFile(join(o.cwd!, f), f.endsWith("plugin.json") ? '{"name":"hive-member","version":"0"}' : "{}");
      return out("");
    })
    .on(`${NODE} `, out("v2.0.1\n"))
    .on(`gh api repos/${HIVE}/contents/hive.json`, out(JSON.stringify(SETTINGS)))
    .on("gh api repos/other/secret/contents/hive.json", out("", 1, "gh: Not Found (HTTP 404)"))
    .on("git ls-remote --tags --refs", out(["v2.0.0-alpha.1", "v2.0.0", "v2.0.1-alpha.2", "v1.9.0", "old-system-off"].map((t) => `abc\trefs/tags/${t}`).join("\n")));
  return io;
}

const opts = (over: Partial<InstallOptions> = {}): InstallOptions & { said: string[]; booted: number } => {
  const said: string[] = [];
  const o = {
    login: "alice",
    claudeConfigDir: "~/.claude",
    hive: HIVE,
    tag: null,
    node: NODE,
    keepOldSystem: false,
    newId: () => "uuid-1",
    booted: 0,
    said,
    say: (l: string) => void said.push(l),
    boot: async () => (o.booted++, ok("launchd agent dev.claude-hive.daemon")),
    ...over,
  };
  return o;
};

const machineOf = (io: FakeIo) => readJson<MachineConfig>(io, P.machineFile);

describe("hive install", () => {
  it("installs the hive's pinned release, links current to it, writes machine.json and starts the daemon at login", async () => {
    const io = fresh();
    const o = opts();
    expect(await install(io, P, new GhAs(io), o)).toEqual(ok(undefined));
    expect(currentRelease(io, P)).toEqual(ok("v2.0.1"));
    expect(machineOf(io)).toEqual(ok({ version: 1, machineId: "uuid-1", accounts: [{ login: "alice", claudeConfigDir: "~/.claude", hives: [HIVE] }] }));
    expect(o.booted).toBe(1);
    expect(io.exists(join(P.root, "old-system-off"))).toBe(true);
  });

  it("registers the release's member plugin for the account at user level and says so; a claude that cannot is a line, never a failure (#496)", async () => {
    const io = fresh();
    io.on("claude ", out(""));
    const o = opts();
    expect(await install(io, P, new GhAs(io), o)).toEqual(ok(undefined));
    expect(o.said).toContain("member plugin hive-member@hive-members 2.0.1 registered for ~/.claude");
    expect(io.calls).toContain("claude plugin install hive-member@hive-members --scope user");

    const io2 = fresh();
    io2.on("claude ", out("", 127, "claude: command not found"));
    const o2 = opts();
    expect(await install(io2, P, new GhAs(io2), o2)).toEqual(ok(undefined));
    expect(o2.said.join("\n")).toMatch(/member plugin not registered for ~\/\.claude .*Run: claude plugin marketplace add/);
    expect(o2.booted).toBe(1);
  });

  it("verifies Atlas for the account and prints the fix when it is missing, without failing the install", async () => {
    const io = fresh();
    const o = opts();
    expect(await install(io, P, new GhAs(io), o)).toEqual(ok(undefined));
    expect(o.said.some((l) => l.startsWith("alice: Atlas at "))).toBe(true);
    const io2 = fresh();
    io2.files.delete(SYNCED_ATLAS_SKILL);
    const o2 = opts();
    expect(await install(io2, P, new GhAs(io2), o2)).toEqual(ok(undefined));
    expect(o2.said.find((l) => l.includes("Atlas is missing (A08)"))).toContain("CLAUDE_CONFIG_DIR=~/.claude");
  });

  // #550: a hive with Atlas off (the default) needs no Atlas, so install says so and never prints the fix
  it("says Atlas is off and prints no fix when the hive builds with plain Claude Code", async () => {
    for (const settings of [{ ...SETTINGS, atlas: false }, { name: "Acme", hubUrl: "https://hub.example", release: "v2.0.1", autoUpgrade: false }]) {
      const io = fresh();
      io.files.delete(SYNCED_ATLAS_SKILL);
      io.on(`gh api repos/${HIVE}/contents/hive.json`, out(JSON.stringify(settings)));
      const o = opts();
      expect(await install(io, P, new GhAs(io), o)).toEqual(ok(undefined));
      expect(o.said).toContain("alice: Atlas is off for this account's hives: tickets are built with plain Claude Code");
      expect(o.said.join("\n")).not.toContain("Atlas is missing");
    }
  });

  // #426: a browser sign-in once makes the account's Claude sign-in last a year; it never fails the install
  it("makes the long-lived sign-in when given a terminal step, and says the one command when not or when it fails", async () => {
    const asked: string[] = [];
    const io = fresh();
    const o = opts({ token: async (login) => (asked.push(login), io.writeFile(P.tokenMeta(login), JSON.stringify({ version: 1, issuedAt: 1, endsAt: 2 })), ok(undefined)) });
    expect(await install(io, P, new GhAs(io), o)).toEqual(ok(undefined));
    expect(asked).toEqual(["alice"]);
    expect(o.said).toContain("alice: long-lived Claude sign-in stored");
    // run again: the account already has one, so no second token is minted
    asked.length = 0;
    const again = opts({ token: async (login) => (asked.push(login), ok(undefined)) });
    expect(await install(io, P, new GhAs(io), again)).toEqual(ok(undefined));
    expect(asked).toEqual([]);
    expect(again.said.some((l) => l.includes("already stored"))).toBe(true);
    const io2 = fresh();
    const o2 = opts();
    expect(await install(io2, P, new GhAs(io2), o2)).toEqual(ok(undefined));
    expect(o2.said.find((l) => l.includes("hive token alice"))).toContain("once");
    const io3 = fresh();
    const o3 = opts({ token: async () => ({ ok: false as const, error: "the browser was closed" }) });
    expect(await install(io3, P, new GhAs(io3), o3)).toEqual(ok(undefined));
    expect(o3.booted).toBe(1);
    expect(o3.said.find((l) => l.includes("no long-lived sign-in yet"))).toContain("hive token alice");
  });

  it("run again, it keeps the machineId and adds nothing twice", async () => {
    const io = fresh();
    await install(io, P, new GhAs(io), opts());
    await install(io, P, new GhAs(io), opts({ newId: () => "uuid-2" }));
    const m = machineOf(io);
    expect(m.ok && m.value.machineId).toBe("uuid-1");
    expect(m.ok && m.value.accounts).toHaveLength(1);
    expect(m.ok && m.value.accounts[0]!.hives).toEqual([HIVE]);
  });

  it("removes the old system first, and stops before anything else when it cannot", async () => {
    const io = fresh();
    io.mkdirp("/home/me/.claude/hive");
    io.on("tar -czf", out("", 1, "tar: disk full"));
    const o = opts();
    const r = await install(io, P, new GhAs(io), o);
    expect(!r.ok && r.error).toMatch(/old system is still on this machine/);
    expect(io.exists(P.machineFile)).toBe(false);
    expect(io.calls.some((c) => c.startsWith("git clone"))).toBe(false);
    expect(o.booted).toBe(0);
  });

  // claude-hive #365: the old hive was removed, then npm was not found, and the machine was left with no hive
  it("checks npm before it removes anything: with none, the old system is left running", async () => {
    const io = fresh();
    io.remove(NPM);
    io.mkdirp("/home/me/.claude/hive");
    const o = opts({ node: "/opt/homebrew/Cellar/node/26.13.0_2/bin/node" });
    const r = await install(io, P, new GhAs(io), o);
    expect(!r.ok && r.error).toMatch(/npm is not installed beside .*Nothing was changed/);
    expect(io.exists("/home/me/.claude/hive")).toBe(true);
    expect(io.calls.some((c) => c.startsWith("tar") || c.startsWith("launchctl bootout"))).toBe(false);
  });

  it("--keep-old-system skips cutover and the boot entry, for a test machine", async () => {
    const io = fresh();
    io.mkdirp("/home/me/.claude/hive");
    const o = opts({ keepOldSystem: true });
    expect((await install(io, P, new GhAs(io), o)).ok).toBe(true);
    expect(io.exists("/home/me/.claude/hive")).toBe(true);
    expect(o.booted).toBe(0);
    expect(io.exists(join(P.root, "old-system-off"))).toBe(false);
    expect(o.said.join("\n")).toMatch(/--coexist-with-old-system/);
  });

  it("with no hive it installs the newest stable tag; a hive the login cannot see stops it", async () => {
    const io = fresh();
    expect((await install(io, P, new GhAs(io), opts({ hive: null }))).ok).toBe(true);
    expect(currentRelease(io, P)).toEqual(ok("v2.0.0"));
    const r = await install(fresh(), P, new GhAs(io), opts({ hive: "other/secret" }));
    expect(!r.ok && r.error).toMatch(/alice cannot see other\/secret\/hive.json/);
  });

  it("a release that fails to build leaves no link, no machine.json and no boot entry", async () => {
    const io = fresh();
    io.on(`${NODE} ${NPM} run build`, out("", 2, "error TS1"));
    const o = opts();
    expect((await install(io, P, new GhAs(io), o)).ok).toBe(false);
    expect(currentRelease(io, P)).toEqual(ok(null));
    expect(io.exists(P.machineFile)).toBe(false);
    expect(o.booted).toBe(0);
  });
});

describe("hive join", () => {
  it("lists the config repos the login can see by their topic", async () => {
    const io = fresh();
    io.on("gh api --paginate user/repos", (args) => {
      expect(args.join(" ")).toContain('index("claude-hive-config")');
      return out(`${HIVE}\nb/b-hive\n${HIVE}\n`);
    });
    expect(await listHives(new GhAs(io), "alice")).toEqual(ok([HIVE, "b/b-hive"]));
  });

  it("joins a hive the login can see, after the others it is in; refuses one it cannot", async () => {
    const io = fresh();
    io.writeFile(P.machineFile, JSON.stringify({ version: 1, machineId: "m-1", accounts: [{ login: "alice", claudeConfigDir: "~/.claude", hives: ["a/first"] }] }));
    const r = await joinHive(io, P, new GhAs(io), { login: "alice", claudeConfigDir: "~/.claude", hive: HIVE, newId: () => "x" });
    expect(r.ok && r.value.name).toBe("Acme");
    const m = machineOf(io);
    expect(m.ok && m.value.accounts[0]!.hives).toEqual(["a/first", HIVE]);
    expect((await joinHive(io, P, new GhAs(io), { login: "alice", claudeConfigDir: "~/.claude", hive: "other/secret", newId: () => "x" })).ok).toBe(false);
  });

  it("never overwrites a machine.json it cannot read", async () => {
    const io = fresh();
    io.writeFile(P.machineFile, "{ not json");
    expect((await joinHive(io, P, new GhAs(io), { login: "alice", claudeConfigDir: "~/.claude", hive: HIVE, newId: () => "x" })).ok).toBe(false);
    expect(io.readFile(P.machineFile)).toEqual(ok("{ not json"));
  });

  it("a second account is added beside the first", () => {
    const m = withAccount({ version: 1, machineId: "m", accounts: [{ login: "alice", claudeConfigDir: "~/.claude", hives: [HIVE] }] }, "bob", "~/.claude-bob", HIVE);
    expect(m.accounts.map((a) => [a.login, a.claudeConfigDir, a.hives])).toEqual([["alice", "~/.claude", [HIVE]], ["bob", "~/.claude-bob", [HIVE]]]);
  });
});

describe("the newest tag", () => {
  it("is the newest stable tag, or the newest pre-release when there is no stable one", async () => {
    const io = fresh();
    expect(await latestTag(io)).toEqual(ok("v2.0.0"));
    io.on("git ls-remote --tags --refs", out("a\trefs/tags/v2.0.0-alpha.2\na\trefs/tags/v2.0.0-alpha.10\na\trefs/tags/old-system-off\n"));
    expect(await latestTag(io)).toEqual(ok("v2.0.0-alpha.10"));
  });
});
