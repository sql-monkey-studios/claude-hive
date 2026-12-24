import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { gatherFacts, ghLoginsFrom, isDaemonCommand } from "../src/checks/gather.js";
import { runChecks } from "../src/checks/rules.js";
import type { CheckResult } from "../src/checks/types.js";
import { loadMachine, syncConfig } from "../src/config/load.js";
import { tick } from "../src/daemon.js";
import { out } from "../src/io/fake.js";
import { reconcileCheckouts } from "../src/reconcile.js";
import { resolve } from "../src/resolve.js";
import { loadHive } from "../src/config/load.js";
import { ok } from "../src/result.js";
import { supervise } from "../src/supervise.js";
import { AWAKE_ID } from "../src/awake.js";
import { refreshUsage } from "../src/usage.js";
import { MODELS_URL, refreshNewest, syncUserSettings } from "../src/newest.js";
import { tickThrottle } from "../src/throttle.js";
import { workflowScopeFix, workflowScopes } from "../src/shared/scopes.js";
import { HIVE, P, PROJ, claudeCreds, hiveFiles, SYNCED_ATLAS_SKILL, world } from "./helpers.js";

const target = { node: "/usr/bin/node", cli: "/home/me/.claude-hive/releases/v2.0.0/core/dist/cli.js", logFile: "/l" };
const plist = `/home/me/Library/LaunchAgents/dev.claude-hive.daemon.plist`;
const plistText = `<plist><dict><key>Label</key><string>dev.claude-hive.daemon</string><array><string>${target.node}</string><string>${target.cli}</string><string>daemon</string></array></dict></plist>`;

/** a fully healthy machine: boot entry, one daemon, project cloned, config fresh */
async function healthy() {
  const io = world({ ...hiveFiles(), [plist]: plistText, [P.daemonPid]: "4242" });
  io.procs.set(4242, { pid: 4242, ppid: 1, command: `${target.node} ${target.cli} daemon` });
  await syncConfig(io, P, HIVE);
  // the hub says another machine is the TM's, so no merger belongs here
  io.writeFile(P.live(HIVE), JSON.stringify({ tm: { login: "bob", machineId: "m-2", since: 0 }, receivedAt: io.now() }));
  const m = loadMachine(io, P);
  if (!m.ok) throw new Error(m.error);
  await reconcileCheckouts(io, resolve(m.value, new Map([[HIVE, loadHive(io, P, HIVE)]]), new Map(), [], P, io.now()));
  // the account's session runner is up
  supervise(io, P, [
    { id: `session:${HIVE}:alice`, kind: "session", hive: HIVE, cmd: "node", args: [] },
    { id: AWAKE_ID, kind: AWAKE_ID, hive: HIVE, cmd: "caffeinate", args: ["-is", "-w", "4242"] },
  ]);
  // macOS reports the keep-awake child's assertion (M08)
  const awake = io.spawned.find((s) => s.cmd === "caffeinate")!.pid;
  io.on("pmset -g assertions", out(`Listed by owning process:\n   pid ${awake}(caffeinate): [0x0001] 00:10:00 PreventUserIdleSystemSleep named: "caffeinate command-line tool"\n`));
  // the daemon has read the account's usage (A03)
  await refreshUsage(io, P, m.value.accounts[0]!);
  // the daemon has sampled the machine (M07)
  await tickThrottle(io, P);
  // the daemon has read the newest models and set them in the account's settings
  io.on(`HTTP GET ${MODELS_URL}`, out(JSON.stringify({ data: [{ id: "claude-sonnet-5-6", created_at: "2026-12-21T00:00:00Z" }] })));
  await refreshNewest(io, P, m.value.accounts);
  syncUserSettings(io, P, m.value.accounts[0]!);
  return io;
}

const byId = (rs: CheckResult[], id: string) => rs.filter((r) => r.id === id);

describe("checks", () => {
  it("all pass on a healthy machine", async () => {
    const io = await healthy();
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target));
    expect(rs.filter((r) => r.status !== "PASS")).toEqual([]);
    expect(new Set(rs.map((r) => r.id))).toEqual(new Set(["M01", "M02", "M03", "M04", "M05", "M06", "M07", "M08", "A03", "A06", "H01", "H03", "H04", "A01", "A04", "P01", "P02", "P03", "P04", "P05", "A05", "P06", "P07", "P08", "P09", "A07", "A08", "A09"]));
  });

  it("A07 shows the sign-in end, FAILs within 3 days of it, and is UNKNOWN only when the login cannot be read", async () => {
    const io = await healthy();
    const end = Date.UTC(2026, 11, 17, 3, 43);
    io.on("security find-generic-password", out(claudeCreds({ signInEnds: end })));
    const a07 = async () => byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "A07")[0]!;
    expect(await a07()).toMatchObject({ status: "PASS", scope: "account:alice", detail: "the sign-in ends 2026-12-17 03:43 UTC" });
    io.setNow(Date.UTC(2026, 11, 13, 3, 43)); // four days ahead
    expect(await a07()).toMatchObject({ status: "PASS" });
    io.setNow(Date.UTC(2026, 11, 14, 3, 43)); // exactly three days ahead
    expect(await a07()).toMatchObject({ status: "FAIL", detail: expect.stringContaining("within 3 days") });
    io.setNow(end + 1);
    expect(await a07()).toMatchObject({ status: "FAIL", detail: expect.stringContaining("the sign-in ended 2026-12-17 03:43 UTC") });
  });

  it("A07 is UNKNOWN when the login cannot be read, and PASSes with a note when it records no sign-in end", async () => {
    const io = await healthy();
    const a07 = async () => byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "A07")[0]!;
    io.on("security find-generic-password", { ok: false, error: "boom" });
    expect(await a07()).toMatchObject({ status: "UNKNOWN" });
    io.on("security find-generic-password", out("", 44, "could not be found"));
    expect(await a07()).toMatchObject({ status: "UNKNOWN", detail: expect.stringContaining("no Claude Code login") });
    io.on("security find-generic-password", out("{not json"));
    expect(await a07()).toMatchObject({ status: "UNKNOWN" });
    io.on("security find-generic-password", out(JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-SECRET", expiresAt: Date.UTC(2026, 11, 5) } })));
    expect(await a07()).toMatchObject({ status: "PASS", detail: expect.stringContaining("records no sign-in end") });
  });

  it("A08 FAILs with the fix when the account's Claude Code has no Atlas, naming the account", async () => {
    const io = await healthy();
    const a08 = async () => byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "A08")[0]!;
    expect(await a08()).toMatchObject({ status: "PASS", scope: "account:alice" });
    io.files.delete(SYNCED_ATLAS_SKILL);
    expect(await a08()).toMatchObject({ status: "FAIL", detail: expect.stringContaining("/atlas-implement") });
  });

  // #550: a hive with Atlas off (the default) needs neither Atlas on its accounts (A08) nor Atlas setup in its projects (P04)
  it("A08 and P04 pass when the hive has Atlas off, even with no Atlas anywhere", async () => {
    const io = await healthy();
    io.files.delete(SYNCED_ATLAS_SKILL);
    io.writeFile(join(P.config(HIVE), "hive.json"), JSON.stringify({ name: "Acme", hubUrl: "https://hub.example", release: "v2.0.0", autoUpgrade: false }));
    const res = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target));
    expect(byId(res, "A08")[0]).toMatchObject({ status: "PASS", detail: expect.stringContaining("Atlas is off") });
    for (const r of byId(res, "P04")) expect(r).toMatchObject({ status: "PASS", detail: expect.stringContaining("Atlas is off") });
  });

  it("M02 counts node running cli.js daemon, not a shell or a grep that mentions it", () => {
    expect(isDaemonCommand("/usr/local/bin/node /home/me/.claude-hive/releases/v2.0.0/core/dist/cli.js daemon")).toBe(true);
    expect(isDaemonCommand("node dist/cli.js daemon --once --coexist-with-old-system")).toBe(true);
    expect(isDaemonCommand('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\.claude-hive\\releases\\v2.0.0\\core\\dist\\cli.js" daemon')).toBe(true);
    expect(isDaemonCommand('/bin/zsh -c cd core && node dist/cli.js daemon --once 2>&1 | tail -5')).toBe(false);
    expect(isDaemonCommand("grep cli.js daemon")).toBe(false);
    expect(isDaemonCommand("node dist/cli.js daemons")).toBe(false);
    expect(isDaemonCommand("node dist/cli.js status")).toBe(false);
  });

  it("M04 passes with a note when the account's token has no workflow scope, so it raises no FIRE (#689)", async () => {
    const io = await healthy();
    const m04 = async () => byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "M04")[0]!;
    expect(await m04()).toMatchObject({ status: "PASS", scope: "account:alice", detail: "gh signed in" });
    io.on("gh auth status", out(authStatus(entry("Alice", "'gist', 'read:org', 'repo'"))));
    const noted = await m04();
    expect(noted).toMatchObject({ status: "PASS" });
    expect(noted.detail).toContain("has no workflow scope, so GitHub refuses its pushes to .github/workflows/");
    expect(noted.detail).toContain("`gh auth switch -u alice`");
    expect(noted.detail).toContain("`gh auth refresh -h github.com -s workflow`");
    io.on("gh auth status", out(authStatus(entry("alice", "'repo', 'workflow'"))));
    expect(await m04()).toMatchObject({ status: "PASS", detail: "gh signed in" });
    io.on("gh auth status", out(authStatus(entry("alice", null))));
    expect(await m04()).toMatchObject({ status: "PASS", detail: "gh signed in" });
    io.on("gh auth status", out(authStatus(entry("bob", "'repo'"))));
    expect(await m04()).toMatchObject({ status: "FAIL", detail: expect.stringContaining("`gh auth login -s workflow`") });
  });

  it("M01 fails with no boot entry; M02 with no daemon", async () => {
    const io = await healthy();
    io.files.delete(plist);
    io.procs.clear();
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target));
    expect(byId(rs, "M01")[0]!.status).toBe("FAIL");
    expect(byId(rs, "M02")[0]!.status).toBe("FAIL");
  });

  it("M03 fails on any remnant and is UNKNOWN when the scan cannot run", async () => {
    const io = await healthy();
    io.procs.set(7, { pid: 7, ppid: 1, command: "bash /x/tools/agents/hive-beacon.sh" });
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "M03")[0]!.status).toBe("FAIL");
    io.on("launchctl list", { ok: false, error: "boom" });
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "M03")[0]!.status).toBe("UNKNOWN");
  });

  const facts = async (io: Awaited<ReturnType<typeof healthy>>) => runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target));

  it("M07 fails while the machine is throttled and is UNKNOWN when it was never sampled", async () => {
    const io = await healthy();
    io.on("sysctl -n vm.loadavg", out("{ 30.0 30.0 30.0 }\n8\n60\n"));
    await tickThrottle(io, P);
    expect(byId(await facts(io), "M07")[0]).toMatchObject({ status: "FAIL", detail: expect.stringContaining("throttled: load=") });
    io.files.delete(P.cache + "/throttle.json");
    expect(byId(await facts(io), "M07")[0]!.status).toBe("UNKNOWN");
  });

  it("P04 fails on guardrails on, a non-human-only state or no manifest; UNKNOWN when unreadable", async () => {
    const io = await healthy();
    const show = (text: string) => io.on("git -C", (args) => {
      const cmd = args.slice(2).join(" ");
      if (cmd.startsWith("ls-tree")) return out(".atlas/manifest.json\n");
      if (cmd.startsWith("show ")) return out(text);
      if (cmd.startsWith("symbolic-ref")) return out("origin/main\n");
      if (cmd.startsWith("branch --show-current")) return out("main\n");
      if (cmd.startsWith("rev-parse")) return out("abc1234def\n");
      return out("");
    });
    show(JSON.stringify({ guardrails_mode: "on", human_only_states: ["ready-for-human", "closed"] }));
    expect(byId(await facts(io), "P04")[0]).toMatchObject({ status: "FAIL", detail: expect.stringContaining("guardrails are on") });
    show(JSON.stringify({ guardrails_mode: "off", human_only_states: ["ready-for-human"] }));
    expect(byId(await facts(io), "P04")[0]).toMatchObject({ status: "FAIL", detail: expect.stringContaining("closed") });
    show("not json");
    expect(byId(await facts(io), "P04")[0]!.status).toBe("UNKNOWN");
    io.on("git -C", (args) => {
      const cmd = args.slice(2).join(" ");
      if (cmd.startsWith("ls-tree")) return out("README.md\n");
      if (cmd.startsWith("symbolic-ref")) return out("origin/main\n");
      if (cmd.startsWith("branch --show-current")) return out("main\n");
      if (cmd.startsWith("rev-parse")) return out("abc1234def\n");
      return out("");
    });
    expect(byId(await facts(io), "P04")[0]).toMatchObject({ status: "FAIL", detail: expect.stringContaining("missing") });
    io.on("git -C", (args) => {
      const cmd = args.slice(2).join(" ");
      if (cmd.startsWith("ls-tree")) return { ok: false, error: "boom" };
      if (cmd.startsWith("symbolic-ref")) return out("origin/main\n");
      if (cmd.startsWith("branch --show-current")) return out("main\n");
      if (cmd.startsWith("rev-parse")) return out("abc1234def\n");
      return out("");
    });
    const rs = await facts(io);
    expect(byId(rs, "P04")[0]!.status).toBe("UNKNOWN");
    expect(byId(rs, "P05")[0]!.status).toBe("UNKNOWN");
  });

  it("P05 fails on old-system files on the default branch", async () => {
    const io = await healthy();
    io.on("git -C", (args) => {
      const cmd = args.slice(2).join(" ");
      if (cmd.startsWith("ls-tree")) return out("README.md\ntools/agents/hive-watchdog.sh\ntools/agents/hive.conf\ntools/agents/MANIFEST\ntools/agents/other.sh\n");
      if (cmd.startsWith("symbolic-ref")) return out("origin/main\n");
      if (cmd.startsWith("branch --show-current")) return out("main\n");
      if (cmd.startsWith("rev-parse")) return out("abc1234def\n");
      return out("");
    });
    expect(byId(await facts(io), "P05")[0]).toMatchObject({ status: "FAIL", detail: expect.stringContaining("3 old-system file(s)") });
  });

  it("M05 fails when the machine runs another release than the pin", async () => {
    const io = await healthy();
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "dev@abc", target));
    expect(byId(rs, "M05")[0]).toMatchObject({ status: "FAIL", detail: expect.stringContaining("pinned to v2.0.0") });
  });

  it("M05 says why the machine is behind the pin: the upgrade's last error, or that none was tried (#531)", async () => {
    const io = await healthy();
    const run = async () => byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v1.9.0", target)), "M05")[0]!;
    expect((await run()).detail).toMatch(/pinned to v2.0.0; no upgrade has been tried yet/);
    // waiting for passes is routine (#593), until the wait is over its cap
    io.writeFile(P.upgrade, JSON.stringify({ target: "v2.0.0", since: io.now() - 60_000, attemptedAt: null, lastError: null }));
    expect(await run()).toMatchObject({ status: "PASS", detail: "runs v1.9.0, moves to v2.0.0 once its running passes end" });
    io.writeFile(P.upgrade, JSON.stringify({ target: "v2.0.0", since: io.now() - 3 * 3600_000, attemptedAt: null, lastError: null }));
    expect((await run()).status).toBe("FAIL");
    io.writeFile(P.upgrade, JSON.stringify({ target: "v2.0.0", since: 0, attemptedAt: 1, lastError: "git clone v2.0.0 exited 128" }));
    expect((await run()).detail).toMatch(/pinned to v2.0.0; the last upgrade try failed: git clone v2.0.0 exited 128/);
  });

  it("H01 fails when the config repo has not been fetched for over 5 minutes", async () => {
    const io = await healthy();
    io.setNow(io.now() + 6 * 60_000);
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "H01")[0]!.status).toBe("FAIL");
  });

  it("A01 fails when the account is not a collaborator; an API outage is UNKNOWN, not PASS", async () => {
    const io = await healthy();
    io.on(`gh api repos/${HIVE}`, out("", 1, "gh: Not Found (HTTP 404)"));
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "A01")[0]!.status).toBe("FAIL");
    io.on(`gh api repos/${HIVE}`, out("", 1, "error connecting to api.github.com"));
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "A01")[0]!.status).toBe("UNKNOWN");
  });

  it("P01 fails for a missing or dirty checkout; P03 lists missing gate labels", async () => {
    const io = await healthy();
    io.on(`git -C ${P.project(HIVE, PROJ)} status`, out(" M src/x.ts\n"));
    io.on(`gh api repos/${PROJ}/labels`, out("bug\n"));
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target));
    expect(byId(rs, "P01")[0]!.detail).toContain("uncommitted");
    expect(byId(rs, "P03")[0]!.detail).toContain("review-passed, review-blocked, conflict-risk, verifying, claimed-by-human");
    io.remove(P.project(HIVE, PROJ));
    expect(byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "P01")[0]!.status).toBe("FAIL");
  });

  it("reads gh logins from both gh auth status formats", () => {
    expect(ghLoginsFrom("✓ Logged in to github.com account alice (keyring)\n✓ Logged in to github.com as bob (oauth)")).toEqual(["alice", "bob"]);
  });
});

// #689: a token without the `workflow` scope cannot push any change under .github/workflows/
const entry = (login: string, scopes: string | null, source = "keyring", host = "github.com") =>
  `  ✓ Logged in to ${host} account ${login} (${source})\n  - Active account: true\n  - Token: gho_************\n${scopes === null ? "" : `  - Token scopes: ${scopes}\n`}`;
const authStatus = (...entries: string[]) => `github.com\n${entries.join("\n")}`;

describe("the workflow scope in gh auth status (#689)", () => {
  it("reads quoted and unquoted scope lists: true with workflow, false without", () => {
    expect(workflowScopes(authStatus(entry("alice", "'gist', 'read:org', 'repo'"), entry("Bob", "'gist', 'repo', 'workflow'")))).toEqual({ alice: false, bob: true });
    expect(workflowScopes("github.com\n  ✓ Logged in to github.com as carol (oauth_token)\n  ✓ Token scopes: gist, repo, workflow\n")).toEqual({ carol: true });
    expect(workflowScopes("github.com\n  ✓ Logged in to github.com as carol (oauth_token)\n  ✓ Token scopes: gist, repo\n")).toEqual({ carol: false });
  });

  it("`none` or an empty list is false; no scopes line at all (a fine-grained token) is null", () => {
    expect(workflowScopes(authStatus(entry("alice", "none"), entry("bob", ""), entry("carol", null)))).toEqual({ alice: false, bob: false, carol: null });
  });

  it("one login twice: the stored token wins over an environment token, whichever comes first", () => {
    for (const env of ["GH_TOKEN", "GITHUB_TOKEN"]) {
      expect(workflowScopes(authStatus(entry("alice", "'workflow'", env), entry("alice", "'repo'")))).toEqual({ alice: false });
      expect(workflowScopes(authStatus(entry("alice", "'workflow'"), entry("alice", "'repo'", env)))).toEqual({ alice: true });
      expect(workflowScopes(authStatus(entry("alice", "'repo'", env)))).toEqual({ alice: false });
    }
  });

  it("another host and a failed login give no answer, and their scopes do not join the entry above", () => {
    const failed = "  X Failed to log in to github.com account dave (keyring)\n  - Token scopes: 'repo'\n";
    const other = entry("alice", "'repo'", "keyring", "ghe.example.com");
    expect(workflowScopes(authStatus(entry("alice", "'workflow'"), failed, other))).toEqual({ alice: true });
    expect(workflowScopes(authStatus(entry("bob", null), other, failed))).toEqual({ bob: null });
  });

  it("the fix is separate commands on that account's machine, never joined with &&", () => {
    const fix = workflowScopeFix("alice");
    expect(fix).toContain("`gh auth switch -u alice`");
    expect(fix).toContain("`gh auth refresh -h github.com -s workflow`");
    expect(fix).toContain("switch back");
    expect(fix).not.toContain("&&");
  });
});

describe("daemon tick", () => {
  const opts = { release: "v2.0.0", bootTarget: target, launchers: [], coexist: false };

  it("heals a deleted checkout: P01 FAILs, the next tick clones it back", async () => {
    const io = await healthy();
    io.remove(P.project(HIVE, PROJ));
    const facts = await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target);
    expect(byId(runChecks(facts), "P01")[0]!.status).toBe("FAIL");
    const s = await tick(io, P, opts);
    expect(s.actions).toContain(`cloned ${PROJ}`);
    expect(byId(s.results, "P01")[0]!.status).toBe("PASS");
  });

  it("the tick's status says which gh logins have the workflow scope (#689)", async () => {
    const io = await healthy();
    io.on("gh auth status", out(authStatus(entry("Alice", "'repo'"))));
    expect((await tick(io, P, opts)).workflowScope).toEqual({ alice: false });
  });

  it("a step that throws does not stop the upgrade or the report (#531)", async () => {
    const io = await healthy();
    const upgrade = async () => ({ action: "switched to release v2.0.1; restarting", problem: null, restart: true });
    io.remove(P.project(HIVE, PROJ));
    const s = await tick(io, P, { ...opts, upgrade, live: async () => { throw new Error("live exploded"); } });
    expect(s.restart).toBe(true);
    expect(s.actions).toContain("switched to release v2.0.1; restarting");
    expect(byId(s.results, "D00")[0]).toMatchObject({ status: "FAIL", detail: expect.stringContaining("live exploded") });
    const crashed = await tick(io, P, { ...opts, upgrade: async () => { throw new Error("upgrade exploded"); } });
    expect(crashed.restart).toBeFalsy();
    expect(byId(crashed.results, "D06")[0]).toMatchObject({ status: "FAIL", detail: expect.stringContaining("upgrade exploded") });
  });

  it("does nothing while the old system is on the machine, and says why", async () => {
    const io = await healthy();
    io.remove(P.project(HIVE, PROJ));
    io.mkdirp("/home/me/.claude/hive");
    const s = await tick(io, P, opts);
    expect(s.actions).toEqual([]);
    expect(byId(s.results, "D01")[0]!.status).toBe("FAIL");
    expect(byId(s.results, "M03")[0]!.status).toBe("FAIL");
    const co = await tick(io, P, { ...opts, coexist: true });
    expect(co.actions).toContain(`cloned ${PROJ}`);
    expect(byId(co.results, "M03")[0]!.status).toBe("FAIL");
  });

  it("a broken config stops all action for that hive but still reports", async () => {
    const io = await healthy();
    io.on(`git -C ${P.config(HIVE)} reset`, (args) => {
      io.writeFile(`${P.config(HIVE)}/projects.json`, "[{]");
      return out("");
    });
    const s = await tick(io, P, opts);
    expect(byId(s.results, "H03")[0]!.status).toBe("FAIL");
    expect(s.actions).toEqual([]);
  });

  it("a failed hub report is a FAIL in the tick", async () => {
    const io = await healthy();
    const s = await tick(io, P, { ...opts, report: async () => ({ ok: false, error: "hub down" }) });
    expect(byId(s.results, "H02")[0]).toMatchObject({ status: "FAIL" });
    void ok;
  });

  it("an upgrade problem is a D06 FAIL; a switched release asks for a restart", async () => {
    const io = await healthy();
    const failed = await tick(io, P, { ...opts, upgrade: async () => ({ action: null, problem: "upgrade to v2.0.1 failed", restart: false }) });
    expect(byId(failed.results, "D06")[0]).toMatchObject({ status: "FAIL", detail: "upgrade to v2.0.1 failed" });
    expect(failed.restart).toBe(false);
    const switched = await tick(io, P, { ...opts, upgrade: async () => ({ action: "switched to release v2.0.1; restarting", problem: null, restart: true }) });
    expect(switched.actions).toContain("switched to release v2.0.1; restarting");
    expect(switched.restart).toBe(true);
  });
});
