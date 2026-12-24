import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cutover } from "../src/cutover.js";
import { out } from "../src/io/fake.js";
import { oldProcesses, scanRemnants } from "../src/remnants.js";
import { world } from "./helpers.js";

/** this machine on 2026-12-03 (audit section 5), in small */
function oldMachine() {
  const io = world({
    "/home/me/.claude/hive/watchdog.log": "x",
    "/home/me/Library/LaunchAgents/com.tkneeland.hive-derelict-login.plist": "<plist/>",
    "/home/me/Library/LaunchAgents/dev.claude-hive.daemon.plist": "<plist/>",
  });
  io.procs.set(6075, { pid: 6075, ppid: 1, command: "SCREEN -dmS hive-watchdog-derelict-tkneeland bash /home/me/.claude/hive/hive-watchdog-derelict.sh" });
  io.procs.set(6325, { pid: 6325, ppid: 1, command: "bash /home/me/pickfight/tools/agents/hive-automerge.sh" });
  const screens = new Set(["6075.hive-watchdog-derelict-tkneeland"]);
  const jobs = new Set(["com.tkneeland.hive-derelict-login"]);
  io.on("screen -ls", () => out(screens.size ? `There are screens on:\n${[...screens].map((s) => `\t${s}\t(Detached)`).join("\n")}\n` : "No Sockets found", screens.size ? 0 : 1))
    .on("screen -S", (args) => (screens.delete(args[1]!), io.procs.delete(6075), out("")))
    .on("launchctl list", () => out(`PID\tStatus\tLabel\n-\t0\tdev.claude-hive.daemon\n${[...jobs].map((j) => `-\t0\t${j}`).join("\n")}\n`))
    .on("launchctl bootout", (args) => (jobs.delete(args[1]!.split("/").pop()!), out("")))
    .on("id -u", out("501\n"))
    .on("tar -czf", out(""))
    .on("crontab -l", out("*/5 * * * * bash /home/me/derelict/tools/agents/hive-beacon.sh\n0 9 * * * echo keep\n"))
    .on("crontab -", (_a, o) => (io.on("crontab -l", out(o.input ?? "")), out("")));
  return io;
}

describe("hive cutover", () => {
  // 2026-12-05 in CI on Windows: a sleep.exe under the old automerger outlived it and kept automerge.log open
  it("stops every descendant of an old process, not just the process", async () => {
    const io = oldMachine();
    io.procs.set(7000, { pid: 7000, ppid: 6325, command: "bash" });
    io.procs.set(7001, { pid: 7001, ppid: 7000, command: "sleep 60" });
    io.procs.set(8000, { pid: 8000, ppid: 1, command: "sleep 60" });
    const r = await cutover(io, { apply: true, archiveDir: "/home/me/.claude-hive" });
    expect(r.ok).toBe(true);
    expect(io.procs.has(7000) || io.procs.has(7001)).toBe(false);
    expect(io.procs.has(8000)).toBe(true);
  });

  it("lists everything without --apply and changes nothing", async () => {
    const io = oldMachine();
    const r = await cutover(io, { apply: false, archiveDir: "/home/me/.claude-hive" });
    expect(r.ok && r.value.planned).toEqual([
      "old launchd job com.tkneeland.hive-derelict-login",
      `old launchd file ${join("/home/me/Library/LaunchAgents/com.tkneeland.hive-derelict-login.plist")}`,
      "old screen 6075.hive-watchdog-derelict-tkneeland",
      "old process 6075: SCREEN -dmS hive-watchdog-derelict-tkneeland bash /home/me/.claude/hive/hive-watchdog-derelict.sh",
      "old process 6325: bash /home/me/pickfight/tools/agents/hive-automerge.sh",
      "old crontab line: */5 * * * * bash /home/me/derelict/tools/agents/hive-beacon.sh",
      `old state folder ${join("/home/me/.claude/hive")}`,
    ]);
    expect(io.killed).toEqual([]);
    expect(io.exists("/home/me/.claude/hive")).toBe(true);
  });

  it("removes it all in order, boot entries first, archives the state, keeps the new daemon, and re-scans clean", async () => {
    const io = oldMachine();
    const r = await cutover(io, { apply: true, archiveDir: "/home/me/.claude-hive" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.failed).toEqual([]);
    expect(r.value.left).toEqual([]);
    expect(r.value.done[0]).toBe("unloaded launchd job com.tkneeland.hive-derelict-login");
    expect(io.calls.indexOf("launchctl bootout gui/501/com.tkneeland.hive-derelict-login")).toBeLessThan(io.calls.findIndex((c) => c.startsWith("screen -S")));
    expect(io.exists("/home/me/Library/LaunchAgents/dev.claude-hive.daemon.plist")).toBe(true);
    expect(io.calls).toContain("tar -czf /home/me/.claude-hive/old-system-2026-12-04.tar.gz -C /home/me/.claude hive");
    expect(io.exists("/home/me/.claude/hive")).toBe(false);
  });

  it("is NOT clean when something survives, and says what", async () => {
    const io = oldMachine();
    io.on("tar -czf", out("", 1, "No space left on device"));
    const r = await cutover(io, { apply: true, archiveDir: "/home/me/.claude-hive" });
    expect(r.ok && r.value.failed[0]).toContain("No space left on device");
    expect(r.ok && r.value.left).toEqual([`old state folder ${join("/home/me/.claude/hive")}`]);
  });

  it("changes nothing when it cannot scan", async () => {
    const io = oldMachine();
    io.on("launchctl list", { ok: false, error: "launchctl hung" });
    const r = await cutover(io, { apply: true, archiveDir: "/x" });
    expect(r.ok).toBe(false);
    expect(io.killed).toEqual([]);
  });

  it("reading claude-hive's own source is not the old system running", () => {
    expect(oldProcesses([{ pid: 1, ppid: 0, command: "cat /x/claude-hive/template/tools/agents/hive-env.sh" }])).toEqual([]);
  });

  it("a template test's copy of the old scripts is not the old system running (#518)", () => {
    const test = [
      { pid: 1, ppid: 0, command: "bash /var/folders/9f/dh97/T/hive-allrun.MFBp8a/hive-wake-test.1yRxlX/repo/tools/agents/hive-msg.sh listen" },
      { pid: 2, ppid: 0, command: '"C:\\Program Files\\Git\\usr\\bin\\bash.exe" /tmp/hive-allrun.A2j6uk/control-panel-test.Qg21Nx/repo/tools/agents/hive-pace.sh start' },
      { pid: 3, ppid: 0, command: "bash C:\\Users\\a\\AppData\\Local\\Temp\\hive-allrun.Zz9\\x\\repo\\tools\\agents\\hive-msg.sh listen" },
    ];
    expect(oldProcesses(test)).toEqual([]);
    const real = { pid: 4, ppid: 0, command: "bash /Users/me/code/game/tools/agents/hive-msg.sh listen" };
    expect(oldProcesses([...test, real])).toEqual([real]);
  });

  it("nor is one test run by itself, outside all.sh (#617)", () => {
    const cmds = [
      "bash /var/folders/zt/cz4y9pwj5hv6w9pv7ndxzh840000gp/T//hive-beacon-test.rEvAMi/repo/tools/agents/hive-succession.sh",
      "bash /var/folders/zt/cz4y9pwj5hv6w9pv7ndxzh840000gp/T//hive-beacon-test.KvyQxm/repo/tools/agents/hive-reserve.sh --dry",
      "bash /private/tmp/claude-501/s/hive-wake-test.1yRxlX/repo/tools/agents/hive-msg.sh listen",
      "bash /tmp/tmp.a1B2c3D4e5/home/.claude/hive/daemon.sh",
      '"C:\\Program Files\\Git\\usr\\bin\\bash.exe" C:\\Users\\a\\AppData\\Local\\Temp\\hive-pace-test.Qg21Nx\\repo\\tools\\agents\\hive-pace.sh start',
    ];
    expect(oldProcesses(cmds.map((command, pid) => ({ pid, ppid: 0, command })))).toEqual([]);
  });

  it("the old system is still found when its command names a temp path (#617)", () => {
    const cmds = [
      "bash /Users/me/code/game/tools/agents/hive-msg.sh listen /tmp/hive-log.a1B2c3/out",
      "TMPDIR=/tmp/x.a1B2c3/y bash /Users/me/.claude/hive/watch.sh",
      "bash /tmp/game/tools/agents/hive-msg.sh listen",
      "bash /Users/me/tmp/site.studio/tools/agents/hive-msg.sh listen",
      "bash /Users/me/private/tmp/site.studio/tools/agents/hive-msg.sh listen",
      "bash D:\\work\\Temp\\my.project\\tools\\agents\\hive-pace.sh",
    ].map((command, pid) => ({ pid, ppid: 0, command }));
    expect(oldProcesses(cmds)).toEqual(cmds);
  });
});

// #693: a relative script path says nothing without the process's working folder
describe("an old script run by a relative path", () => {
  const SHIP = "bash tools/agents/hive-ship.sh 6 T S game";
  const FIXTURE = "/private/var/folders/xx/yy/T/hive-label.AbC123/repo/.claude/worktrees/6/game";

  /** one process, and the folder the machine says it runs in */
  function running(command: string, cwd: string, platform: "darwin" | "linux" = "darwin") {
    const io = world();
    io.platform = platform;
    io.procs.set(58305, { pid: 58305, ppid: 1, command });
    io.on("systemctl", out(""));
    if (platform === "linux") io.link(cwd, "/proc/58305/cwd");
    else io.on("/usr/sbin/lsof -a -p 58305 -d cwd -Fn", out(`p58305\nfcwd\nn${cwd}\n`));
    return io;
  }

  it("is not the old system when it runs in a test's mktemp folder (macOS)", async () => {
    for (const cwd of [FIXTURE, "/private/var/folders/xx/yy/T/hive-label.AbC123/repo/My Game"])
      expect(await scanRemnants(running(SHIP, cwd))).toEqual({ ok: true, value: [] });
    // a full path into a test's folder among the arguments says nothing about where the script is
    const withArg = `${SHIP} /tmp/t.AbC123/home/.claude/hive/x`;
    expect(await scanRemnants(running(withArg, FIXTURE))).toEqual({ ok: true, value: [] });
  });

  it("nor on Linux, even after the test has removed the folder", async () => {
    for (const cwd of ["/tmp/hive-label.AbC123/repo/.claude/worktrees/6/game", "/tmp/hive-label.AbC123/repo (deleted)"])
      expect(await scanRemnants(running(SHIP, cwd, "linux"))).toEqual({ ok: true, value: [] });
  });

  it("is still the old system when it runs in a project checkout or a home folder", async () => {
    for (const platform of ["darwin", "linux"] as const)
      for (const [command, cwd] of [
        [SHIP, "/Users/me/code/game"],
        // the folder's name is not a `grep` in the command
        [SHIP, "/Users/me/code/grep-quest"],
        ["bash .claude/hive/watchdog.sh", "/Users/me"],
        ["bash ./hive-supervise.sh automerge", "/Users/me/code/game/tools/agents"],
        ["bash ../../Users/me/game/tools/agents/hive-msg.sh listen", "/tmp/x.AbC123"],
      ] as const)
        expect(await scanRemnants(running(command, cwd, platform))).toEqual({ ok: true, value: [`old process 58305: ${command}`] });
  });

  it("is left out when the process ended before its folder could be read", async () => {
    const io = running(SHIP, "/Users/me/code/game");
    io.on("/usr/sbin/lsof -a -p 58305 -d cwd -Fn", () => (io.procs.delete(58305), out("", 1)));
    expect(await scanRemnants(io)).toEqual({ ok: true, value: [] });
  });

  it("is reported when the folder of a live process cannot be read, and always on Windows", async () => {
    const reported = { ok: true, value: [`old process 58305: ${SHIP}`] };
    const mac = running(SHIP, FIXTURE);
    mac.on("/usr/sbin/lsof -a -p 58305 -d cwd -Fn", { ok: false, error: "lsof: ENOENT" });
    expect(await scanRemnants(mac)).toEqual(reported);

    const linux = running(SHIP, FIXTURE, "linux");
    linux.readLink = () => ({ ok: false, error: "EACCES" });
    expect(await scanRemnants(linux)).toEqual(reported);

    const win = world();
    win.platform = "win32";
    win.procs.set(58305, { pid: 58305, ppid: 1, command: SHIP });
    win.on("schtasks", out(""));
    expect(await scanRemnants(win)).toEqual(reported);
  });

  it("does not move the judgement of a command that has a full path", async () => {
    for (const command of [
      "bash /Users/me/code/game/tools/agents/hive-msg.sh listen",
      "bash ~/.claude/hive/watchdog.sh",
      "env HOOK=/Users/me/.claude/hive/hook.sh bash tools/agents/hive-ship.sh",
    ])
      expect(await scanRemnants(running(command, FIXTURE))).toEqual({ ok: true, value: [`old process 58305: ${command}`] });
  });

  it("cutover leaves a test's process alone and still stops the old system's", async () => {
    const io = running(SHIP, FIXTURE);
    io.procs.set(6325, { pid: 6325, ppid: 1, command: "bash tools/agents/hive-automerge.sh" });
    io.on("/usr/sbin/lsof -a -p 6325", out("p6325\nfcwd\nn/Users/me/code/game\n"));
    const r = await cutover(io, { apply: true, archiveDir: "/home/me/.claude-hive" });
    expect(r.ok && r.value.failed).toEqual([]);
    expect(io.killed).toEqual([6325]);
    expect(io.procs.has(58305)).toBe(true);
  });
});
