// `hive cutover` (spec section 11, #336): remove every remnant of the old system from this machine, then scan again
// and refuse to report success while anything is left. Order matters: boot entries first, so nothing respawns what is
// being stopped; then screens and processes; then crontab lines; last, the old state folder is archived (kept 30 days,
// never read) and removed. Without --apply it only lists what it would do.
import { basename, join } from "node:path";
import { runOk, type Io, type ProcessInfo } from "./io/types.js";
import { describe, findRemnants, oldSystemProcesses, type Remnant } from "./remnants.js";
import { err, ok, type Result } from "./result.js";

export interface CutoverReport {
  planned: string[];
  done: string[];
  failed: string[];
  /** what the scan still finds after the removal; empty means the machine is clean */
  left: string[];
}

const ORDER: Remnant["kind"][] = ["launchd-job", "launchd-file", "systemd-unit", "scheduled-task", "starter", "screen", "process", "crontab", "state-dir"];

async function uid(io: Io): Promise<Result<string>> {
  const r = await runOk(io, "id", ["-u"]);
  return r.ok ? ok(r.value.trim()) : r;
}

async function remove(io: Io, r: Remnant, archiveDir: string, stamp: string): Promise<Result<string>> {
  switch (r.kind) {
    case "launchd-job": {
      const u = await uid(io);
      if (!u.ok) return u;
      const b = await io.run("launchctl", ["bootout", `gui/${u.value}/${r.label}`]);
      if (!b.ok) return b;
      // 3 = "No such process": it was listed but has just gone, which is the outcome we want
      if (b.value.code !== 0 && b.value.code !== 3) {
        const legacy = await io.run("launchctl", ["remove", r.label]);
        if (!legacy.ok || legacy.value.code !== 0) return err(`launchctl bootout ${r.label} exited ${b.value.code}: ${b.value.stderr.trim()}`);
      }
      return ok(`unloaded launchd job ${r.label}`);
    }
    case "launchd-file":
    case "starter": {
      const x = io.remove(r.path);
      return x.ok ? ok(`removed ${r.path}`) : x;
    }
    case "systemd-unit": {
      const d = await io.run("systemctl", ["--user", "disable", "--now", r.unit]);
      if (!d.ok) return d;
      return d.value.code === 0 ? ok(`disabled systemd unit ${r.unit}`) : err(`systemctl disable ${r.unit}: ${d.value.stderr.trim()}`);
    }
    case "scheduled-task": {
      const e = await io.run("schtasks", ["/End", "/TN", r.name]);
      if (!e.ok) return e;
      const d = await runOk(io, "schtasks", ["/Delete", "/F", "/TN", r.name]);
      return d.ok ? ok(`deleted scheduled task ${r.name}`) : d;
    }
    case "screen": {
      const q = await io.run("screen", ["-S", r.name, "-X", "quit"]);
      if (!q.ok) return q;
      return q.value.code === 0 ? ok(`quit screen ${r.name}`) : err(`screen -S ${r.name} -X quit: ${(q.value.stderr || q.value.stdout).trim()}`);
    }
    case "process": {
      if (!io.alive(r.pid)) return ok(`process ${r.pid} already gone`);
      if (io.platform === "win32") {
        // the whole tree: a child left behind keeps the old state's log files open, and the folder cannot be removed
        // (2026-12-05 in CI: EBUSY on beacon-supervisor.err after its bash was stopped alone)
        await io.run("taskkill", ["/PID", String(r.pid), "/T", "/F"]);
        for (let i = 0; i < 10 && io.alive(r.pid); i++) await io.sleep(500);
        return io.alive(r.pid) ? err(`process ${r.pid} survived taskkill /T /F`) : ok(`stopped process ${r.pid} and its children`);
      }
      const k = io.kill(r.pid);
      if (!k.ok) return k;
      for (let i = 0; i < 10 && io.alive(r.pid); i++) await io.sleep(500);
      if (io.alive(r.pid)) {
        const force = await io.run("kill", ["-9", String(r.pid)]);
        if (!force.ok || io.alive(r.pid)) return err(`process ${r.pid} survived TERM and KILL`);
      }
      return ok(`stopped process ${r.pid}`);
    }
    case "crontab": {
      const cur = await runOk(io, "crontab", ["-l"]);
      if (!cur.ok) return cur;
      const kept = cur.value.split("\n").filter((l) => l.trim() !== r.line);
      const w = await io.run("crontab", ["-"], { input: kept.join("\n").replace(/\n*$/, "\n") });
      if (!w.ok) return w;
      return w.value.code === 0 ? ok(`removed crontab line: ${r.line}`) : err(`crontab -: ${w.value.stderr.trim()}`);
    }
    case "state-dir": {
      const mk = io.mkdirp(archiveDir);
      if (!mk.ok) return mk;
      const file = join(archiveDir, `old-system-${stamp}.tar.gz`);
      // the archive is for a person to look at if something was lost; the core never reads it
      const t = await io.run("tar", ["-czf", file, "-C", join(r.path, ".."), basename(r.path)], { timeoutMs: 600_000 });
      if (!t.ok) return t;
      if (t.value.code !== 0) return err(`could not archive ${r.path} (${t.value.stderr.trim()}); left in place`);
      // Windows frees a stopped process's files a moment after it exits
      let x = io.remove(r.path);
      if (!x.ok && io.platform === "win32" && /EBUSY|EPERM/.test(x.error)) await stopOrphanSleeps(io);
      for (let i = 0; i < 10 && !x.ok && /EBUSY|EPERM/.test(x.error); i++) {
        await io.sleep(1000);
        x = io.remove(r.path);
      }
      return x.ok ? ok(`archived ${r.path} to ${file} and removed it`) : x;
    }
  }
}

/**
 * Git-Bash `sleep` processes whose parent is gone. The old daemons' loops slept between passes; a sleep that was
 * already orphaned when the cutover began is linked to nothing, yet holds the old logs open through inherited handles
 * for up to 5 minutes (2026-12-05 in CI on Windows: EPERM on automerge.log). Nothing waits on an orphaned sleep, so
 * stopping one is always safe.
 */
async function stopOrphanSleeps(io: Io): Promise<void> {
  const procs = await io.processes();
  if (!procs.ok) return;
  for (const p of procs.value)
    if (/[\\/]usr[\\/]bin[\\/]sleep\.exe"?(\s|$)/i.test(p.command) && !io.alive(p.ppid)) await io.run("taskkill", ["/PID", String(p.pid), "/F"]);
}

export async function cutover(io: Io, o: { apply: boolean; archiveDir: string }): Promise<Result<CutoverReport>> {
  const scan = await findRemnants(io);
  if (!scan.ok) return err(`cannot scan for the old system, so nothing was changed: ${scan.error}`);
  const items = [...scan.value].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  const report: CutoverReport = { planned: items.map(describe), done: [], failed: [], left: [] };
  if (!o.apply) return ok(report);
  const stamp = new Date(io.now()).toISOString().slice(0, 10);
  const run = async (r: Remnant) => {
    const x = await remove(io, r, o.archiveDir, stamp);
    if (x.ok) report.done.push(x.value);
    else report.failed.push(`${describe(r)}: ${x.error}`);
  };
  // An old process's children hold the old state's logs open through inherited handles, and on Windows a child whose
  // parent is stopped is not stopped with it (2026-12-05 in CI: orphaned Git-Bash sleep.exe kept automerge.log open, so
  // the folder could not be removed). So every descendant counts, found while its parent is still alive, and an old
  // supervisor's new child (started between the scan and its own stop) is found by the rounds below.
  const tree = new Set<number>();
  const widen = async (procs: ProcessInfo[]) => {
    for (const p of await oldSystemProcesses(io, procs)) tree.add(p.pid);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of procs) if (!tree.has(p.pid) && tree.has(p.ppid)) grew = !!tree.add(p.pid);
    }
    return procs.filter((p) => tree.has(p.pid));
  };
  const first = await io.processes();
  const firstTree = first.ok ? await widen(first.value) : [];
  for (const r of items.filter((i) => i.kind !== "state-dir")) await run(r);
  const listed = new Set(items.flatMap((i) => (i.kind === "process" ? [i.pid] : [])));
  for (const p of firstTree) if (!listed.has(p.pid) && io.alive(p.pid)) await run({ kind: "process", pid: p.pid, command: p.command });
  for (let round = 0; round < 5; round++) {
    const procs = await io.processes();
    if (!procs.ok) break;
    const more = (await widen(procs.value)).filter((p) => io.alive(p.pid));
    if (!more.length) break;
    for (const p of more) await run({ kind: "process", pid: p.pid, command: p.command });
  }
  for (const r of items.filter((i) => i.kind === "state-dir")) await run(r);
  const again = await findRemnants(io);
  if (!again.ok) return err(`removal ran, but the re-scan failed, so the machine is not known to be clean: ${again.error}`);
  report.left = again.value.map(describe);
  return ok(report);
}
