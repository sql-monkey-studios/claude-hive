// Find what is left of the old system (spec section 11, check M03), and remove it (`hive cutover`, #336). A source
// that cannot be read makes the scan an error, never an empty list: a clean bill must mean "looked everywhere".
import { join } from "node:path";
import { SYSTEMD_UNIT, WIN_TASK } from "./boot.js";
import { err, ok, type Result } from "./result.js";
import type { Io, ProcessInfo } from "./io/types.js";

/** processes of the old system: its scripts run from ~/.claude/hive or from a project's tools/agents */
export const OLD_PROCESS_RE = /\.claude[\\/]hive[\\/]|tools[\\/]agents[\\/](hive-|windows[\\/]hive-)|hive-supervise\.sh/;

/** a fixture of claude-hive's template tests: all.sh runs every test under one hive-allrun.XXXXXX dir (#518) */
const TEST_RUN_RE = /[\\/]hive-allrun\.[A-Za-z0-9]+[\\/]/;

/**
 * a path inside a `mktemp -d` folder (name.XXXXXX) of the system temp folder: a template test run by itself copies the old
 * scripts there (#617). The old system is never installed in one. Only the system's own: /tmp or /var/folders at the start of
 * a path, or AppData\Local\Temp; a person's own tmp folder may hold a real checkout.
 */
const TEST_FIXTURE_RE = /((?<![^\s"'=])(\/private)?(\/tmp|\/var\/folders\/[^\s"'\\/]+\/[^\s"'\\/]+\/T)|[\\/]AppData[\\/]Local[\\/]Temp)[\\/]+([^\s"'\\/]+[\\/]+)*[\w-]+\.[A-Za-z0-9]{6,}[\\/][^\s"']*/g;

export function oldProcesses(procs: ProcessInfo[]): ProcessInfo[] {
  // claude-hive's own source (template/tools/agents) being read or tested is not the old system running, and neither is
  // a test's copy of the old scripts in a temp repo (#518, #617: a test run on a hive machine stopped its daemon)
  return procs.filter(
    (p) => OLD_PROCESS_RE.test(p.command.replace(TEST_FIXTURE_RE, "")) && !/\bgrep\b/.test(p.command) && !/template[\\/]tools[\\/]agents/.test(p.command) && !TEST_RUN_RE.test(p.command),
  );
}

/** any launchd label or plist with "hive" in it, except the new daemon's own (the old system used several namings,
 * e.g. local.hive-<studio>-<acct>-boot and, by hand on one machine, com.tkneeland.hive-derelict-login) */
export const isOldLaunchd = (label: string) => HIVE_WORD.test(label) && !label.startsWith("dev.claude-hive.");
/** "hive" as a name part (local.hive-x, hive-x.service), never inside another word such as "archive" */
const HIVE_WORD = /(^|[._-])hive([._-]|$)/i;

/**
 * the old hive's scheduled tasks: every one it made was "hive AT <watchers|watchdog|session> (...)" in the root folder.
 * 2026-12-05: matching any "hive" deleted Windows' own Microsoft\Windows\User Profile Service\HiveUploadTask in CI.
 */
export const isOldWinTask = (name: string) => !name.includes("\\") && /^hive\b/i.test(name) && name !== WIN_TASK;

export type Remnant =
  | { kind: "state-dir"; path: string }
  | { kind: "process"; pid: number; command: string }
  | { kind: "screen"; name: string }
  | { kind: "crontab"; line: string }
  | { kind: "launchd-job"; label: string }
  | { kind: "launchd-file"; path: string }
  | { kind: "starter"; path: string }
  | { kind: "systemd-unit"; unit: string }
  | { kind: "scheduled-task"; name: string };

export function describe(r: Remnant): string {
  switch (r.kind) {
    case "state-dir":
      return `old state folder ${r.path}`;
    case "process":
      return `old process ${r.pid}: ${r.command.slice(0, 160)}`;
    case "screen":
      return `old screen ${r.name}`;
    case "crontab":
      return `old crontab line: ${r.line}`;
    case "launchd-job":
      return `old launchd job ${r.label}`;
    case "launchd-file":
      return `old launchd file ${r.path}`;
    case "starter":
      return `old starter ${r.path}`;
    case "systemd-unit":
      return `old systemd unit ${r.unit}`;
    case "scheduled-task":
      return `old scheduled task ${r.name}`;
  }
}

/** a missing tool (no screen, no crontab binary) means there is nothing of that kind; any other failure is an error */
const missingTool = (e: string) => /ENOENT|not found|is not recognized/i.test(e);

export async function findRemnants(io: Io): Promise<Result<Remnant[]>> {
  const found: Remnant[] = [];
  const old = join(io.home, ".claude", "hive");
  if (io.exists(old)) found.push({ kind: "state-dir", path: old });

  const procs = await io.processes();
  if (!procs.ok) return err(`process list: ${procs.error}`);
  for (const p of oldProcesses(procs.value)) found.push({ kind: "process", pid: p.pid, command: p.command });

  if (io.platform !== "win32") {
    const screens = await io.run("screen", ["-ls"]);
    if (!screens.ok && !missingTool(screens.error)) return err(`screen -ls: ${screens.error}`);
    if (screens.ok)
      for (const line of screens.value.stdout.split("\n")) {
        const m = /^\s*(\d+\.(hive-\S+))/.exec(line);
        if (m?.[1]) found.push({ kind: "screen", name: m[1] });
      }
    const cron = await io.run("crontab", ["-l"]);
    if (!cron.ok && !missingTool(cron.error)) return err(`crontab -l: ${cron.error}`);
    if (cron.ok && cron.value.code === 0)
      for (const line of cron.value.stdout.split("\n"))
        if (!line.trim().startsWith("#") && /tools\/agents|\.claude\/hive/.test(line)) found.push({ kind: "crontab", line: line.trim() });
  }

  if (io.platform === "darwin") {
    const list = await io.run("launchctl", ["list"]);
    if (!list.ok) return err(`launchctl list: ${list.error}`);
    for (const line of list.value.stdout.split("\n")) {
      const label = line.trim().split(/\s+/).pop() ?? "";
      if (label !== "Label" && isOldLaunchd(label)) found.push({ kind: "launchd-job", label });
    }
    const dir = join(io.home, "Library", "LaunchAgents");
    if (io.exists(dir)) {
      const names = io.list(dir);
      if (!names.ok) return err(names.error);
      for (const n of names.value) if (n.endsWith(".plist") && isOldLaunchd(n)) found.push({ kind: "launchd-file", path: join(dir, n) });
    }
    for (const d of [io.home, join(io.home, "Desktop")]) {
      if (!io.exists(d)) continue;
      const names = io.list(d);
      if (!names.ok) return err(names.error);
      for (const n of names.value) if (/^hive-.*\.command$/.test(n)) found.push({ kind: "starter", path: join(d, n) });
    }
  }

  if (io.platform === "linux") {
    const units = await io.run("systemctl", ["--user", "list-unit-files", "--no-legend"]);
    if (!units.ok && !missingTool(units.error)) return err(`systemctl: ${units.error}`);
    if (units.ok)
      for (const line of units.value.stdout.split("\n")) {
        const u = line.trim().split(/\s+/)[0] ?? "";
        if (HIVE_WORD.test(u) && u !== SYSTEMD_UNIT) found.push({ kind: "systemd-unit", unit: u });
      }
  }

  if (io.platform === "win32") {
    const q = await io.run("schtasks", ["/Query", "/FO", "CSV", "/NH"]);
    if (!q.ok) return err(`schtasks: ${q.error}`);
    const seen = new Set<string>();
    for (const line of q.value.stdout.split(/\r?\n/)) {
      const name = line.split('","')[0]?.replace(/^"/, "").replace(/^\\/, "") ?? "";
      if (isOldWinTask(name) && !seen.has(name)) {
        seen.add(name);
        found.push({ kind: "scheduled-task", name });
      }
    }
  }
  return ok(found);
}

/** the scan as text, for check M03 */
export async function scanRemnants(io: Io): Promise<Result<string[]>> {
  const r = await findRemnants(io);
  return r.ok ? ok(r.value.map(describe)) : r;
}

