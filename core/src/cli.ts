#!/usr/bin/env node
// `hive <command>` (spec module 7).
//   hive daemon [--once] [--coexist-with-old-system]   the per-machine daemon (the boot entry runs this)
//   hive check                                          gather facts and run every check once; changes nothing
//   hive status                                         the daemon's last tick: what is not passing, then the rest
//   hive boot install|remove|show                       the boot entry for this release
//   hive cutover [--apply]                              list (or, with --apply, remove) every remnant of the old system
//   hive version
//   hive merger <hive> <repo> <login>                  (a daemon child) the merger for one project
//   hive session <hive> <login>                        (a daemon child) the account's Claude session runner
//   hive pass-done <hive> <login>                      (run by a session) this pass worked
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectBoot, installBoot, removeBoot, type BootTarget } from "./boot.js";
import { gatherFacts } from "./checks/gather.js";
import { runChecks } from "./checks/rules.js";
import type { CheckResult } from "./checks/types.js";
import { loadMachine } from "./config/load.js";
import { runDaemon, type TickStatus } from "./daemon.js";
import { realIo } from "./io/real.js";
import { readJson, runOk } from "./io/types.js";
import { paths } from "./paths.js";
import type { Live } from "./resolve.js";
import { GhAs } from "./io/ghas.js";
import { MERGE_PASS_MS, mergePass, mergerLauncher } from "./merge.js";
import { loadHive as loadHiveConfig } from "./config/load.js";
import { fetchProject } from "./tracker.js";
import { markDone, runSessionLoop, sessionLauncher } from "./session.js";
import { cutover } from "./cutover.js";
import { HubLink, wsConnect } from "./hublink.js";

const io = realIo();
const p = paths(io.home);
const cli = fileURLToPath(import.meta.url);
const bootTarget: BootTarget = { node: process.execPath, cli, logFile: p.daemonLog };

async function release(): Promise<string> {
  const rel = resolvePath(cli).split(sep);
  const i = rel.lastIndexOf("releases");
  if (i > 0 && rel[i - 1] === ".claude-hive" && rel[i + 1]) return rel[i + 1]!;
  const sha = await runOk(io, "git", ["-C", dirname(cli), "rev-parse", "--short", "HEAD"]);
  return `dev@${sha.ok ? sha.value.trim() : "unknown"}`;
}

function log(line: string) {
  const text = `${new Date(io.now()).toISOString()} ${line}\n`;
  process.stdout.write(text);
  try {
    mkdirSync(p.logs, { recursive: true });
    appendFileSync(join(p.logs, "daemon.log"), text);
  } catch {
    // stdout above already carries the line; the boot entry captures stdout to the same file
  }
}

function render(results: CheckResult[]): string {
  const order = { FAIL: 0, UNKNOWN: 1, PASS: 2 } as const;
  return [...results]
    .sort((a, b) => order[a.status] - order[b.status] || a.id.localeCompare(b.id))
    .map((r) => `${r.status.padEnd(7)} ${r.id.padEnd(4)} ${r.scope.padEnd(40)} ${r.detail}`)
    .join("\n");
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "daemon": {
      const link = new HubLink(io, p, new GhAs(io), await wsConnect());
      const code = await runDaemon(io, p, {
        release: await release(),
        bootTarget,
        launchers: [mergerLauncher(process.execPath, cli), sessionLauncher(process.execPath, cli)],
        coexist: rest.includes("--coexist-with-old-system"),
        once: rest.includes("--once"),
        log,
        hub: link,
        live: async (h) => link.live(h),
        report: async (s) => link.report(s),
        fire: async (f) => link.fire(f),
      });
      link.closeAll();
      return code;
    }
    case "check": {
      const facts = await gatherFacts(io, p, loadMachine(io, p), await release(), bootTarget);
      const results = runChecks(facts);
      console.log(render(results));
      return results.some((r) => r.status !== "PASS") ? 2 : 0;
    }
    case "status": {
      const s = readJson<TickStatus>(io, p.status);
      if (!s.ok) {
        console.log(`no status yet (${s.error}): is the daemon running?`);
        return 2;
      }
      const ageS = Math.round((io.now() - s.value.at) / 1000);
      for (const f of s.value.undelivered ?? []) console.log(`UNDELIVERED FIRE since ${new Date(f.raisedAt ?? f.since).toISOString()}  ${f.scope}: ${f.text}  (${f.lastError})`);
      console.log(`last tick ${ageS}s ago, release ${s.value.release}${ageS > 180 ? "  ← STALE: the daemon is not ticking" : ""}`);
      console.log(render(s.value.results));
      return ageS > 180 || s.value.results.some((r) => r.status !== "PASS") ? 2 : 0;
    }
    case "boot": {
      const sub = rest[0];
      if (sub === "install") {
        const r = await installBoot(io, bootTarget);
        console.log(r.ok ? `installed: ${r.value}` : `failed: ${r.error}`);
        return r.ok ? 0 : 1;
      }
      if (sub === "remove") {
        const r = await removeBoot(io);
        console.log(r.ok ? "removed" : `failed: ${r.error}`);
        return r.ok ? 0 : 1;
      }
      const r = await inspectBoot(io);
      if (!r.ok) {
        console.log(`could not read boot entries: ${r.error}`);
        return 1;
      }
      console.log(r.value.length ? r.value.map((e) => `${e.active ? "active  " : "inactive"} ${e.where}\n         ${e.command}`).join("\n") : "no boot entry");
      return 0;
    }
    case "merger": {
      const [hive, repo, login] = rest;
      if (!hive || !repo || !login) {
        console.log("usage: hive merger <hive> <repo> <login>");
        return 1;
      }
      for (;;) {
        const cfg = loadHiveConfig(io, p, hive);
        if (!cfg.ok) log(`merger ${repo}: config unreadable, no pass: ${cfg.error}`);
        else {
          const entry = cfg.value.projects.find((x) => x.repo === repo);
          if (!entry || entry.paused) {
            log(`merger ${repo}: no longer an unpaused project of ${hive}; exiting`);
            return 0;
          }
          const gh = new GhAs(io);
          const snap = await fetchProject(gh, login, repo);
          const r = await mergePass(io, p, gh, { hive, repo, account: login, method: entry.mergeMethod, prs: snap.ok ? { ok: true, value: snap.value.prs } : snap });
          log(`merger ${repo}: merged [${r.merged.join(", ")}] asked [${r.asked.join(", ")}] skipped ${r.skipped.length}${r.errors.length ? ` errors: ${r.errors.join(" | ")}` : ""}`);
        }
        await new Promise((res) => setTimeout(res, MERGE_PASS_MS));
      }
    }
    case "session": {
      const [hive, login] = rest;
      const m = loadMachine(io, p);
      const acct = m.ok ? m.value.accounts.find((a) => a.login === login) : undefined;
      if (!hive || !login || !acct) {
        console.log(m.ok ? "usage: hive session <hive> <login> (an account in machine.json)" : m.error);
        return 1;
      }
      await runSessionLoop(io, p, {
        hive,
        login,
        cwd: p.hive(hive),
        claudeConfigDir: acct.claudeConfigDir,
        pluginDir: join(dirname(dirname(cli)), "plugin"),
        cliCmd: [process.execPath, cli],
        gh: new GhAs(io),
        log,
        current: () => {
          const cfg = loadHiveConfig(io, p, hive);
          if (!cfg.ok) return { hive: null, live: null, why: `config unreadable: ${cfg.error}` };
          if (cfg.value.accounts[login]?.paused) return { hive: cfg.value, live: null, why: "account paused" };
          const live = readJson<Live>(io, p.live(hive));
          if (!live.ok) return { hive: cfg.value, live: null, why: "no live state from the hub" };
          return { hive: cfg.value, live: live.value, why: null };
        },
      });
      return 0;
    }
    case "pass-done": {
      const [hive, login] = rest;
      if (!hive || !login) return 1;
      const r = markDone(io, p, hive, login);
      return r.ok ? 0 : 1;
    }
    case "cutover": {
      const apply = rest.includes("--apply");
      const r = await cutover(io, { apply, archiveDir: p.root });
      if (!r.ok) {
        console.log(`FAILED: ${r.error}`);
        return 1;
      }
      const x = r.value;
      if (!apply) {
        console.log(x.planned.length ? `would remove ${x.planned.length} remnant(s) of the old system:\n  ${x.planned.join("\n  ")}\nrun \`hive cutover --apply\` to do it` : "no remnants of the old system");
        return x.planned.length ? 2 : 0;
      }
      for (const d of x.done) console.log(`done    ${d}`);
      for (const f of x.failed) console.log(`FAILED  ${f}`);
      if (x.left.length) {
        console.log(`NOT CLEAN: ${x.left.length} remnant(s) still found:\n  ${x.left.join("\n  ")}`);
        return 1;
      }
      console.log("clean: no remnant of the old system is left on this machine");
      return 0;
    }
    case "version":
      console.log(await release());
      return 0;
    default:
      console.log("usage: hive daemon [--once] [--coexist-with-old-system] | check | status | boot install|remove|show | version");
      return cmd ? 1 : 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
