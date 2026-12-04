// Collect the facts the checks judge. All the I/O for checks happens here; rules.ts stays pure.
import { inspectBoot, type BootTarget } from "../boot.js";
import { loadHive, readConfigSync } from "../config/load.js";
import type { HiveConfig, MachineConfig } from "../config/schema.js";
import { checkoutState } from "../io/git.js";
import { readJson, runOk, type Io } from "../io/types.js";
import type { Paths } from "../paths.js";
import { scanRemnants } from "../remnants.js";
import { servedHives } from "../resolve.js";
import { err, ok, type Result } from "../result.js";
import { readChildren } from "../supervise.js";
import type { Facts, HiveFacts, ProjectFacts } from "./types.js";

/** where Claude Hive releases are tagged */
export const CLAUDE_HIVE_REPO = "tkneeland/claude-hive";

/**
 * gh as a given account: uses that account's own token from this machine's gh login, for this one call. The token is
 * never written anywhere or logged.
 */
export class GhAs {
  private tokens = new Map<string, Result<string>>();
  constructor(private io: Io) {}
  private async token(login: string): Promise<Result<string>> {
    const have = this.tokens.get(login);
    if (have) return have;
    const t = await runOk(this.io, "gh", ["auth", "token", "--user", login]);
    const v: Result<string> = t.ok ? (t.value.trim() ? ok(t.value.trim()) : err(`gh has no token for ${login}`)) : err(`gh has no login for ${login}`);
    this.tokens.set(login, v);
    return v;
  }
  async api(login: string | null, ...args: string[]): Promise<Result<string>> {
    let env: Record<string, string> | undefined;
    if (login) {
      const t = await this.token(login);
      if (!t.ok) return t;
      env = { GH_TOKEN: t.value };
    }
    const r = await this.io.run("gh", ["api", ...args], { env });
    if (!r.ok) return r;
    if (r.value.code !== 0) return err((r.value.stderr || r.value.stdout).trim().split("\n").pop() || `gh api exited ${r.value.code}`);
    return ok(r.value.stdout);
  }
  /** true/false for "does this exist / can I see it"; a 404 is false, any other failure is an error */
  async visible(login: string | null, path: string, jq?: string): Promise<Result<boolean>> {
    const r = await this.api(login, path, ...(jq ? ["--jq", jq] : []));
    if (r.ok) return ok(jq ? r.value.trim() === "true" : true);
    return /HTTP 404|Not Found/i.test(r.error) ? ok(false) : r;
  }
}

export function ghLoginsFrom(text: string): string[] {
  const logins = new Set<string>();
  for (const m of text.matchAll(/Logged in to \S+ (?:account|as) ([A-Za-z0-9-]+)/g)) if (m[1]) logins.add(m[1]);
  return [...logins];
}

export async function gatherFacts(
  io: Io,
  p: Paths,
  machine: Result<MachineConfig>,
  release: string,
  bootTarget: BootTarget,
  configs?: Map<string, Result<HiveConfig>>,
): Promise<Facts> {
  const gh = new GhAs(io);
  const [boot, procs, remnants, auth] = await Promise.all([inspectBoot(io), io.processes(), scanRemnants(io), io.run("gh", ["auth", "status"])]);
  const daemons: Result<number[]> = procs.ok
    ? ok(procs.value.filter((x) => /cli\.js daemon(\s|$)/.test(x.command) && !/\bgrep\b/.test(x.command)).map((x) => x.pid))
    : procs;
  const pidFile = readJson<number>(io, p.daemonPid);
  const ghLogins: Result<string[]> = auth.ok ? ok(ghLoginsFrom(auth.value.stdout + auth.value.stderr)) : auth;

  const hives: HiveFacts[] = [];
  if (machine.ok)
    for (const [id, accounts] of servedHives(machine.value)) {
      const config = configs?.get(id) ?? loadHive(io, p, id);
      const member: HiveFacts["member"] = {};
      for (const a of accounts) member[a] = await gh.visible(a, `repos/${id}`);
      const releaseTag = config.ok ? await gh.visible(accounts[0] ?? null, `repos/${CLAUDE_HIVE_REPO}/git/ref/tags/${config.value.settings.release}`) : null;
      const projects: ProjectFacts[] = [];
      if (config.ok)
        for (const proj of config.value.projects) {
          const push: ProjectFacts["push"] = {};
          for (const a of accounts) push[a] = await gh.visible(a, `repos/${proj.repo}`, ".permissions.push");
          const labelsRaw = await gh.api(accounts[0] ?? null, `repos/${proj.repo}/labels`, "--paginate", "--jq", ".[].name");
          projects.push({
            repo: proj.repo,
            checkout: await checkoutState(io, p.project(id, proj.repo)),
            labels: labelsRaw.ok ? ok(labelsRaw.value.split("\n").filter(Boolean)) : labelsRaw,
            push,
          });
        }
      hives.push({ id, accounts, sync: readConfigSync(io, p, id), config, member, releaseTag, projects });
    }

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
    children: readChildren(io, p),
    hives,
  };
}
