// Collect the facts the checks judge. All the I/O for checks happens here; rules.ts stays pure.
import { inspectBoot, type BootTarget } from "../boot.js";
import { loadHive, readConfigSync } from "../config/load.js";
import { releaseFor, type HiveConfig, type MachineConfig } from "../shared/config.js";
import { checkoutState, git, type CheckoutState } from "../io/git.js";
import { readUpgradeState } from "../release.js";
import { readThrottle } from "../throttle.js";
import { readJson, type Io } from "../io/types.js";
import type { Paths } from "../paths.js";
import { scanRemnants } from "../remnants.js";
import { awakeFact } from "../awake.js";
import { servedHives, type Live } from "../resolve.js";
import { workflowScopes } from "../shared/scopes.js";
import { GhAs } from "../io/ghas.js";
import { err, ok, type Result } from "../result.js";
import { readChildren } from "../supervise.js";
import { trackerFor } from "../tracker.js";
import { readMergerState, type PassResult } from "../merge.js";
import { readSession, sessionFiles } from "../session.js";
import { readUsage, signInEnds } from "../usage.js";
import { findAtlas } from "../atlas.js";
import { readAccess } from "../access.js";
import { installedMemberPlugin } from "../memberplugin.js";
import type { Facts, HiveFacts, ProjectFacts } from "./types.js";

/** where Claude Hive releases are tagged */
/**
 * a running daemon: node itself running `<…>/cli.js daemon`. A shell or tool whose command line merely mentions it
 * (`zsh -c "… node dist/cli.js daemon --once …"`, a grep) is not one (2026-12-04: a test run counted its own shell, M02).
 */
export const isDaemonCommand = (command: string) => /^("[^"]*node(\.exe)?"|\S*node(\.exe)?)\s+("[^"]*cli\.js"|\S*cli\.js)\s+daemon(\s|$)/i.test(command);

export const ATLAS_MANIFEST = ".atlas/manifest.json";
export const CLAUDE_HIVE_REPO = "sql-monkey-studios/claude-hive";

export function ghLoginsFrom(text: string): string[] {
  const logins = new Set<string>();
  for (const m of text.matchAll(/Logged in to \S+ (?:account|as) ([A-Za-z0-9-]+)/g)) if (m[1]) logins.add(m[1]);
  return [...logins];
}

/** the default branch's files and Atlas manifest, read from the checkout (no GitHub calls): P04, P05 */
async function defaultBranchFiles(io: Io, dir: string, checkout: Result<CheckoutState>): Promise<Pick<ProjectFacts, "files" | "atlas">> {
  if (!checkout.ok) return { files: checkout, atlas: checkout };
  const ref = `origin/${checkout.value.defaultBranch}`;
  const ls = await git(io, dir, "ls-tree", "-r", "--name-only", ref);
  if (!ls.ok) return { files: ls, atlas: ls };
  const files = ls.value.split("\n").map((x) => x.trim()).filter(Boolean);
  if (!files.includes(ATLAS_MANIFEST)) return { files: ok(files), atlas: ok(null) };
  const show = await git(io, dir, "show", `${ref}:${ATLAS_MANIFEST}`);
  return { files: ok(files), atlas: show };
}

/** PR number -> why the merger's last pass did not merge it: a skip, or an error it logged as `#<n>: …` (P07, #560) */
export function mergerSkips(last: PassResult | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of last?.errors ?? []) {
    const m = /^#(\d+): (.*)$/s.exec(e);
    if (m) out[m[1]!] = m[2]!;
  }
  for (const x of last?.skipped ?? []) out[String(x.pr)] = x.why;
  return out;
}

export async function gatherFacts(
  io: Io,
  p: Paths,
  machine: Result<MachineConfig>,
  release: string,
  bootTarget: BootTarget,
  configs?: Map<string, Result<HiveConfig>>,
  log?: (line: string) => void,
): Promise<Facts> {
  const gh = new GhAs(io);
  const [boot, procs, remnants, auth] = await Promise.all([inspectBoot(io), io.processes(), scanRemnants(io), io.run("gh", ["auth", "status"])]);
  const daemons: Result<number[]> = procs.ok ? ok(procs.value.filter((x) => isDaemonCommand(x.command)).map((x) => x.pid)) : procs;
  const pidFile = readJson<number>(io, p.daemonPid);
  const ghLogins: Result<string[]> = auth.ok ? ok(ghLoginsFrom(auth.value.stdout + auth.value.stderr)) : auth;

  const workflowScope = auth.ok ? workflowScopes(auth.value.stdout + auth.value.stderr) : {};

  const children = readChildren(io, p);
  const awake = await awakeFact(io, children);
  const hives: HiveFacts[] = [];
  if (machine.ok)
    for (const [id, accounts] of servedHives(machine.value)) {
      const config = configs?.get(id) ?? loadHive(io, p, id);
      const member: HiveFacts["member"] = {};
      for (const a of accounts) member[a] = await gh.visible(a, `repos/${id}`);
      const releaseTag = config.ok ? await gh.visible(accounts[0] ?? null, `repos/${CLAUDE_HIVE_REPO}/git/ref/tags/${releaseFor(config.value.settings, machine.value.machineId)}`) : null;
      const projects: ProjectFacts[] = [];
      const snap = config.ok ? await trackerFor(io, p, id, config.value.projects.map((x) => x.repo), accounts[0] ?? null, undefined, log) : null;
      if (config.ok)
        for (const proj of config.value.projects) {
          const push: ProjectFacts["push"] = {};
          for (const a of accounts) push[a] = await gh.visible(a, `repos/${proj.repo}`, ".permissions.push");
          const labelsRaw = await gh.api(accounts[0] ?? null, `repos/${proj.repo}/labels`, "--paginate", "--jq", ".[].name");
          const checkout = await checkoutState(io, p.project(id, proj.repo));
          const { files, atlas } = await defaultBranchFiles(io, p.project(id, proj.repo), checkout);
          projects.push({
            repo: proj.repo,
            checkout,
            files,
            atlas,
            labels: labelsRaw.ok ? ok(labelsRaw.value.split("\n").filter(Boolean)) : labelsRaw,
            push,
            mergerSkips: mergerSkips(readMergerState(io, p, id, proj.repo).last),
            tracker: snap?.projects[proj.repo] ?? err(`${proj.repo} missing from the tracker snapshot`),
          });
        }
      const live = readJson<Live>(io, p.live(id));
      const sessions: HiveFacts["sessions"] = {};
      for (const a of accounts) sessions[a] = readSession(io, sessionFiles(p, id, a));
      hives.push({ id, accounts, sync: readConfigSync(io, p, id), config, member, releaseTag, projects, live: live.ok ? live.value : null, sessions, access: readAccess(io, p, id) });
    }

  // one keychain read per account, in turn (the keychain may prompt)
  const signIn: Facts["signIn"] = {};
  if (machine.ok) for (const a of machine.value.accounts) signIn[a.login] = await signInEnds(io, p, a);

  const atlas: Facts["atlas"] = {};
  if (machine.ok) for (const a of machine.value.accounts) atlas[a.login] = findAtlas(io, a.claudeConfigDir, a.hives.map((h) => p.hive(h)));

  const memberPlugin: Facts["memberPlugin"] = {};
  if (machine.ok) for (const a of machine.value.accounts) memberPlugin[a.login] = installedMemberPlugin(io, a.claudeConfigDir);

  return {
    now: io.now(),
    machine,
    release,
    bootTarget,
    boot,
    daemons,
    daemonPid: pidFile.ok && typeof pidFile.value === "number" ? pidFile.value : null,
    remnants,
    ghLogins,
    workflowScope,
    children,
    aliveChildren: children.filter((c) => c.pid !== null && io.alive(c.pid)).map((c) => c.id),
    machineId: machine.ok ? machine.value.machineId : null,
    hives,
    awake,
    upgrade: readUpgradeState(io, p),
    throttle: readThrottle(io, p),
    usage: machine.ok ? Object.fromEntries(machine.value.accounts.map((a) => [a.login, readUsage(io, p, a.login)])) : {},
    signIn,
    atlas,
    memberPlugin,
  };
}
