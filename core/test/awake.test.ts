import { describe, expect, it } from "vitest";
import { AWAKE_ID, awakeFact, keepAwakeLauncher, keepWindowsAwake, parsePowercfgAc } from "../src/awake.js";
import { fakeIo, out } from "../src/io/fake.js";
import type { LauncherContext } from "../src/resolve.js";
import type { ChildRecord } from "../src/supervise.js";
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
    expect(await awakeFact(io, [])).toEqual({ ok: true, value: { prevented: true, detail: "AC standby and hibernate are off" } });
  });

  it("Windows: the daemon tick reports D07 when powercfg cannot run", async () => {
    const io = world(hiveFiles());
    (io as { platform: string }).platform = "win32";
    const s = await tick(io, P, { release: "v2.0.0", bootTarget: { node: "n", cli: "c", logFile: "l" }, launchers: [], coexist: true });
    expect(s.results.find((r) => r.id === "D07")).toMatchObject({ status: "FAIL" });
  });
});
