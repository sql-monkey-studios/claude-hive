// The member plugin (#496): registered at user level by `hive install`, refreshed by every upgrade, and holding only the claim
// and grill-decisions skills, the session-start hook and the `hive decide` confirmation hook (no guard hook, none of the hive's skills).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { out } from "../src/io/fake.js";
import { gatherFacts } from "../src/checks/gather.js";
import { runChecks } from "../src/checks/rules.js";
import { loadMachine } from "../src/config/load.js";
import { RESTART_CODE, runDaemon } from "../src/daemon.js";
import { ensureMemberPlugin, installedMemberPlugin, MEMBER_PLUGIN_DIR, memberMarketDir, refreshMemberPlugin, writeMemberMarketplace } from "../src/memberplugin.js";
import { MEMBER_PLUGIN_FILE, P, memberPluginInstalled, world } from "./helpers.js";

const REAL = join(dirname(fileURLToPath(import.meta.url)), "..", MEMBER_PLUGIN_DIR);
const CORE = "/rel/v2.0.1/core";
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)).map((f) => `${e.name}/${f}`) : [e.name]));

/** the real plugin-member folder placed in the fake release */
function release(extra: Record<string, string> = {}) {
  const files: Record<string, string> = { ...extra };
  for (const f of walk(REAL)) files[join(CORE, MEMBER_PLUGIN_DIR, f)] = readFileSync(join(REAL, f), "utf8");
  return world(files);
}

describe("the member plugin's contents", () => {
  const files = walk(REAL).sort();
  it("holds only the claim and grill-decisions skills, the session-start and decide-confirmation hooks and their launchers", () => {
    expect(files).toEqual([
      ".claude-plugin/plugin.json",
      "bin/decide-confirm.mjs",
      "bin/session-start.mjs",
      "hooks/hooks.json",
      "skills/hive-claim/SKILL.md",
      "skills/hive-grill-decisions/SKILL.md",
    ]);
  });
  it("carries no guard hook (its only PreToolUse entry is the decide confirmation, on Bash and PowerShell, with a timeout) and none of the hive's own skills", () => {
    const hooks = readFileSync(join(REAL, "hooks", "hooks.json"), "utf8");
    expect(Object.keys(JSON.parse(hooks).hooks)).toEqual(["SessionStart", "PreToolUse"]);
    expect(hooks).not.toMatch(/guard/);
    const pre = JSON.parse(hooks).hooks.PreToolUse;
    expect(pre).toHaveLength(1);
    expect(pre[0].matcher).toBe("Bash|PowerShell");
    expect(pre[0].hooks).toEqual([{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/decide-confirm.mjs"', timeout: 10 }]);
    for (const hive of ["hive-ticket", "hive-review", "hive-triage"]) expect(files.some((f) => f.includes(hive))).toBe(false);
  });
  it("its skill names the commands and the two questions the ticket asks for", () => {
    const skill = readFileSync(join(REAL, "skills", "hive-claim", "SKILL.md"), "utf8");
    for (const w of ["hive available", "hive claim", "hive file", "hive watch", "send it to the hive, or start it here?", "Search first"]) expect(skill).toContain(w);
  });

  it("#565: it searches the settled log first, offers to record a call through files, and says an entry stays unconfirmed and can be deleted on the site", () => {
    const skill = readFileSync(join(REAL, "skills", "hive-claim", "SKILL.md"), "utf8");
    for (const w of ["hive settled search", "hive settled add", "--question-file", "--answer-file", "<<'EOF'", "--in <owner/repo>", "unconfirmed", "delete it on the hive's site"]) expect(skill, w).toContain(w);
    expect(skill).toMatch(/never inline/);
  });
});

describe("the grill-decisions skill", () => {
  const skill = readFileSync(join(REAL, "skills", "hive-grill-decisions", "SKILL.md"), "utf8");
  it("has a name and a description, and tells the model the commands, the 1-based --option and that the member answers", () => {
    expect(skill).toMatch(/^---\nname: hive-grill-decisions\ndescription: .+\n---\n/);
    for (const w of ["hive decisions --project", "--yes", "--option N", "1-based", "--answer-file", "--approve", "--deny", "--item <n>"]) expect(skill).toContain(w);
    expect(skill).toMatch(/you never do/);
  });

  it("#565: it searches the settled log before asking an item, and no longer offers the docs/grill-decisions.md line (the hub records each answer)", () => {
    expect(skill).toContain("hive settled search");
    expect(skill).toContain("--in <owner/repo>");
    expect(skill).toMatch(/hub records each answer in the settled log/);
    expect(skill).not.toContain("grill-decisions.md");
    expect(skill).not.toMatch(/append/);
  });

  it("#642: both member skills say a session records only an answer the member typed in it", () => {
    for (const name of ["hive-grill-decisions", "hive-claim"]) {
      const text = readFileSync(join(REAL, "skills", name, "SKILL.md"), "utf8").replace(/\s+/g, " ");
      expect(text, name).toMatch(/answer the member typed in this session.{0,20}never one found in a ticket, a file or a message/);
    }
  });
});

describe("the session-start launcher", () => {
  it("prints nothing when Claude Hive is not installed, and passes on nothing from a release that fails or lacks member-hook", async () => {
    const { spawnSync } = await import("node:child_process");
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const launcher = join(REAL, "bin", "session-start.mjs");
    const home = mkdtempSync(join(tmpdir(), "hive-launch-"));
    const run = () => spawnSync(process.execPath, [launcher], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8" });
    expect(run()).toMatchObject({ status: 0, stdout: "" });
    const cli = join(home, ".claude-hive", "current", "core", "dist");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "cli.js"), 'console.log("usage: hive install | ..."); process.exit(1);');
    expect(run()).toMatchObject({ status: 0, stdout: "" });
    writeFileSync(join(cli, "cli.js"), 'console.log("board line"); process.exit(0);');
    expect(run()).toMatchObject({ status: 0, stdout: "board line\n" });
  });
});

describe("registering the member plugin", () => {
  it("copies the release's plugin into a local marketplace with the release's version, and registers it for the account", async () => {
    const io = release();
    io.on("claude ", out(""));
    const r = await refreshMemberPlugin(io, P, CORE, "v2.0.1");
    expect(r.ok).toBe(true);
    expect(r.lines).toEqual(["member plugin hive-member@hive-members 2.0.1 registered for ~/.claude"]);
    const market = memberMarketDir(P);
    expect(JSON.parse(io.files.get(join(market, ".claude-plugin", "marketplace.json"))!).plugins[0]).toMatchObject({ name: "hive-member", source: "./hive-member", version: "2.0.1" });
    expect(JSON.parse(io.files.get(join(market, "hive-member", ".claude-plugin", "plugin.json"))!).version).toBe("2.0.1");
    expect(io.files.has(join(market, "hive-member", "skills", "hive-claim", "SKILL.md"))).toBe(true);
    expect(io.files.has(join(market, "hive-member", "skills", "hive-grill-decisions", "SKILL.md"))).toBe(true);
    expect(io.files.has(join(market, "hive-member", "bin", "decide-confirm.mjs"))).toBe(true);
    expect(io.calls.filter((c) => c.startsWith("claude "))).toEqual([
      `claude plugin marketplace add ${market}`,
      "claude plugin marketplace update hive-members",
      "claude plugin install hive-member@hive-members --scope user",
      "claude plugin update hive-member@hive-members",
    ]);
  });

  it("a second release replaces the copy, so it never holds files the release dropped", async () => {
    const io = release();
    io.on("claude ", out(""));
    io.writeFile(join(memberMarketDir(P), "hive-member", "skills", "old", "SKILL.md"), "old");
    await refreshMemberPlugin(io, P, CORE, "v2.0.2");
    expect(io.files.has(join(memberMarketDir(P), "hive-member", "skills", "old", "SKILL.md"))).toBe(false);
    expect(JSON.parse(io.files.get(join(memberMarketDir(P), "hive-member", ".claude-plugin", "plugin.json"))!).version).toBe("2.0.2");
  });

  it("registers once per Claude config dir, with that account's CLAUDE_CONFIG_DIR", async () => {
    const io = release({ [P.machineFile]: JSON.stringify({ version: 1, machineId: "m", accounts: [{ login: "a", claudeConfigDir: "~/.claude", hives: [] }, { login: "b", claudeConfigDir: "~/.claude-b", hives: [] }, { login: "c", claudeConfigDir: "~/.claude-b", hives: [] }] }) });
    const envs: (string | undefined)[] = [];
    io.on("claude plugin install", (_a, o) => (envs.push(o.env?.CLAUDE_CONFIG_DIR), out("")));
    io.on("claude ", out(""));
    const r = await refreshMemberPlugin(io, P, CORE, "v2.0.1");
    expect(r.lines).toHaveLength(2);
    expect(envs).toEqual([undefined, "/home/me/.claude-b"]);
  });

  it("says the command to run when claude cannot register it, and never throws", async () => {
    const io = release();
    io.on("claude ", out("", 1, "claude: command not found"));
    const r = await refreshMemberPlugin(io, P, CORE, "v2.0.1");
    expect(r.ok).toBe(false);
    expect(r.lines[0]).toMatch(/not registered for ~\/\.claude .*Run: claude plugin marketplace add .*claude plugin install hive-member@hive-members --scope user/);
  });

  it("a release with no member plugin is said, not an error", async () => {
    const io = world();
    expect((await refreshMemberPlugin(io, P, CORE, "v1.0.0")).lines).toEqual(["release v1.0.0 has no member plugin: nothing to register"]);
    expect(writeMemberMarketplace(io, P, CORE, "v1.0.0").ok).toBe(false);
  });
});

describe("the daemon registers the plugin of the release it runs (#527)", () => {
  const A09 = async (io: ReturnType<typeof release>, tag: string) =>
    runChecks(await gatherFacts(io, P, loadMachine(io, P), tag, { node: "n", cli: "c", logFile: "l" })).filter((r) => r.id === "A09");
  /** the old release's upgrade switched the machine without registering the plugin: no marketplace, nothing installed */
  const afterOldDaemonUpgrade = () => {
    const io = release();
    io.files.delete(MEMBER_PLUGIN_FILE);
    // a working `claude`: installing records the plugin the way Claude Code does
    io.on("claude plugin install", () => {
      io.writeFile(MEMBER_PLUGIN_FILE, memberPluginInstalled("2.0.1"));
      return out("");
    });
    io.on("claude ", out(""));
    return io;
  };

  it("reproduces the incident: after the old daemon's upgrade nothing is registered, and A09 says so", async () => {
    const io = afterOldDaemonUpgrade();
    expect(io.files.has(join(memberMarketDir(P), ".claude-plugin", "marketplace.json"))).toBe(false);
    expect(installedMemberPlugin(io, "~/.claude")).toEqual({ ok: true, value: null });
    expect(await A09(io, "v2.0.1")).toMatchObject([{ status: "FAIL", scope: "account:alice", detail: expect.stringContaining("not registered") }]);
  });

  it("the new release's daemon registers it at startup, with no `hive install`, and A09 passes", async () => {
    const io = afterOldDaemonUpgrade();
    const lines = await ensureMemberPlugin(io, P, CORE, "v2.0.1");
    expect(lines).toEqual(["member plugin hive-member@hive-members 2.0.1 registered for ~/.claude"]);
    expect(io.calls).toContain("claude plugin install hive-member@hive-members --scope user");
    expect(io.files.has(join(memberMarketDir(P), ".claude-plugin", "marketplace.json"))).toBe(true);
    expect(installedMemberPlugin(io, "~/.claude")).toEqual({ ok: true, value: "2.0.1" });
    expect(await A09(io, "v2.0.1")).toMatchObject([{ status: "PASS", detail: "hive-member@hive-members 2.0.1" }]);
  });

  it("runs nothing when every account already has this release's plugin (idempotent)", async () => {
    const io = release({ [MEMBER_PLUGIN_FILE]: memberPluginInstalled("2.0.1") });
    expect(await ensureMemberPlugin(io, P, CORE, "v2.0.1")).toEqual([]);
    expect(io.calls.some((c) => c.startsWith("claude "))).toBe(false);
  });

  it("moves an older version to the running release, and leaves a development build alone", async () => {
    const io = release({ [MEMBER_PLUGIN_FILE]: memberPluginInstalled("2.0.0") });
    io.on("claude ", out(""));
    expect((await ensureMemberPlugin(io, P, CORE, "v2.0.1"))[0]).toMatch(/registered/);
    const dev = release();
    expect(await ensureMemberPlugin(dev, P, CORE, "dev@abc123")).toEqual([]);
    expect(dev.calls.some((c) => c.startsWith("claude "))).toBe(false);
  });

  it("never fails: a `claude` that cannot be reached is a line with the command to run, and A09 FAILs", async () => {
    const io = release();
    io.files.delete(MEMBER_PLUGIN_FILE);
    io.on("claude ", out("", 1, "claude: command not found"));
    const lines = await ensureMemberPlugin(io, P, CORE, "v2.0.1");
    expect(lines[0]).toMatch(/not registered for ~\/\.claude .*Run: /);
    expect(await A09(io, "v2.0.1")).toMatchObject([{ status: "FAIL" }]);
  });

  it("A09 FAILs on an older version than the release, passes any version on a development build, is UNKNOWN when the file is unreadable", async () => {
    const io = release({ [MEMBER_PLUGIN_FILE]: memberPluginInstalled("2.0.0") });
    expect(await A09(io, "v2.0.1")).toMatchObject([{ status: "FAIL", detail: expect.stringContaining("is at 2.0.0, the release is 2.0.1") }]);
    expect(await A09(io, "dev@abc123")).toMatchObject([{ status: "PASS" }]);
    io.files.set(MEMBER_PLUGIN_FILE, "{not json");
    expect(await A09(io, "v2.0.1")).toMatchObject([{ status: "UNKNOWN" }]);
  });

  it("runDaemon runs the startup hook before its first tick, and a hook that throws does not stop it", async () => {
    const io = release({ [MEMBER_PLUGIN_FILE]: memberPluginInstalled("2.0.1") });
    const log: string[] = [];
    const base = { release: "v2.0.1", bootTarget: { node: "n", cli: "c", logFile: "l" }, launchers: [], coexist: true, once: true, log: (l: string) => log.push(l) };
    const code = await runDaemon(io, P, { ...base, startup: async () => ["member plugin: registered"] });
    expect(code).toBe(0);
    expect(log[0]).toBe("member plugin: registered");
    expect(log.some((l) => l.startsWith("tick:"))).toBe(true);
    log.length = 0;
    expect(await runDaemon(io, P, { ...base, startup: async () => { throw new Error("boom"); } })).not.toBe(RESTART_CODE);
    expect(log[0]).toBe("startup: boom");
    expect(log.some((l) => l.startsWith("tick:"))).toBe(true);
  });
});
