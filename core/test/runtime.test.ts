import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { keepAwakeLauncher } from "../src/awake.js";
import { installBoot, launchdPlist, systemdUnit, toolPath, windowsTaskScript } from "../src/boot.js";
import type { HiveConfig, MachineConfig } from "../src/shared/config.js";
import { fakeIo, out } from "../src/io/fake.js";
import { mergerLauncher } from "../src/merge.js";
import { reconcileCheckouts } from "../src/reconcile.js";
import { isOldLaunchd, isOldWinTask, oldProcesses, scanRemnants } from "../src/remnants.js";
import { resolve, servedHives, type ChildSpec, type Live } from "../src/resolve.js";
import { err, ok } from "../src/result.js";
import { sessionLauncher } from "../src/session.js";
import { CRASH_LOOP_STARTS, readChildren, stopAll, supervise } from "../src/supervise.js";
import { HIVE, P, PROJ, world } from "./helpers.js";

const machine: MachineConfig = {
  version: 1,
  machineId: "m-1",
  accounts: [
    { login: "alice", claudeConfigDir: "~/.claude", hives: [HIVE, "acme/solo-hive"] },
    { login: "bob", claudeConfigDir: "~/.claude-bob", hives: [HIVE] },
  ],
};
const hive: HiveConfig = {
  id: HIVE,
  settings: { name: "Acme", hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null },
  projects: [
    { repo: PROJ, paused: false, ticketMaker: "suggestions", mergeMethod: "merge", rules: {} },
    { repo: "acme/other", paused: true, ticketMaker: "off", mergeMethod: "merge", rules: {} },
  ],
  accounts: {},
};

describe("resolve", () => {
  it("serves only each account's first hive until multi-hive is on", () => {
    expect([...servedHives(machine)]).toEqual([[HIVE, ["alice", "bob"]]]);
  });

  it("gives every project a checkout, paused ones included, and nothing for a hive whose config failed", () => {
    const d = resolve(machine, new Map([[HIVE, ok(hive)]]), new Map(), [], P);
    expect(d.hives[0]!.checkouts.map((c) => c.repo)).toEqual([PROJ, "acme/other"]);
    const bad = resolve(machine, new Map([[HIVE, { ok: false as const, error: "x" }]]), new Map(), [], P);
    expect(bad.hives[0]).toMatchObject({ configOk: false, checkouts: [] });
  });

  it("asks every launcher and keeps one child per id", () => {
    const child: ChildSpec = { id: "merger:acme/game", kind: "merger", hive: HIVE, cmd: "node", args: [] };
    const d = resolve(machine, new Map([[HIVE, ok(hive)]]), new Map(), [() => [child], () => [child]], P);
    expect(d.children).toEqual([child]);
  });
});

describe("reconcileCheckouts", () => {
  const desired = { hives: [{ id: HIVE, configOk: true, accounts: ["alice"], checkouts: [{ repo: PROJ, dir: P.project(HIVE, PROJ) }] }], children: [] };

  it("clones a missing project", async () => {
    const io = world();
    const r = await reconcileCheckouts(io, desired);
    expect(r).toEqual({ actions: [`cloned ${PROJ}`], problems: [] });
  });

  it("never touches a checkout on another branch, and says so", async () => {
    const io = world();
    io.mkdirp(join(P.project(HIVE, PROJ), ".git"));
    io.on(`git -C ${P.project(HIVE, PROJ)} branch`, out("feature\n"));
    const r = await reconcileCheckouts(io, desired);
    expect(r.actions).toEqual([]);
    expect(r.problems[0]!.error).toContain('on branch "feature"');
    expect(io.calls.some((c) => c.includes("merge"))).toBe(false);
  });

  it("fast-forwards a clean checkout that is behind", async () => {
    const io = world();
    io.mkdirp(join(P.project(HIVE, PROJ), ".git"));
    io.on(`git -C ${P.project(HIVE, PROJ)} rev-parse origin/main`, out("ffff000\n"));
    const r = await reconcileCheckouts(io, desired);
    expect(r.actions).toEqual([`updated ${PROJ}`]);
  });

  it("reports a failed clone instead of dropping it", async () => {
    const io = world();
    io.on("gh repo clone", out("", 1, "GraphQL: Could not resolve to a Repository"));
    const r = await reconcileCheckouts(io, desired);
    expect(r.problems[0]!.error).toContain("Could not resolve");
  });
});

describe("supervise", () => {
  const spec: ChildSpec = { id: "merger:acme/game", kind: "merger", hive: HIVE, cmd: "node", args: ["m.js"] };

  it("starts, keeps, and stops children", () => {
    const io = world();
    const a = supervise(io, P, [spec]);
    expect(a.started).toEqual([spec.id]);
    expect(supervise(io, P, [spec]).started).toEqual([]);
    const pid = readChildren(io, P)[0]!.pid!;
    const c = supervise(io, P, []);
    expect(c.stopped).toEqual([spec.id]);
    expect(io.killed).toContain(pid);
  });

  it("stops restarting a crash loop and flags it", () => {
    const io = world();
    for (let i = 0; i < CRASH_LOOP_STARTS; i++) {
      supervise(io, P, [spec]);
      io.procs.clear(); // it died
      io.setNow(io.now() + 60_000);
    }
    const r = supervise(io, P, [spec]);
    expect(r.started).toEqual([]);
    expect(r.problems[0]!.error).toContain("crash loop");
    expect(readChildren(io, P)[0]!.crashLoop).toBe(true);
    io.setNow(io.now() + 31 * 60_000);
    expect(supervise(io, P, [spec]).started).toEqual([spec.id]);
  });
});

// #636: the pass's claude leads its own process group, and each of its tool shells leads another, so ending the runner
// alone left them running with no parent, beside the new daemon's pass
describe("ending a session child ends its whole pass (#636)", () => {
  const spec: ChildSpec = { id: `session:${HIVE}:alice`, kind: "session", hive: HIVE, cmd: "node", args: ["cli.js", "session", HIVE, "alice"] };

  /** the daemon's runner, its claude pass, two tool shells under it and a command one of them runs; plus a stranger */
  function running() {
    const io = world();
    supervise(io, P, [spec]);
    const runner = readChildren(io, P)[0]!.pid!;
    io.procs.set(2000, { pid: 2000, ppid: runner, command: "claude -p Start your pass now." });
    io.procs.set(2001, { pid: 2001, ppid: 2000, command: "zsh -c npm test" });
    io.procs.set(2002, { pid: 2002, ppid: 2000, command: "zsh -c sleep 600" });
    io.procs.set(2003, { pid: 2003, ppid: 2001, command: "node vitest" });
    io.procs.set(3000, { pid: 3000, ppid: 1, command: "vim notes.txt" });
    return { io, runner };
  }

  it("on daemon stop or restart", () => {
    const { io } = running();
    stopAll(io, P);
    expect([...io.procs.keys()]).toEqual([3000]);
    expect(readChildren(io, P)).toEqual([]);
  });

  it("when the supervisor drops the child", () => {
    const { io } = running();
    expect(supervise(io, P, []).stopped).toEqual([spec.id]);
    expect([...io.procs.keys()]).toEqual([3000]);
  });

  // after a reboot or a killed daemon the recorded pid may be anything: a terminal with every session in it, say
  it("but not the tree of a stranger on the child's reused pid", () => {
    const { io, runner } = running();
    io.procs.set(runner, { pid: runner, ppid: 1, command: "/Applications/Terminal.app/Contents/MacOS/Terminal" });
    stopAll(io, P);
    expect(io.killed).toEqual([]);
    expect([...io.procs.keys()]).toContain(2000);
  });
});

// #647: a merger's id is its project, so the TM moving to another account only changes the running child's arguments
describe("a child whose command or arguments changed is restarted (#647)", () => {
  const launchers = [mergerLauncher("node", "cli.js"), sessionLauncher("node", "cli.js"), keepAwakeLauncher("darwin", 42)];
  /** what this machine wants while `tm` is the triagemaster */
  function wanted(tm: string, receivedAt = 0) {
    const live: Live = { tm: { login: tm, machineId: "m-1", since: 0 }, receivedAt, assignments: [{ login: "alice", machineId: "m-1" }, { login: "bob", machineId: "m-1" }] };
    return resolve(machine, new Map([[HIVE, ok(hive)]]), new Map([[HIVE, live]]), launchers, P).children;
  }
  const merger = `merger:${HIVE}:${PROJ}`;
  const pidOf = (io: ReturnType<typeof world>, id: string) => readChildren(io, P).find((c) => c.id === id)!.pid!;
  const commands = (io: ReturnType<typeof world>) => [...io.procs.values()].map((x) => x.command);

  it("restarts the merger with the new login when the TM moves to another account on this machine", () => {
    const io = world();
    supervise(io, P, wanted("alice"));
    const old = pidOf(io, merger);
    io.procs.set(2000, { pid: 2000, ppid: old, command: "git fetch origin" });
    const r = supervise(io, P, wanted("bob"));
    expect(io.procs.has(old)).toBe(false);
    expect(io.procs.has(2000)).toBe(false);
    expect(r.started).toContain(merger);
    expect(r.stopped).toContain(merger);
    expect(pidOf(io, merger)).not.toBe(old);
    expect(commands(io)).toContain(`node cli.js merger ${HIVE} ${PROJ} bob`);
    expect(commands(io).filter((c) => c.includes(" merger ") && c.endsWith("alice"))).toEqual([]);
  });

  it("leaves every child of an unchanged spec alone, tick after tick", () => {
    const io = world();
    const first = supervise(io, P, wanted("alice"));
    expect(first.started).toHaveLength(5); // two mergers, two sessions, keep-awake
    for (let i = 1; i <= 3; i++) {
      io.setNow(io.now() + 60_000);
      expect(supervise(io, P, wanted("alice", io.now()))).toMatchObject({ started: [], stopped: [], problems: [] });
    }
    expect(io.killed).toEqual([]);
  });

  it("does not count the restart toward the crash loop", () => {
    const io = world();
    supervise(io, P, wanted("alice"));
    for (let i = 0; i < CRASH_LOOP_STARTS * 2; i++) {
      const r = supervise(io, P, wanted(i % 2 ? "alice" : "bob"));
      expect(r.started).toContain(merger);
      expect(r.problems).toEqual([]);
    }
    expect(readChildren(io, P).find((c) => c.id === merger)).toMatchObject({ crashLoop: false, starts: [io.now()] });
  });

  it("restarts a live child that has used up its starts", () => {
    const io = world();
    for (let i = 1; i < CRASH_LOOP_STARTS; i++) {
      supervise(io, P, wanted("alice"));
      io.procs.clear(); // it died
    }
    supervise(io, P, wanted("alice"));
    expect(supervise(io, P, wanted("bob")).started).toContain(merger);
  });

  it("starts no second copy when the old one cannot be ended, and tries again next time", () => {
    const io = world();
    supervise(io, P, wanted("alice"));
    const old = pidOf(io, merger);
    const spawned = io.spawned.length;
    const killTree = io.killTree;
    io.killTree = () => err("access denied");
    for (let i = 0; i < 2; i++) {
      const r = supervise(io, P, wanted("bob"));
      expect(r.started).toEqual([]);
      expect(r.problems).toContainEqual({ id: merger, error: "access denied" });
    }
    expect(io.spawned).toHaveLength(spawned);
    expect(pidOf(io, merger)).toBe(old);
    io.killTree = killTree;
    expect(supervise(io, P, wanted("bob")).started).toContain(merger);
    expect(io.procs.has(old)).toBe(false);
  });

  it("leaves a child with no recorded spec alone", () => {
    const io = world();
    io.procs.set(77, { pid: 77, ppid: 1, command: "node cli.js" });
    io.writeFile(P.children, JSON.stringify([{ id: merger, kind: "merger", pid: 77, starts: [], crashLoop: false, lastError: null }]));
    const r = supervise(io, P, wanted("bob").filter((c) => c.id === merger));
    expect(r.started).toEqual([]);
    expect(io.killed).toEqual([]);
  });
});

describe("remnants", () => {
  it("finds the old system's processes, screens, launchd jobs and state folder", async () => {
    const io = world({ "/home/me/.claude/hive/watchdog.log": "x" });
    io.procs.set(5, { pid: 5, ppid: 1, command: "bash /home/me/.claude/hive/hive-watchdog-derelict-tkneeland.sh" });
    io.procs.set(6, { pid: 6, ppid: 1, command: "bash /home/me/pickfight/tools/agents/hive-automerge.sh" });
    io.on("screen -ls", out("There are screens on:\n\t123.hive-beacon-studio-tkneeland\t(Detached)\n", 0));
    io.on("launchctl list", out("-\t0\tlocal.hive-studio-tkneeland-boot\n"));
    const r = await scanRemnants(io);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.join("\n")).toMatch(/old state folder/);
    expect(r.value.join("\n")).toMatch(/old process 5/);
    expect(r.value.join("\n")).toMatch(/old process 6/);
    expect(r.value.join("\n")).toMatch(/hive-beacon-studio-tkneeland/);
    expect(r.value.join("\n")).toMatch(/local\.hive-studio-tkneeland-boot/);
  });

  it("is an error, not a clean bill, when launchd cannot be read", async () => {
    const io = world();
    io.on("launchctl list", { ok: false, error: "launchctl: timed out" });
    expect((await scanRemnants(io)).ok).toBe(false);
  });

  // 2026-12-05: matching any "hive" deleted Windows' own HiveUploadTask on the CI runner
  it("takes only the old hive's own Windows tasks, never a system one", () => {
    expect(isOldWinTask("hive AT watchers (derelict, agage-JG)")).toBe(true);
    expect(isOldWinTask("hive AT session (sam)")).toBe(true);
    expect(isOldWinTask("Microsoft\\Windows\\User Profile Service\\HiveUploadTask")).toBe(false);
    expect(isOldWinTask("HiveUploadTask")).toBe(false);
    expect(isOldWinTask("Claude Hive daemon")).toBe(false);
    expect(isOldLaunchd("local.hive-studio-tkneeland-boot")).toBe(true);
    expect(isOldLaunchd("com.tkneeland.hive-derelict-login")).toBe(true);
    expect(isOldLaunchd("com.apple.ArchiveService")).toBe(false);
    expect(isOldLaunchd("dev.claude-hive.daemon")).toBe(false);
  });

  it("ignores the new daemon and grep", () => {
    expect(oldProcesses([{ pid: 1, ppid: 0, command: "node /home/me/.claude-hive/releases/v2.0.0/core/dist/cli.js daemon" }])).toEqual([]);
  });
});

describe("boot", () => {
  const t = { node: "/usr/bin/node", cli: "/home/me/.claude-hive/releases/v2.0.0/core/dist/cli.js", logFile: "/l" };
  it("launchd agent keeps the daemon alive", () => {
    const x = launchdPlist(t);
    expect(x).toContain("<key>KeepAlive</key><true/>");
    expect(x).toContain(`<string>${t.cli}</string><string>daemon</string>`);
  });
  it("systemd unit restarts it", () => {
    expect(systemdUnit(t)).toMatch(/Restart=always/);
  });
  // 2026-12-04: launchd started the first real install's daemon with a bare PATH, and it could not find gh
  it("both carry a PATH that finds gh, git and claude", () => {
    const path = toolPath("/home/me", "/opt/node/bin/node", "/usr/bin:/bin", "darwin");
    expect(path.split(":")).toEqual(["/usr/bin", "/bin", "/opt/node/bin", "/home/me/.local/bin", "/home/me/.claude/local", "/opt/homebrew/bin", "/usr/local/bin", "/usr/sbin", "/sbin"]);
    expect(launchdPlist({ ...t, path })).toContain(`<key>EnvironmentVariables</key>\n  <dict><key>PATH</key><string>${path}</string></dict>`);
    expect(systemdUnit({ ...t, path })).toContain(`Environment="PATH=${path}"\n`);
    expect(toolPath("C:\\Users\\me", "C:\\node\\node.exe", "C:\\Windows", "win32")).toBe("C:\\Windows;C:\\node");
  });
  // 2026-12-05: `schtasks /SC ONLOGON` needs an elevated shell, opened a console window, and never restarted a dead daemon
  it("the Windows task needs no admin, shows no window, and comes back every 5 minutes", () => {
    const x = windowsTaskScript({ node: "C:\\Program Files\\nodejs\\node.exe", cli: "C:\\Users\\o'brien\\.claude-hive\\current\\core\\dist\\cli.js", logFile: "l" });
    expect(x).toContain(`-Execute "conhost.exe" -Argument '--headless "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\o''brien\\.claude-hive\\current\\core\\dist\\cli.js" daemon'`);
    expect(x).toContain("New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME");
    expect(x).toContain("-RepetitionInterval (New-TimeSpan -Minutes 5)");
    expect(x).toContain("-MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)");
    expect(x).not.toMatch(/schtasks|RunLevel Highest/);
  });
  // 2026-12-05: PowerShell 5.1 reads a BOM-less script in the ANSI code page, so C:\Users\José became JosÃ©
  it("writes the Windows task script with a BOM, so a non-ASCII profile path survives", async () => {
    const io = fakeIo({ platform: "win32", home: "C:\\Users\\José" });
    io.on("powershell", out(""));
    const r = await installBoot(io, { node: "C:\\node\\node.exe", cli: "C:\\Users\\José\\.claude-hive\\current\\core\\dist\\cli.js", logFile: "l" });
    expect(r.ok).toBe(true);
    const f = io.readFile(join("C:\\Users\\José", ".claude-hive", "boot-task.ps1"));
    expect(f.ok && f.value.startsWith("\uFEFF$ErrorActionPreference")).toBe(true);
    expect(f.ok && f.value).toContain("José");
  });
});
