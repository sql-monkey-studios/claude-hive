// The member plugin's session-start hook (#496): in a member's own Claude Code session, inside a repo that is a project of a
// hive this machine serves, print at most BRIEF_LINES lines: the member's own PRs that need action first, then what is in
// development and who holds it (`hive board --brief`). Cached for 5 minutes. When the hub cannot be reached it says so rather
// than print nothing, because a missing list is not an empty one. Outside a hive project, in a hive's own session, or where
// Claude Hive is not installed it prints nothing at all: a hook must never get in the way of a session.
import { join } from "node:path";
import { claimCommand, repoOfRemote } from "./claim.js";
import { GhAs } from "./io/ghas.js";
import { loadHive, loadMachine } from "./config/load.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { servedHives } from "./resolve.js";

export const HOOK_CACHE_MS = 5 * 60_000;
export const BRIEF_LINES = 10;

interface CacheEntry {
  at: number;
  lines: string[];
}
type Cache = Record<string, CacheEntry>;

export interface MemberHookOptions {
  /** the session's folder */
  cwd: string;
  env: Record<string, string | undefined>;
  say: (line: string) => void;
}

const cachePath = (p: Paths) => join(p.cache, "member-hook.json");

/** the hive and project a folder belongs to, null when it is none (a hive's own folder and sessions never count) */
async function projectOf(io: Io, p: Paths, cwd: string): Promise<{ hive: string; project: string } | null> {
  const machine = loadMachine(io, p);
  if (!machine.ok) return null;
  const served = servedHives(machine.value);
  if (served.size === 0) return null;
  const r = await io.run("git", ["-C", cwd, "remote", "get-url", "origin"]);
  const repo = r.ok && r.value.code === 0 ? repoOfRemote(r.value.stdout) : null;
  if (!repo) return null;
  for (const hive of served.keys()) {
    const cfg = loadHive(io, p, hive);
    const project = cfg.ok ? cfg.value.projects.map((x) => x.repo).find((x) => x.toLowerCase() === repo.toLowerCase()) : undefined;
    if (project) return { hive, project };
  }
  return null;
}

const inside = (dir: string, root: string) => {
  const n = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return n(dir) === n(root) || n(dir).startsWith(n(root) + "/");
};

/** at most BRIEF_LINES lines, the last one saying how many were cut */
export function capLines(lines: string[]): string[] {
  if (lines.length <= BRIEF_LINES) return lines;
  return [...lines.slice(0, BRIEF_LINES - 1), `…and ${lines.length - (BRIEF_LINES - 1)} more: run \`hive board\``];
}

/** always 0: the hook's job is to inform, never to fail a session */
export async function memberHook(io: Io, p: Paths, o: MemberHookOptions): Promise<number> {
  if (o.env.HIVE_SESSION) return 0;
  if (inside(o.cwd, join(p.root, "hives"))) return 0;
  const where = await projectOf(io, p, o.cwd);
  if (!where) return 0;

  // the lines name the member's own PRs, so the cache is the member's: keyed by the gh login the commands will use
  const who = await new GhAs(io).api(null, "user", "--jq", ".login");
  const key = `${who.ok ? who.value.trim().toLowerCase() : ""}|${where.hive}|${where.project}`;
  const cache = readJson<Cache>(io, cachePath(p));
  const cached = cache.ok && cache.value ? cache.value[key] : undefined;
  if (cached && io.now() - cached.at >= 0 && io.now() - cached.at < HOOK_CACHE_MS) {
    for (const l of capLines(cached.lines)) o.say(l);
    return 0;
  }

  const lines: string[] = [];
  const code = await claimCommand(io, p, "board", ["--brief", "--hive", where.hive, "--project", where.project], { say: (l) => lines.push(l), cwd: o.cwd });
  if (code !== 0) {
    // never cached: the next session asks again
    const why = lines.join(" ").trim();
    o.say(/^hub unreachable/.test(why) ? why : `hub unreachable: the list of what is in development is missing, not empty (${why || "no answer"})`);
    return 0;
  }
  const next: Cache = { ...(cache.ok && cache.value ? cache.value : {}), [key]: { at: io.now(), lines: capLines(lines) } };
  io.mkdirp(p.cache);
  writeJson(io, cachePath(p), next);
  for (const l of capLines(lines)) o.say(l);
  return 0;
}
