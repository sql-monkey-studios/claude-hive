// The one boot entry per machine (spec module 8): a launchd agent on macOS, a systemd user unit on Linux, a Task
// Scheduler task on Windows. Each runs `node <release>/core/dist/cli.js daemon` at login, and the first two restart it
// if it dies. Check M01 reads `inspectBoot`.
import { join, posix, win32 } from "node:path";
import { ok, type Result } from "./result.js";
import { runOk, type Io } from "./io/types.js";

export const LAUNCHD_LABEL = "dev.claude-hive.daemon";
export const SYSTEMD_UNIT = "claude-hive.service";
export const WIN_TASK = "Claude Hive daemon";

export interface BootTarget {
  node: string;
  cli: string;
  logFile: string;
  /** PATH for the daemon: a boot manager starts it with almost none, and it needs gh, git and claude (toolPath) */
  path?: string;
}

/**
 * PATH with the folders gh, git and claude are usually installed in added after `base`: launchd starts an agent with
 * only /usr/bin:/bin:/usr/sbin:/sbin (2026-12-04: the first real install's daemon could not find gh).
 */
export function toolPath(home: string, node: string, base: string, platform: NodeJS.Platform | string): string {
  const sepr = platform === "win32" ? ";" : ":";
  const extra =
    platform === "win32"
      ? [win32.dirname(node)]
      : [posix.dirname(node), join(home, ".local", "bin"), join(home, ".claude", "local"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const seen = new Set<string>();
  return [...base.split(sepr), ...extra].filter((d) => d && !seen.has(d) && seen.add(d)).join(sepr);
}

export interface BootEntry {
  /** where the entry lives */
  where: string;
  /** the command line it runs */
  command: string;
  /** registered with the OS right now, not just a file on disk */
  active: boolean;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const commandOf = (t: BootTarget) => `${t.node} ${t.cli} daemon`;

export function launchdPlist(t: BootTarget): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(t.node)}</string><string>${xml(t.cli)}</string><string>daemon</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>${t.path ? `
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(t.path)}</string></dict>` : ""}
  <key>StandardOutPath</key><string>${xml(t.logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(t.logFile)}</string>
</dict>
</plist>
`;
}

export function systemdUnit(t: BootTarget): string {
  return `[Unit]
Description=Claude Hive daemon

[Service]
ExecStart="${t.node}" "${t.cli}" daemon
${t.path ? `Environment="PATH=${t.path}"\n` : ""}Restart=always
RestartSec=30
StandardOutput=append:${t.logFile}
StandardError=append:${t.logFile}

[Install]
WantedBy=default.target
`;
}

const plistPath = (io: Io) => join(io.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
const unitPath = (io: Io) => join(io.home, ".config", "systemd", "user", SYSTEMD_UNIT);

async function uid(io: Io): Promise<Result<string>> {
  const r = await runOk(io, "id", ["-u"]);
  return r.ok ? ok(r.value.trim()) : r;
}

export async function installBoot(io: Io, t: BootTarget): Promise<Result<string>> {
  if (io.platform === "darwin") {
    const file = plistPath(io);
    const w = io.writeFile(file, launchdPlist(t));
    if (!w.ok) return w;
    const u = await uid(io);
    if (!u.ok) return u;
    // bootout fails when it is not loaded yet; that is the normal first-install case, so its result is not needed
    await io.run("launchctl", ["bootout", `gui/${u.value}/${LAUNCHD_LABEL}`]);
    const b = await runOk(io, "launchctl", ["bootstrap", `gui/${u.value}`, file]);
    return b.ok ? ok(`launchd agent ${LAUNCHD_LABEL}`) : b;
  }
  if (io.platform === "linux") {
    const w = io.writeFile(unitPath(io), systemdUnit(t));
    if (!w.ok) return w;
    const r = await runOk(io, "systemctl", ["--user", "daemon-reload"]);
    if (!r.ok) return r;
    const e = await runOk(io, "systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT]);
    return e.ok ? ok(`systemd user unit ${SYSTEMD_UNIT}`) : e;
  }
  const tr = `"${t.node}" "${t.cli}" daemon`;
  const r = await runOk(io, "schtasks", ["/Create", "/F", "/TN", WIN_TASK, "/SC", "ONLOGON", "/RL", "LIMITED", "/TR", tr]);
  if (!r.ok) return r;
  // ONLOGON waits for the next sign-in; start it now too, as launchd and systemd do (a running daemon holds the lock)
  const now = await runOk(io, "schtasks", ["/Run", "/TN", WIN_TASK]);
  return now.ok ? ok(`scheduled task "${WIN_TASK}"`) : now;
}

export async function removeBoot(io: Io): Promise<Result<void>> {
  if (io.platform === "darwin") {
    const u = await uid(io);
    if (!u.ok) return u;
    await io.run("launchctl", ["bootout", `gui/${u.value}/${LAUNCHD_LABEL}`]);
    return io.remove(plistPath(io));
  }
  if (io.platform === "linux") {
    await io.run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
    return io.remove(unitPath(io));
  }
  const r = await io.run("schtasks", ["/Delete", "/F", "/TN", WIN_TASK]);
  if (!r.ok) return r;
  return ok(undefined);
}

/** every Claude Hive boot entry on this machine (check M01 wants exactly one) */
export async function inspectBoot(io: Io): Promise<Result<BootEntry[]>> {
  if (io.platform === "darwin") {
    const dir = join(io.home, "Library", "LaunchAgents");
    const entries: BootEntry[] = [];
    if (io.exists(dir)) {
      const names = io.list(dir);
      if (!names.ok) return names;
      const list = await io.run("launchctl", ["list"]);
      if (!list.ok) return list;
      for (const n of names.value.filter((n) => n.startsWith("dev.claude-hive.") && n.endsWith(".plist"))) {
        const text = io.readFile(join(dir, n));
        if (!text.ok) return text;
        const args = [...text.value.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1] ?? "").slice(1, 4);
        const label = n.slice(0, -6);
        entries.push({ where: join(dir, n), command: args.join(" "), active: list.value.stdout.split("\n").some((l) => l.trim().endsWith(label)) });
      }
    }
    return ok(entries);
  }
  if (io.platform === "linux") {
    const file = unitPath(io);
    if (!io.exists(file)) return ok([]);
    const text = io.readFile(file);
    if (!text.ok) return text;
    const exec = /^ExecStart=(.*)$/m.exec(text.value)?.[1]?.replace(/"/g, "") ?? "";
    const en = await io.run("systemctl", ["--user", "is-enabled", SYSTEMD_UNIT]);
    if (!en.ok) return en;
    return ok([{ where: file, command: exec, active: en.value.stdout.trim() === "enabled" }]);
  }
  const q = await io.run("schtasks", ["/Query", "/FO", "CSV", "/NH", "/V", "/TN", WIN_TASK]);
  if (!q.ok) return q;
  if (q.value.code !== 0) return ok([]);
  const cols = q.value.stdout.split(/\r?\n/)[0]?.split('","') ?? [];
  const cmd = cols.find((c) => c.includes("cli.js")) ?? "";
  return ok([{ where: `Task Scheduler: ${WIN_TASK}`, command: cmd.replace(/"/g, ""), active: true }]);
}

export const bootCommand = commandOf;

export function bootTargetMatches(entry: BootEntry, t: BootTarget): boolean {
  return entry.command.replace(/\s+/g, " ").trim() === commandOf(t);
}
