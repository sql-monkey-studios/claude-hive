// Releases and upgrades (#335, spec section 10): a tag is installed beside the running one and checked before the
// `current` link moves; any failure leaves the machine on the old release and says why.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeIo, out, type FakeIo } from "../src/io/fake.js";
import { paths } from "../src/paths.js";
import { currentRelease, installRelease, maybeUpgrade, npmCli, pinOf, RETRY_MS, switchTo, upgradeWhy, WAIT_FOR_PASSES_MS } from "../src/release.js";
import type { HiveConfig } from "../src/shared/config.js";
import { ok, type Result } from "../src/result.js";

const P = paths("/home/me");
const NODE = "/usr/local/bin/node";
const NPM = "/usr/local/lib/node_modules/npm/bin/npm-cli.js";

/** a machine where cloning and building a tag works, unless `breakAt` names the step that fails */
function machine(breakAt?: "clone" | "ci" | "build" | "smoke" | "plugin"): FakeIo {
  const io = fakeIo({ home: "/home/me", files: { [NPM]: "", [P.machineFile]: JSON.stringify({ version: 1, machineId: "m-1", accounts: [{ login: "alice", claudeConfigDir: "~/.claude", hives: [] }] }) } });
  io.on("git clone", (args) => {
    if (breakAt === "clone") return out("", 128, "fatal: Remote branch v9.9.9 not found");
    const dir = args[args.length - 1]!;
    io.writeFile(join(dir, "core", "package.json"), "{}");
    return out("");
  });
  io.on(`${NODE} ${NPM} ci`, () => (breakAt === "ci" ? out("", 1, "npm ERR! network") : out("")));
  io.on(`${NODE} ${NPM} run build`, (_a, opts) => {
    if (breakAt === "build") return out("", 2, "error TS2304");
    for (const f of ["dist/cli.js", "dist/plugin/guard.js", "plugin-member/.claude-plugin/plugin.json", "plugin-member/hooks/hooks.json", ...(breakAt === "plugin" ? [] : ["plugin/rules/hive.md"])]) io.writeFile(join(opts.cwd!, f), f.endsWith("plugin.json") ? '{"name":"hive-member","version":"0"}' : "");
    return out("");
  });
  io.on("claude ", out(""));
  io.on(`${NODE} `, (args) => (args[1] === "version" ? (breakAt === "smoke" ? out("", 1, "SyntaxError") : out("v2.0.0\n")) : out("", 1, "unexpected")));
  return io;
}

const cfg = (release: string): Result<HiveConfig> =>
  ok({ id: "a/h", settings: { name: "h", hubUrl: "https://h", release, autoUpgrade: false, ntfyTopic: null }, projects: [], accounts: {} });

describe("npm beside node", () => {
  // claude-hive #365: Homebrew's node runs from its Cellar folder, and npm is only linked from beside it
  it("follows Homebrew's npm link out of the Cellar", () => {
    const real = "/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js";
    const io = fakeIo({ home: "/home/me", files: { [real]: "" } });
    io.link("../../../../lib/node_modules/npm/bin/npm-cli.js", "/opt/homebrew/Cellar/node/26.13.0_2/bin/npm");
    expect(npmCli(io, "/opt/homebrew/Cellar/node/26.13.0_2/bin/node")).toEqual({ ok: true, value: real });
  });
  it("says where it looked when there is none", () => {
    const r = npmCli(fakeIo({ home: "/home/me" }), "/x/bin/node");
    expect(!r.ok && r.error).toMatch(/npm is not installed beside \/x\/bin\/node \(looked for/);
  });
});

describe("installing a release", () => {
  it("clones the tag, builds it, checks it starts, then moves it into releases/<tag> marked ready", async () => {
    const io = machine();
    expect(await installRelease(io, P, "v2.0.0", NODE)).toEqual({ ok: true, value: P.release("v2.0.0") });
    expect(io.exists(join(P.release("v2.0.0"), ".ready"))).toBe(true);
    expect(io.exists(`${P.release("v2.0.0")}.partial`)).toBe(false);
    expect(io.calls.filter((c) => c.startsWith("git clone"))[0]).toContain("--branch v2.0.0 https://github.com/sql-monkey-studios/claude-hive.git");
    // a ready release is reused, not built again
    const before = io.calls.length;
    expect((await installRelease(io, P, "v2.0.0", NODE)).ok).toBe(true);
    expect(io.calls.length).toBe(before);
  });

  it.each(["clone", "ci", "build", "smoke", "plugin"] as const)("a failure at %s leaves nothing behind and says why", async (step) => {
    const io = machine(step);
    const r = await installRelease(io, P, "v2.0.0", NODE);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/release v2.0.0 not installed/);
    expect(io.exists(P.release("v2.0.0"))).toBe(false);
    expect(io.exists(`${P.release("v2.0.0")}.partial`)).toBe(false);
  });

  it("refuses something that is not a tag, and a machine with no npm beside node", async () => {
    expect((await installRelease(machine(), P, "main", NODE)).ok).toBe(false);
    const io = fakeIo({ home: "/home/me" });
    const r = await installRelease(io, P, "v2.0.0", NODE);
    expect(!r.ok && r.error).toMatch(/npm is not installed beside/);
  });
});

describe("the current link", () => {
  it("points at an installed release and moves in one step", async () => {
    const io = machine();
    expect(currentRelease(io, P)).toEqual({ ok: true, value: null });
    expect(switchTo(io, P, "v2.0.0").ok).toBe(false);
    await installRelease(io, P, "v2.0.0", NODE);
    expect(switchTo(io, P, "v2.0.0").ok).toBe(true);
    expect(currentRelease(io, P)).toEqual({ ok: true, value: "v2.0.0" });
    await installRelease(io, P, "v2.0.1", NODE);
    expect(switchTo(io, P, "v2.0.1").ok).toBe(true);
    expect(currentRelease(io, P)).toEqual({ ok: true, value: "v2.0.1" });
    expect(io.exists(`${P.current}.new`)).toBe(false);
  });
});

describe("upgrading to the pin", () => {
  const configs = (...pins: string[]) => new Map(pins.map((r, i) => [`a/h${i}`, cfg(r)] as const));
  const idle = () => false;

  it("the hives on a machine must pin one release", () => {
    expect(pinOf(configs("v2.0.0", "v2.0.0"), "m-1")).toEqual({ ok: true, value: "v2.0.0" });
    const r = pinOf(configs("v2.0.0", "v2.1.0"), "m-1");
    expect(!r.ok && r.error).toMatch(/pin different releases \(a\/h0 → v2.0.0, a\/h1 → v2.1.0\)/);
  });

  it("only the machine named in the trial runs its release, until it stops or auto-upgrade is off (#593)", () => {
    const t = { release: "v2.1.0", machineId: "m-1", since: 1 };
    const pin = (settings: object, id: string) => {
      const c = cfg("v2.0.0");
      if (!c.ok) throw new Error("cfg");
      return pinOf(new Map([["a/h", ok({ ...c.value, settings: { ...c.value.settings, ...settings } })]]), id);
    };
    expect(pin({ autoUpgrade: true, trial: t }, "m-1")).toEqual(ok("v2.1.0"));
    expect(pin({ autoUpgrade: true, trial: t }, "m-2")).toEqual(ok("v2.0.0"));
    expect(pin({ autoUpgrade: true, trial: { ...t, stopped: "broke" } }, "m-1")).toEqual(ok("v2.0.0"));
    expect(pin({ autoUpgrade: false, trial: t }, "m-1")).toEqual(ok("v2.0.0"));
  });

  it("does nothing on the pinned release; a dev build is never upgraded by itself", async () => {
    const io = machine();
    expect(await maybeUpgrade(io, P, { release: "v2.0.0", configs: configs("v2.0.0"), machineId: "m-1", node: NODE, passesRunning: idle })).toEqual({ action: null, problem: null, restart: false });
    const dev = await maybeUpgrade(io, P, { release: "dev@abc123", configs: configs("v2.0.0"), machineId: "m-1", node: NODE, passesRunning: idle });
    expect(dev.problem).toMatch(/development build/);
    expect(io.calls.some((c) => c.startsWith("git clone"))).toBe(false);
  });

  it("waits for running passes, up to a pass's cap, then upgrades and asks for a restart", async () => {
    const io = machine();
    const o = { release: "v2.0.0", configs: configs("v2.0.1"), machineId: "m-1", node: NODE, passesRunning: () => true };
    const w = await maybeUpgrade(io, P, o);
    expect(w).toEqual({ action: "upgrade to v2.0.1 waits for running session passes to end", problem: null, restart: false });
    io.setNow(io.now() + WAIT_FOR_PASSES_MS);
    const u = await maybeUpgrade(io, P, o);
    expect(u).toEqual({ action: "switched to release v2.0.1; restarting", problem: null, restart: true });
    expect(currentRelease(io, P)).toEqual({ ok: true, value: "v2.0.1" });
    // the member plugin moves in step with the release (#496)
    expect(io.calls).toContain("claude plugin update hive-member@hive-members");
    expect(JSON.parse(io.files.get("/home/me/.claude-hive/member-marketplace/hive-member/.claude-plugin/plugin.json")!).version).toBe("2.0.1");
  });

  it("a pin that moves again while the machine waits does not restart the wait for passes (#531)", async () => {
    const io = machine();
    const busy = { release: "v2.0.0", machineId: "m-1", node: NODE, passesRunning: () => true };
    await maybeUpgrade(io, P, { ...busy, configs: configs("v2.0.1") });
    // 1 h 50 min later the pin moves on to v2.0.2: the machine has been behind for 1 h 50 min, not for 0
    io.setNow(io.now() + WAIT_FOR_PASSES_MS - 10 * 60_000);
    const moved = await maybeUpgrade(io, P, { ...busy, configs: configs("v2.0.2") });
    expect(moved.action).toMatch(/upgrade to v2.0.2 waits/);
    io.setNow(io.now() + 10 * 60_000);
    const u = await maybeUpgrade(io, P, { ...busy, configs: configs("v2.0.2") });
    expect(u).toMatchObject({ restart: true, action: expect.stringMatching(/switched to release v2.0.2/) });
  });

  it("upgradeWhy says why a machine is still behind the pin", () => {
    const st = { target: "v2.0.1", since: 0, attemptedAt: null, lastError: null };
    expect(upgradeWhy(null, "v2.0.1", 0)).toMatch(/no upgrade has been tried yet/);
    expect(upgradeWhy({ ...st, target: "v2.0.0" }, "v2.0.1", 0)).toMatch(/no upgrade has been tried yet/);
    expect(upgradeWhy(st, "v2.0.1", 30 * 60_000)).toMatch(/waiting for running session passes since 30 min ago/);
    expect(upgradeWhy({ ...st, attemptedAt: 1, lastError: "npm ci exited 1" }, "v2.0.1", 0)).toBe("the last upgrade try failed: npm ci exited 1");
  });

  it("a member plugin that cannot be registered never holds the upgrade back, and the action says so", async () => {
    const io = machine();
    io.on("claude ", out("", 1, "claude: command not found"));
    const u = await maybeUpgrade(io, P, { release: "v2.0.0", configs: configs("v2.0.1"), machineId: "m-1", node: NODE, passesRunning: () => false });
    expect(u.restart).toBe(true);
    expect(u.action).toMatch(/switched to release v2.0.1; restarting \(member plugin not registered for ~\/\.claude/);
    expect(currentRelease(io, P)).toEqual({ ok: true, value: "v2.0.1" });
  });

  it("a failed upgrade stays on the old release, says why, and retries after RETRY_MS, not every tick", async () => {
    const io = machine("build");
    const o = { release: "v2.0.0", configs: configs("v2.0.1"), machineId: "m-1", node: NODE, passesRunning: idle };
    const f = await maybeUpgrade(io, P, o);
    expect(f.restart).toBe(false);
    expect(f.problem).toMatch(/upgrade to v2.0.1 failed, still on the old release: .*npm run build exited 2/);
    expect(currentRelease(io, P)).toEqual({ ok: true, value: null });
    const clones = () => io.calls.filter((c) => c.startsWith("git clone")).length;
    const n = clones();
    expect((await maybeUpgrade(io, P, o)).problem).toMatch(/retrying after 30 min/);
    expect(clones()).toBe(n);
    io.setNow(io.now() + RETRY_MS);
    await maybeUpgrade(io, P, o);
    expect(clones()).toBe(n + 1);
  });
});
