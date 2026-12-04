// Find what is left of the old system (spec section 11, check M03). Read-only: removing them is the cutover module's
// job (#336). A source that cannot be read makes the whole scan an error, never an empty list.
import { join } from "node:path";
import { err, ok, type Result } from "./result.js";
import type { Io, ProcessInfo } from "./io/types.js";

/** processes of the old system: its scripts run from ~/.claude/hive or from a project's tools/agents */
export const OLD_PROCESS_RE = /\.claude[\\/]hive[\\/]|tools[\\/]agents[\\/](hive-|windows[\\/]hive-)|hive-supervise\.sh/;

export function oldProcesses(procs: ProcessInfo[]): ProcessInfo[] {
  return procs.filter((p) => OLD_PROCESS_RE.test(p.command) && !/\bgrep\b/.test(p.command));
}

/** a missing tool (no screen, no crontab binary) means there is nothing of that kind; any other failure is an error */
const missingTool = (e: string) => /ENOENT|not found|is not recognized/i.test(e);

export async function scanRemnants(io: Io): Promise<Result<string[]>> {
  const found: string[] = [];
  const old = join(io.home, ".claude", "hive");
  if (io.exists(old)) found.push(`old state folder ${old}`);

  const procs = await io.processes();
  if (!procs.ok) return err(`process list: ${procs.error}`);
  for (const p of oldProcesses(procs.value)) found.push(`old process ${p.pid}: ${p.command.slice(0, 160)}`);

  if (io.platform !== "win32") {
    const screens = await io.run("screen", ["-ls"]);
    if (!screens.ok && !missingTool(screens.error)) return err(`screen -ls: ${screens.error}`);
    if (screens.ok)
      for (const line of screens.value.stdout.split("\n")) {
        const m = /^\s*(\d+\.(hive-\S+))/.exec(line);
        if (m) found.push(`old screen ${m[1]}`);
      }
    const cron = await io.run("crontab", ["-l"]);
    if (!cron.ok && !missingTool(cron.error)) return err(`crontab -l: ${cron.error}`);
    if (cron.ok && cron.value.code === 0)
      for (const line of cron.value.stdout.split("\n"))
        if (!line.trim().startsWith("#") && /tools\/agents|\.claude\/hive/.test(line)) found.push(`old crontab line: ${line.trim()}`);
  }

  if (io.platform === "darwin") {
    const list = await io.run("launchctl", ["list"]);
    if (!list.ok) return err(`launchctl list: ${list.error}`);
    for (const line of list.value.stdout.split("\n")) {
      const label = line.trim().split(/\s+/).pop() ?? "";
      if (/^(local\.hive-|com\.example\.hive)/.test(label)) found.push(`old launchd job ${label}`);
    }
    const dir = join(io.home, "Library", "LaunchAgents");
    if (io.exists(dir)) {
      const names = io.list(dir);
      if (!names.ok) return err(names.error);
      for (const n of names.value) if (/^(local\.hive-|com\.example\.hive)/.test(n)) found.push(`old launchd file ${join(dir, n)}`);
    }
    for (const f of ["Desktop", ""].map((d) => join(io.home, d))) {
      const names = io.exists(f) ? io.list(f) : ok<string[]>([]);
      if (!names.ok) return err(names.error);
      for (const n of names.value) if (/^hive-(start|boot)-.*\.command$/.test(n)) found.push(`old starter ${join(f, n)}`);
    }
  }

  if (io.platform === "linux") {
    const units = await io.run("systemctl", ["--user", "list-unit-files", "--no-legend"]);
    if (!units.ok && !missingTool(units.error)) return err(`systemctl: ${units.error}`);
    if (units.ok)
      for (const line of units.value.stdout.split("\n")) {
        const u = line.trim().split(/\s+/)[0] ?? "";
        if (/^hive-/.test(u)) found.push(`old systemd unit ${u}`);
      }
  }

  if (io.platform === "win32") {
    const q = await io.run("schtasks", ["/Query", "/FO", "CSV", "/NH"]);
    if (!q.ok) return err(`schtasks: ${q.error}`);
    for (const line of q.value.stdout.split(/\r?\n/)) {
      const name = line.split('","')[0]?.replace(/^"/, "") ?? "";
      if (/\\?hive AT /.test(name)) found.push(`old scheduled task ${name}`);
    }
  }
  return ok(found);
}
