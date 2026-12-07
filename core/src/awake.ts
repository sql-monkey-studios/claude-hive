// Keep the machine awake while the hive runs (#375). The old hive did this (caffeinate on macOS, powercfg on Windows);
// without it Macs and PCs sleep and all work stops overnight. The display may still sleep.
//  - macOS: the daemon supervises `caffeinate -is -w <daemon pid>`: it prevents idle system sleep and ends with the daemon.
//  - Linux: `systemd-inhibit` holding an idle/sleep block for as long as its child runs, only where `systemd-inhibit
//    --list` works (no systemd or logind, or polkit refusing, would make the child a crash loop); M08 says why not.
//  - Windows: the AC standby and hibernate timeouts are set to 0 (`powercfg /change` needs no elevation); the daemon
//    re-applies them whenever it finds them changed.
// Check M08 FAILs while sleep is not prevented.
import type { Io, Platform } from "./io/types.js";
import type { Launcher } from "./resolve.js";
import type { ChildRecord } from "./supervise.js";
import { err, ok, type Result } from "./result.js";

export const AWAKE_ID = "keep-awake";

/** Linux: null when systemd-inhibit can take a block here, else why not */
export async function linuxInhibitError(io: Io): Promise<string | null> {
  const r = await io.run("systemd-inhibit", ["--list"]);
  if (!r.ok) return `systemd-inhibit is not available: ${r.error}`;
  if (r.value.code !== 0) return `systemd-inhibit --list exited ${r.value.code}: ${r.value.stderr.trim()}`;
  return null;
}

/**
 * The keep-awake child for this platform; none on Windows (a setting, not a process) and none on Linux when
 * systemd-inhibit cannot work (`inhibitOk`, from linuxInhibitError at daemon start). Every hive's call gives the same
 * id, and resolve keeps one child per id, so a machine serving two hives runs one keep-awake child.
 */
export function keepAwakeLauncher(platform: Platform, daemonPid: number, inhibitOk = true): Launcher {
  return (ctx) => {
    const base = { id: AWAKE_ID, kind: AWAKE_ID, hive: ctx.hive.id };
    if (platform === "darwin") return [{ ...base, cmd: "caffeinate", args: ["-is", "-w", String(daemonPid)] }];
    if (platform === "linux" && inhibitOk)
      return [{ ...base, cmd: "systemd-inhibit", args: ["--what=idle:sleep", "--who=claude-hive", "--why=the hive is working", "--mode=block", "sleep", "infinity"] }];
    return [];
  };
}

/** the two AC timeouts powercfg reports, in seconds; the AC index is the second-to-last hex value of each query (locale-proof) */
export function parsePowercfgAc(text: string): number | null {
  const hex = text.match(/0x[0-9a-fA-F]+/g);
  if (!hex || hex.length < 2) return null;
  return parseInt(hex[hex.length - 2]!, 16);
}

const SLEEP_SETTINGS = [
  ["STANDBYIDLE", "standby-timeout-ac"],
  ["HIBERNATEIDLE", "hibernate-timeout-ac"],
] as const;

/**
 * Windows: the AC standby and hibernate timeouts (0 = never). Standby must be readable. Hibernate is hidden when
 * hibernation is off or on Modern Standby machines, so a failed hibernate query just leaves it out.
 */
export async function windowsSleepTimeouts(io: Io): Promise<Result<Record<string, number>>> {
  const out: Record<string, number> = {};
  for (const [setting] of SLEEP_SETTINGS) {
    const r = await io.run("powercfg", ["/query", "SCHEME_CURRENT", "SUB_SLEEP", setting]);
    const v = r.ok && r.value.code === 0 ? parsePowercfgAc(r.value.stdout) : null;
    if (v !== null) {
      out[setting] = v;
      continue;
    }
    if (setting !== "STANDBYIDLE") continue;
    if (!r.ok) return r;
    if (r.value.code !== 0) return err(`powercfg /query ${setting} exited ${r.value.code}: ${r.value.stderr.trim()}`);
    return err(`powercfg /query ${setting}: no AC value in its output`);
  }
  return ok(out);
}

/** Windows: set any AC timeout that is not 0 to 0; the actions taken */
export async function keepWindowsAwake(io: Io): Promise<Result<string[]>> {
  const now = await windowsSleepTimeouts(io);
  if (!now.ok) return now;
  const did: string[] = [];
  for (const [setting, flag] of SLEEP_SETTINGS) {
    if (now.value[setting] === undefined || now.value[setting] === 0) continue;
    const r = await io.run("powercfg", ["/change", flag, "0"]);
    if (!r.ok) return r;
    if (r.value.code !== 0) return err(`powercfg /change ${flag} 0 exited ${r.value.code}: ${r.value.stderr.trim()}`);
    did.push(`powercfg ${flag} 0 (was ${now.value[setting]} s)`);
  }
  return ok(did);
}

/** check M08's fact: how sleep is prevented on this machine, or why it is not */
export async function awakeFact(io: Io, children: ChildRecord[]): Promise<Result<{ prevented: boolean; detail: string }>> {
  if (io.platform === "win32") {
    const t = await windowsSleepTimeouts(io);
    if (!t.ok) return t;
    const on = Object.entries(t.value).filter(([, v]) => v !== 0);
    return ok(on.length ? { prevented: false, detail: `on AC power the machine sleeps: ${on.map(([k, v]) => `${k} ${v} s`).join(", ")}` } : { prevented: true, detail: `on AC power the machine does not sleep (${Object.keys(t.value).join(" and ")} off; on battery it still may)` });
  }
  const c = children.find((x) => x.id === AWAKE_ID);
  const pid = c?.pid ?? null;
  if (pid === null || !io.alive(pid)) {
    // Linux without a usable systemd-inhibit starts no child: say why
    const why = io.platform === "linux" && !c ? await linuxInhibitError(io) : null;
    return ok({ prevented: false, detail: why ?? `no ${AWAKE_ID} child is running${c?.lastError ? `: ${c.lastError}` : ""}` });
  }
  if (io.platform === "linux") return ok({ prevented: true, detail: `systemd-inhibit pid ${pid}` });
  const a = await io.run("pmset", ["-g", "assertions"]);
  if (!a.ok) return a;
  if (a.value.code !== 0) return err(`pmset -g assertions exited ${a.value.code}: ${a.value.stderr.trim()}`);
  const held = a.value.stdout.split("\n").some((l) => l.includes(`pid ${pid}(caffeinate)`) && l.includes("PreventUserIdleSystemSleep"));
  return ok(held ? { prevented: true, detail: `sleep prevented by caffeinate pid ${pid}` } : { prevented: false, detail: `caffeinate pid ${pid} holds no PreventUserIdleSystemSleep assertion` });
}
