#!/usr/bin/env node
// `hive <command>` (spec module 7).
//   hive daemon [--once] [--coexist-with-old-system]   the per-machine daemon (the boot entry runs this)
//   hive check                                          gather facts and run every check once; changes nothing
//   hive status                                         the daemon's last tick: what is not passing, then the rest
//   hive boot install|remove|show                       the boot entry for this release
//   hive cutover [--apply]                              list (or, with --apply, remove) every remnant of the old system
//   hive install [<owner/config-repo>] [--release <tag>] [--account <login>] [--claude-config-dir <dir>] [--keep-old-system]
//                                                      set up this machine: cutover, release, machine.json, boot entry
//   hive create <owner/name> [--fly-app <name>] [--fly-org <org>] [--release <tag>] [--account <login>] [--dry-run]
//                                                      exit 0 done, 1 failed, 2 paused for your own Fly secrets (set them, re-run)
//                                                      a new hive: private config repo + the hub on your own Fly account
//   hive join [<owner/config-repo>] [--account <login>] list the hives this login can see, or join one
//   hive token [<login>] [--forget]                    a year-long Claude sign-in for the account, kept on this machine only (#426)
//   hive version
//   hive upgrade [<tag>]                               install a release (default: the hives' pin) and switch to it
//   hive merger <hive> <repo> <login>                  (a daemon child) the merger for one project
//   hive session <hive> <login>                        (a daemon child) the account's Claude session runner
//   hive pass-done <hive> <login>                      (run by a session) this pass worked
//   hive msg send <ASK|ANSWER|CLAIM|RELEASE|INFO> ... | hive msg inbox
//                                                      (run by a session) the hive's agent channel (channel.ts, #383)
//   hive claim <ticket> [--take-over] | release [<ticket>] | available [--all] | board [--all] [--brief] | watch [<ticket>] | file ...
//                                                      a member's human claims (claim.ts, epic #488): build a ticket yourself
//   hive decisions [--project P] [--item <n>] [--json] | decide <n> --project P (--yes | --option <i> | --answer-file F | --approve | --deny)
//                                                      the project's Decisions panel from a member's terminal (decide.ts, #564)
//   hive settled search <words…> | show <ref> | add … | import <file.json> | backfill --out <file.json>
//                                                      the hive's settled decisions log from a terminal or a session (settled.ts, #565)
//   hive memory add (--text T | --text-file F) --by L --source URL|chat [--replaces-file F] | remove --line-file F
//                                                      change the hive's team memory, written by the hub (memory.ts, #596)
//   hive decide-confirm                                (run by the member plugin's PreToolUse hook) asks the member before a `hive decide` runs
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectBoot, installBoot, removeBoot, toolPath, type BootTarget } from "./boot.js";
import { gatherFacts } from "./checks/gather.js";
import { runChecks } from "./checks/rules.js";
import type { CheckResult } from "./checks/types.js";
import { loadMachine } from "./config/load.js";
import { RESTART_CODE, runDaemon, type TickStatus } from "./daemon.js";
import { realIo } from "./io/real.js";
import { readJson, runOk } from "./io/types.js";
import { paths } from "./paths.js";
import type { Live } from "./resolve.js";
import { GhAs } from "./io/ghas.js";
import { MERGE_PASS_MS, mergePass, mergerLauncher, passLogLine, stillTriagemaster } from "./merge.js";
import { keepAwakeLauncher, linuxInhibitError } from "./awake.js";
import { loadHive as loadHiveConfig } from "./config/load.js";
import { fetchProject } from "./tracker.js";
import { markDone, readSession, runSessionLoop, sessionCurrent, sessionFiles, sessionLauncher } from "./session.js";
import { cutover } from "./cutover.js";
import { Asker } from "./ask.js";
import { CHANNEL_FLUSH_MS, msgCommand } from "./channel.js";
import { claimCommand } from "./claim.js";
import { decideCommand } from "./decide.js";
import { decideConfirm } from "./decideconfirm.js";
import { settledCommand } from "./settled.js";
import { memoryCommand } from "./memory.js";
import { memberHook } from "./memberhook.js";
import { ACTIVITY_FLUSH_MS, HubLink, wsConnect } from "./hublink.js";
import { atlasReport, findAtlas } from "./atlas.js";
import { maybeUpgrade, pinOf, upgradeNow } from "./release.js";
import { ensureMemberPlugin } from "./memberplugin.js";
import { readChildren } from "./supervise.js";
import { writeLogLine } from "./daemonlog.js";
import { loadHive, syncConfig } from "./config/load.js";
import { servedHives } from "./resolve.js";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { install, joinHive, listHives } from "./install.js";
import { err, ok, type Result } from "./result.js";
import { create } from "./create.js";
import { hasToken, saysYes, tokenCommandRun, tokenLogin } from "./token.js";
import { forgetToken, tokenCommand } from "./io/tokenstore.js";
import type { MachineAccount } from "./shared/config.js";

const io = realIo();
const p = paths(io.home);
// a boot manager starts the daemon with a bare PATH; gh, git and claude must still be found (boot.ts toolPath)
process.env.PATH = toolPath(io.home, process.execPath, process.env.PATH ?? "", process.platform);
const cli = fileURLToPath(import.meta.url);
/** the file behind any link: run through ~/.claude-hive/current, this is the release's own cli.js */
const realCli = (() => {
  try {
    return realpathSync(cli);
  } catch {
    return resolvePath(cli);
  }
})();
const inRelease = realCli.startsWith(p.releases + sep);
/** a release boots through the `current` link, so an upgrade only moves the link (release.ts); a dev build boots itself */
const bootTarget: BootTarget = { node: process.execPath, cli: inRelease ? join(p.current, "core", "dist", "cli.js") : cli, logFile: p.daemonLog, path: process.env.PATH };

/** any session pass running now: an upgrade waits for them (release.ts) */
function passesRunning(): boolean {
  return readChildren(io, p).some((c) => {
    if (c.kind !== "session" || !c.spec?.hive || !c.spec.account) return false;
    const st = readSession(io, sessionFiles(p, c.spec.hive, c.spec.account));
    return st.passStartedAt !== null && (st.last === null || st.last.endedAt < st.passStartedAt);
  });
}

/** on Windows nothing restarts a daemon that exits, so the old one starts the new one before it goes */
function restartOnWindows(): void {
  if (io.platform !== "win32") return;
  const next = join(p.current, "core", "dist", "cli.js");
  const s = io.spawn(process.execPath, [next, "daemon", "--after", String(io.pid)], { logFile: p.daemonLog });
  log(s.ok ? `started the new daemon (pid ${s.value.pid})` : `could not start the new daemon: ${s.error}`);
}

async function release(): Promise<string> {
  const rel = realCli.split(sep);
  const i = rel.lastIndexOf("releases");
  if (i > 0 && rel[i - 1] === ".claude-hive" && rel[i + 1]) return rel[i + 1]!;
  const sha = await runOk(io, "git", ["-C", dirname(cli), "rev-parse", "--short", "HEAD"]);
  return `dev@${sha.ok ? sha.value.trim() : "unknown"}`;
}

function log(line: string) {
  writeLogLine(`${new Date(io.now()).toISOString()} ${line}\n`, {
    append: (text) => {
      mkdirSync(p.logs, { recursive: true });
      appendFileSync(join(p.logs, "daemon.log"), text);
    },
    write: (text) => process.stdout.write(text),
    isTTY: process.stdout.isTTY === true,
  });
}

function render(results: CheckResult[]): string {
  const order = { FAIL: 0, UNKNOWN: 1, PASS: 2 } as const;
  return [...results]
    .sort((a, b) => order[a.status] - order[b.status] || a.id.localeCompare(b.id))
    .map((r) => `${r.status.padEnd(7)} ${r.id.padEnd(4)} ${r.scope.padEnd(40)} ${r.detail}`)
    .join("\n");
}

/** `--name value` from args, or null */
function flag(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1]! : null;
}

/** args that are not flags or flag values */
function positional(args: string[], valued: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (valued.includes(args[i]!)) i++;
    else if (!args[i]!.startsWith("--")) out.push(args[i]!);
  }
  return out;
}

/** one line from the person at the terminal; input that ends first counts as no */
async function askLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ended = new Promise<string>((resolve) => rl.once("close", () => resolve("n")));
  try {
    return await Promise.race([rl.question(question), ended]);
  } finally {
    rl.close();
  }
}

/** the long-lived sign-in step of install and join: only with a person at the terminal (it opens a browser) */
function tokenStep(): ((login: string) => Promise<Result<void>>) | undefined {
  if (!process.stdin.isTTY) return undefined;
  return async (login) => {
    if (!saysYes(await askLine(`Save a long-lived Claude sign-in for ${login}? [Y/n] `))) return err("you chose not to save one now");
    const m = loadMachine(io, p);
    const a = m.ok ? m.value.accounts.find((x) => x.login === login) : undefined;
    if (!a) return err(m.ok ? `${login} is not an account on this machine` : m.error);
    return tokenCommandRun(io, p, a, (l) => console.log(l));
  };
}

/** --account, or the machine's active gh login */
async function loginFrom(args: string[]): Promise<string | null> {
  const named = flag(args, "--account");
  if (named) return named;
  const r = await new GhAs(io).api(null, "user", "--jq", ".login");
  if (!r.ok) {
    console.log(`no gh login on this machine (${r.error}): run \`gh auth login -s workflow\` first`);
    return null;
  }
  return r.value.trim();
}

/** the machine's active gh login: what `hive token` signs in when no login is named */
async function activeGh(): Promise<Result<string>> {
  const r = await new GhAs(io).api(null, "user", "--jq", ".login");
  return r.ok ? ok(r.value.trim()) : err(`no gh login on this machine (${r.error}): run \`gh auth login -s workflow\` first`);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "install": {
      const login = await loginFrom(rest);
      if (!login) return 1;
      const hive = positional(rest, ["--release", "--account", "--claude-config-dir"])[0] ?? null;
      const current: BootTarget = { node: process.execPath, cli: join(p.current, "core", "dist", "cli.js"), logFile: p.daemonLog, path: process.env.PATH };
      const r = await install(io, p, new GhAs(io), {
        login,
        claudeConfigDir: flag(rest, "--claude-config-dir") ?? "~/.claude",
        hive,
        tag: flag(rest, "--release"),
        node: process.execPath,
        keepOldSystem: rest.includes("--keep-old-system"),
        newId: randomUUID,
        boot: () => installBoot(io, current),
        token: tokenStep(),
        say: (l) => console.log(l),
      });
      if (!r.ok) {
        console.log(`FAILED: ${r.error}`);
        return 1;
      }
      console.log("done. `hive status` shows what the daemon sees.");
      return 0;
    }
    case "create": {
      const valued = ["--account", "--fly-app", "--fly-org", "--release"];
      const noValue = valued.find((f) => rest.includes(f) && flag(rest, f) === null);
      if (noValue) {
        console.log(`${noValue} needs a value`);
        return 1;
      }
      const hive = positional(rest, valued)[0];
      if (!hive) {
        console.log("usage: hive create <owner/name> [--fly-app <name>] [--fly-org <org>] [--release <vX.Y.Z>] [--account <login>] [--dry-run]\n  exit codes: 0 done, 1 failed, 2 paused (set the hub's GitHub secrets on Fly, then run the same command again)");
        return 1;
      }
      const login = await loginFrom(rest);
      if (!login) return 1;
      const r = await create(io, new GhAs(io), {
        login,
        hive,
        flyApp: flag(rest, "--fly-app"),
        flyOrg: flag(rest, "--fly-org"),
        dryRun: rest.includes("--dry-run"),
        repoRoot: resolvePath(dirname(realCli), "..", ".."),
        release: flag(rest, "--release"),
        // the new hive builds with Atlas only when its creator's Claude Code has it (#550)
        atlas: (() => {
          const a = findAtlas(io, flag(rest, "--claude-config-dir") ?? "~/.claude");
          return a.ok && a.value !== null;
        })(),
        say: (l) => console.log(l),
      });
      if (!r.ok) {
        if ("paused" in r) {
          console.log(`PAUSED: ${r.error}`);
          return 2;
        }
        console.log(`FAILED: ${r.error}`);
        return 1;
      }
      return 0;
    }
    case "join": {
      const login = await loginFrom(rest);
      if (!login) return 1;
      const hive = positional(rest, ["--account", "--claude-config-dir"])[0];
      if (!hive) {
        const l = await listHives(new GhAs(io), login);
        if (!l.ok) {
          console.log(l.error);
          return 1;
        }
        console.log(l.value.length ? `hives ${login} can join:\n  ${l.value.join("\n  ")}\nrun \`hive join <one of them>\`` : `${login} can see no hive. Ask a member to add ${login} as a collaborator on the hive's config repo.`);
        return 0;
      }
      const r = await joinHive(io, p, new GhAs(io), { login, claudeConfigDir: flag(rest, "--claude-config-dir") ?? "~/.claude", hive, newId: randomUUID });
      console.log(r.ok ? `${login} joined ${r.value.name} (${hive}); the daemon picks it up on its next tick` : `FAILED: ${r.error}`);
      if (r.ok && !hasToken(io, p, login)) {
        const step = tokenStep();
        if (step) {
          const t = await step(login);
          if (!t.ok) console.log(`no long-lived sign-in yet (${t.error}). Run \`${tokenCommand(login)}\` when you can.`);
        } else console.log(`run \`${tokenCommand(login)}\` once to make its Claude sign-in last a year.`);
      }
      return r.ok ? 0 : 1;
    }
    case "token": {
      const who = await tokenLogin(rest, activeGh);
      if (!who.ok) {
        console.log(who.error);
        return 1;
      }
      const login = who.value;
      const m = loadMachine(io, p);
      if (!m.ok) {
        console.log(m.error);
        return 1;
      }
      const a: MachineAccount | undefined = m.value.accounts.find((x) => x.login.toLowerCase() === login.toLowerCase());
      if (!a) {
        console.log(`${login} is not an account on this machine (${m.value.accounts.map((x) => x.login).join(", ") || "none"}): run \`hive join\` or \`hive install\` first`);
        return 1;
      }
      if (rest.includes("--forget")) {
        const f = await forgetToken(io, p, a.login);
        console.log(f.ok ? `${a.login}: long-lived sign-in removed from this machine. It stays valid at Anthropic until you revoke it in Claude settings.` : `FAILED: ${f.error}`);
        return f.ok ? 0 : 1;
      }
      if (!process.stdin.isTTY) {
        console.log("hive token signs in through a browser: run it in a terminal");
        return 1;
      }
      const r = await tokenCommandRun(io, p, a, (l) => console.log(l));
      if (!r.ok) console.log(`FAILED: ${r.error}`);
      return r.ok ? 0 : 1;
    }
    case "daemon": {
      // a daemon started by the one it replaces waits for that one to exit and free the lock
      const after = rest.indexOf("--after");
      if (after >= 0) {
        const pid = Number(rest[after + 1]);
        for (let i = 0; i < 120 && Number.isInteger(pid) && io.alive(pid); i++) await io.sleep(1000);
      }
      const link = new HubLink(io, p, new GhAs(io), await wsConnect());
      // the site's chat is answered here when this machine holds the TM (#376); cliCmd lets it read the channel inbox (#422)
      link.setAsker(new Asker(io, p, new GhAs(io), { pluginDir: join(dirname(dirname(cli)), "plugin"), isTm: (h, l) => link.isTm(h, l), cliCmd: [process.execPath, cli], log }));
      // the agent channel's outbox goes out every few seconds, not once a tick (channel.ts, #383)
      const flush = setInterval(() => link.flushOutbox(), CHANNEL_FLUSH_MS);
      // what the machine is doing goes to the hub when it changed, at most every 15 s (activity.ts, #423)
      const activity = setInterval(() => link.flushActivity(), ACTIVITY_FLUSH_MS);
      const code = await runDaemon(io, p, {
        release: await release(),
        bootTarget,
        launchers: [mergerLauncher(process.execPath, cli), sessionLauncher(process.execPath, cli), keepAwakeLauncher(io.platform, process.pid, io.platform !== "linux" || (await linuxInhibitError(io)) === null)],
        coexist: rest.includes("--coexist-with-old-system"),
        once: rest.includes("--once"),
        log,
        hub: link,
        drill: { gh: new GhAs(io), passesRunning, hub: link },
        live: async (h) => link.live(h),
        report: async (s) => link.report(s),
        fire: async (f) => link.fire(f),
        fireClear: async (f) => link.fire(f, true),
        startup: async () => ensureMemberPlugin(io, p, dirname(dirname(cli)), await release()),
        upgrade: async (configs) => {
          const m = loadMachine(io, p);
          return maybeUpgrade(io, p, { release: await release(), configs, machineId: m.ok ? m.value.machineId : null, node: process.execPath, passesRunning });
        },
      });
      clearInterval(flush);
      clearInterval(activity);
      link.closeAll();
      if (code === RESTART_CODE) {
        restartOnWindows();
        return 0;
      }
      return code;
    }
    case "upgrade": {
      let target = rest[0] ?? null;
      if (!target) {
        const m = loadMachine(io, p);
        if (!m.ok) {
          console.log(m.error);
          return 1;
        }
        const configs = new Map([...servedHives(m.value).keys()].map((h) => [h, loadHive(io, p, h)] as const));
        for (const h of configs.keys()) await syncConfig(io, p, h);
        for (const h of configs.keys()) configs.set(h, loadHive(io, p, h));
        const pin = pinOf(configs, m.value.machineId);
        if (!pin.ok || !pin.value) {
          console.log(pin.ok ? "no hive on this machine pins a release; name one: hive upgrade <tag>" : pin.error);
          return 1;
        }
        target = pin.value;
      }
      const u = await upgradeNow(io, p, { target, since: io.now(), attemptedAt: null, lastError: null }, process.execPath);
      console.log(u.problem ?? u.action);
      const mach = loadMachine(io, p);
      if (mach.ok) for (const l of atlasReport(io, p, mach.value.accounts)) console.log(l);
      if (!u.restart) return 1;
      // the running daemon still runs the old code: stop it, and its boot entry (or, on Windows, we) start the new one
      const held = readJson<number>(io, p.daemonPid);
      if (held.ok && typeof held.value === "number" && io.alive(held.value)) {
        const k = io.kill(held.value);
        console.log(k.ok ? `stopped the old daemon (pid ${held.value})` : `could not stop the old daemon: ${k.error}`);
        if (io.platform === "win32") restartOnWindows();
      }
      return 0;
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
          if (!entry) {
            log(`merger ${repo}: no longer a project of ${hive}; exiting`);
            return 0;
          }
          // silent otherwise: the daemon stops this merger, and check P02 says why when it cannot
          if (!stillTriagemaster(io, p, hive, login)) {
            await new Promise((res) => setTimeout(res, MERGE_PASS_MS));
            continue;
          }
          const gh = new GhAs(io);
          const snap = await fetchProject(gh, login, repo);
          const r = await mergePass(io, p, gh, { hive, repo, account: login, method: entry.mergeMethod, prs: snap.ok ? { ok: true, value: snap.value.prs } : snap, still: () => stillTriagemaster(io, p, hive, login) });
          const line = passLogLine(repo, r);
          if (line) log(line);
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
        current: () => sessionCurrent(io, p, hive, login),
      });
      return 0;
    }
    case "pass-done": {
      const [hive, login] = rest;
      if (!hive || !login) return 1;
      const r = markDone(io, p, hive, login);
      return r.ok ? 0 : 1;
    }
    case "msg":
      return msgCommand(io, p, rest, { env: process.env, say: (line) => console.log(line) });
    case "member-hook": {
      // the member plugin's session-start hook (#496): the session's folder arrives as JSON on stdin; it never fails a session
      let cwd = process.cwd();
      try {
        if (process.stdin.isTTY) throw new Error("no hook input");
        const raw = readFileSync(0, "utf8");
        const c = (JSON.parse(raw) as { cwd?: unknown }).cwd;
        if (typeof c === "string" && c) cwd = c;
      } catch {
        // no stdin or not JSON: the process's own folder
      }
      return memberHook(io, p, { cwd, env: process.env, say: (line) => console.log(line) });
    }
    case "claim":
    case "release":
    case "available":
    case "board":
    case "fires":
    case "watch":
    case "file":
      return claimCommand(io, p, cmd, rest, { say: (line) => console.log(line), cwd: process.cwd() });
    case "decisions":
    case "decide":
      return decideCommand(io, p, cmd, rest, { say: (line) => console.log(line), cwd: process.cwd(), env: process.env });
    case "settled":
      return settledCommand(io, p, rest, { say: (line) => console.log(line), cwd: process.cwd(), env: process.env });
    case "memory":
      return memoryCommand(io, p, rest, { say: (line) => console.log(line), cwd: process.cwd() });
    case "decide-confirm": {
      // the member plugin's PreToolUse hook (#564): the tool call arrives as JSON on stdin; the answer, if any, goes to stdout
      let raw = "";
      try {
        if (!process.stdin.isTTY) raw = readFileSync(0, "utf8");
      } catch {
        // no stdin: handled as malformed input
      }
      const out = await decideConfirm(io, p, raw, process.env);
      if (out) console.log(out);
      return 0;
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
      console.log("usage: hive install [<hive>] | create <owner/name> | join [<hive>] | daemon [--once] [--coexist-with-old-system] | check | status | boot install|remove|show | upgrade [<tag>] | token [<login>] [--forget] | cutover [--apply] | msg send|inbox | claim|release|available|board|fires|watch|file | decisions|decide | settled search|show|add|import|backfill | memory add|remove | member-hook | version");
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
