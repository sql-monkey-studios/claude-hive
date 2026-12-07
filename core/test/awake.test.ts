import { describe, expect, it } from "vitest";
import { AWAKE_ID, awakeFact, keepAwakeLauncher, keepWindowsAwake, linuxInhibitError, parsePowercfgAc } from "../src/awake.js";
import { resolve } from "../src/resolve.js";
import type { HiveConfig, MachineConfig } from "../src/shared/config.js";
import { ok } from "../src/result.js";
import { fakeIo, out } from "../src/io/fake.js";
import type { LauncherContext } from "../src/resolve.js";
import { readChildren, type ChildRecord } from "../src/supervise.js";
import { join } from "node:path";
import { tick } from "../src/daemon.js";
import { HIVE, P, hiveFiles, world } from "./helpers.js";

const ctx = { hive: { id: HIVE } } as unknown as LauncherContext;
const rec = (pid: number | null): ChildRecord => ({ id: AWAKE_ID, kind: AWAKE_ID, pid, starts: [], crashLoop: false, lastError: null });
/** what `powercfg /query SCHEME_CURRENT SUB_SLEEP <setting>` prints; the AC index is the second-to-last hex value */
const query = (ac: number, dc = 900) =>
  `Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)\n  Subgroup GUID: 238c9fa8-0aad-41ed-83f4-97be242c8f20  (Sleep)\n    Power Setting GUID: 29f6c1db-86da-48c5-9fdb-f2b67b1f44da  (Sleep after)\n      Minimum Possible Setting: 0x00000000\n      Maximum Possible Setting: 0xffffffff\n      Possible Settings increment: 0x00000001\n      Possible Settings units: Seconds\n    Current AC Power Setting Index: 0x${ac.toString(16).padStart(8, "0")}\n    Current DC Power Setting Index: 0x${dc.toString(16).padStart(8, "0")}\n`;

describe("keep the machine awake (#375)", () => {
  it("macOS: a caffeinate child that prevents idle system sleep and ends with the daemon", () => {
    expect(keepAwakeLauncher("darwin", 4242)(ctx)).toEqual([{ id: AWAKE_ID, kind: AWAKE_ID, hive: HIVE, cmd: "caffeinate", args: ["-is", "-w", "4242"] }]);
  });

  it("Linux: a systemd-inhibit child; Windows: no child (a setting)", () => {
    expect(keepAwakeLauncher("linux", 1)(ctx)[0]).toMatchObject({ cmd: "systemd-inhibit" });
    expect(keepAwakeLauncher("win32", 1)(ctx)).toEqual([]);
  });

  it("Linux without a usable systemd-inhibit: no child (no crash loop), and M08 says why", async () => {
    expect(keepAwakeLauncher("linux", 1, false)(ctx)).toEqual([]);
    const io = fakeIo({ platform: "linux" });
    io.on("systemd-inhibit --list", out("", 1, "Failed to connect to bus: No such file or directory"));
    expect(await linuxInhibitError(io)).toMatch(/exited 1: Failed to connect to bus/);
    expect(await awakeFact(io, [])).toEqual({ ok: true, value: { prevented: false, detail: "systemd-inhibit --list exited 1: Failed to connect to bus: No such file or directory" } });
    const missing = fakeIo({ platform: "linux" });
    expect(await linuxInhibitError(missing)).toMatch(/not available/);
    const fine = fakeIo({ platform: "linux" });
    fine.on("systemd-inhibit --list", out("0 inhibitors listed.\n"));
    expect(await linuxInhibitError(fine)).toBeNull();
  });

  it("a machine serving two hives runs one keep-awake child", () => {
    const machine: MachineConfig = {
      version: 1,
      machineId: "m-1",
      accounts: [
        { login: "alice", claudeConfigDir: "~/.claude", hives: ["acme/one"] },
        { login: "bob", claudeConfigDir: "~/.claude-bob", hives: ["acme/two"] },
      ],
    };
    const cfg = (id: string): HiveConfig => ({
      id,
      settings: { name: id, hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null },
      projects: [],
      accounts: {},
    });
    const d = resolve(machine, new Map([["acme/one", ok(cfg("acme/one"))], ["acme/two", ok(cfg("acme/two"))]]), new Map(), [keepAwakeLauncher("darwin", 4242)], P);
    expect(d.hives.map((h) => h.id)).toEqual(["acme/one", "acme/two"]);
    expect(d.children.filter((c) => c.id === AWAKE_ID)).toHaveLength(1);
  });

  it("M08 is UNKNOWN, not FAIL, when pmset itself fails", async () => {
    const io = fakeIo();
    io.procs.set(77, { pid: 77, ppid: 1, command: "caffeinate" });
    io.on("pmset -g assertions", out("", 1, "pmset: boom"));
    expect(await awakeFact(io, [rec(77)])).toMatchObject({ ok: false, error: expect.stringMatching(/pmset -g assertions exited 1/) });
  });

  it("Windows: a hidden hibernate setting is skipped; standby is still kept at 0", async () => {
    const io = fakeIo({ platform: "win32" });
    io.on("powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE", out(query(600)));
    io.on("powercfg /query SCHEME_CURRENT SUB_SLEEP HIBERNATEIDLE", out("", 1, "The power scheme, subgroup or setting specified does not exist."));
    io.on("powercfg /change standby-timeout-ac 0", out());
    expect(await keepWindowsAwake(io)).toEqual({ ok: true, value: ["powercfg standby-timeout-ac 0 (was 600 s)"] });
  });

  it("reads the AC value from powercfg output in any language", () => {
    expect(parsePowercfgAc(query(0))).toBe(0);
    expect(parsePowercfgAc(query(1800))).toBe(1800);
    expect(parsePowercfgAc("Paramètre actuel: 0x00000000\nIndex: 0x00000708\nDC: 0x00000384")).toBe(0x708);
    expect(parsePowercfgAc("nothing")).toBeNull();
  });

  it("M08 passes on macOS when caffeinate holds PreventUserIdleSystemSleep", async () => {
    const io = fakeIo();
    io.procs.set(77, { pid: 77, ppid: 1, command: "caffeinate -is -w 4242" });
    io.on("pmset -g assertions", out(`   pid 77(caffeinate): [0x0001] 00:01:00 PreventUserIdleSystemSleep named: "caffeinate command-line tool"\n`));
    expect(await awakeFact(io, [rec(77)])).toEqual({ ok: true, value: { prevented: true, detail: "sleep prevented by caffeinate pid 77" } });
  });

  it("M08 fails on macOS with no child, or a child that holds no assertion", async () => {
    const io = fakeIo();
    expect(await awakeFact(io, [])).toMatchObject({ ok: true, value: { prevented: false } });
    io.procs.set(77, { pid: 77, ppid: 1, command: "caffeinate" });
    io.on("pmset -g assertions", out(`   pid 12(coreaudiod): PreventUserIdleSystemSleep\n`));
    expect(await awakeFact(io, [rec(77)])).toMatchObject({ ok: true, value: { prevented: false } });
  });

  it("Windows: sets a non-zero AC timeout to 0, leaves a zero one alone; M08 reads the timeouts", async () => {
    const io = fakeIo({ platform: "win32" });
    let standby = 1800;
    io.on("powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE", () => out(query(standby)));
    io.on("powercfg /query SCHEME_CURRENT SUB_SLEEP HIBERNATEIDLE", out(query(0)));
    io.on("powercfg /change standby-timeout-ac 0", () => ((standby = 0), out()));
    expect(await awakeFact(io, [])).toMatchObject({ ok: true, value: { prevented: false } });
    expect(await keepWindowsAwake(io)).toEqual({ ok: true, value: ["powercfg standby-timeout-ac 0 (was 1800 s)"] });
    expect(io.calls.filter((c) => c.startsWith("powercfg /change"))).toEqual(["powercfg /change standby-timeout-ac 0"]);
    expect(await awakeFact(io, [])).toEqual({ ok: true, value: { prevented: true, detail: "on AC power the machine does not sleep (STANDBYIDLE and HIBERNATEIDLE off; on battery it still may)" } });
  });

  it("Windows: the daemon tick reports D07 when powercfg cannot run", async () => {
    const io = world(hiveFiles());
    (io as { platform: string }).platform = "win32";
    const s = await tick(io, P, { release: "v2.0.0", bootTarget: { node: "n", cli: "c", logFile: "l" }, launchers: [], coexist: true });
    expect(s.results.find((r) => r.id === "D07")).toMatchObject({ status: "FAIL" });
  });
  it("one keep-awake child on a machine serving two hives, also once one hive's config turns unreadable", async () => {
    const OTHER = "acme/other-hive";
    const machine = JSON.stringify({ version: 1, machineId: "m-1", accounts: [
      { login: "bob", claudeConfigDir: "~/.claude-bob", hives: [OTHER] },
      { login: "alice", claudeConfigDir: "~/.claude", hives: [HIVE] },
    ] });
    const other = Object.fromEntries(Object.entries(hiveFiles()).map(([k, v]) => [k.replace(P.config(HIVE), P.config(OTHER)), v]));
    const io = world({ ...hiveFiles(), ...other, [P.machineFile]: machine });
    const opts = { release: "v2.0.0", bootTarget: { node: "n", cli: "c", logFile: "l" }, launchers: [keepAwakeLauncher("darwin", 4242)], coexist: true };
    await tick(io, P, opts);
    io.writeFile(join(P.config(OTHER), "hive.json"), "{ broken");
    await tick(io, P, opts);
    await tick(io, P, opts);
    expect(io.spawned.filter((x) => x.cmd === "caffeinate")).toHaveLength(1);
    expect(readChildren(io, P).filter((c) => c.id === AWAKE_ID)).toHaveLength(1);
  });

});
