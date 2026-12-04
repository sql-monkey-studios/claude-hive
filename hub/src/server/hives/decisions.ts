// People's decisions for a hive, read from its config repo (spec section 4, ADR 0002). They are held in memory for a
// minute and never written to the hub's database. The files are validated by the same rules as the core's
// config/schema.ts (#327: the hub also writes them); any file that is missing where it must exist, unreadable or
// invalid makes the whole read a failure, never defaults.
import type { Parsed } from "../../shared/core/protocol.js";
import type { HiveGitHub } from "./github.js";

export interface AccountDecision {
  /** lower runs first; null: after every numbered account */
  succession: number | null;
  paused: boolean;
  maxWorkers: number | null;
  limits: Record<string, number>;
}

export interface ProjectDecision {
  repo: string;
  paused: boolean;
  ticketMaker: "full" | "suggestions" | "off";
  rules: Record<string, string>;
}

/** the config repo's files, validated by the same rules as core/src/config/schema.ts */
export interface HiveDecisions {
  name: string;
  hubUrl: string;
  release: string;
  autoUpgrade: boolean;
  ntfyTopic: string | null;
  /** in priority order */
  projects: ProjectDecision[];
  /** lowercased login -> its accounts/<login>.json; a member without a file gets the defaults */
  accounts: Record<string, AccountDecision>;
}

export type HiveSettingsDecision = Pick<HiveDecisions, "name" | "hubUrl" | "release" | "autoUpgrade" | "ntfyTopic">;

export const DEFAULT_ACCOUNT: AccountDecision = { succession: null, paused: false, maxWorkers: null, limits: {} };
export const DECISIONS_TTL_MS = 60_000;
export const RELEASE_RE = /^v\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/;
export const PROJECT_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function json(file: string, text: string): Parsed<unknown> {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (e) {
    return { ok: false, error: `${file}: not valid JSON (${e instanceof Error ? e.message : String(e)})` };
  }
}

/** every problem in one file, each with the path to the bad field (core's Checker, same wording) */
class Checker {
  problems: string[] = [];
  constructor(private file: string) {}
  bad(path: string, want: string, got: unknown): void {
    this.problems.push(`${this.file}: ${path} must be ${want} (got ${JSON.stringify(got) ?? "nothing"})`);
  }
  str(o: Obj, k: string, path: string, re?: RegExp): string {
    const v = o[k];
    if (typeof v !== "string" || v === "" || (re && !re.test(v))) {
      this.bad(`${path}${k}`, re ? `a string matching ${re}` : "a non-empty string", v);
      return "";
    }
    return v;
  }
  bool(o: Obj, k: string, path: string, dflt: boolean): boolean {
    const v = o[k];
    if (v === undefined) return dflt;
    if (typeof v !== "boolean") {
      this.bad(`${path}${k}`, "true or false", v);
      return dflt;
    }
    return v;
  }
  numOrNull(o: Obj, k: string, path: string): number | null {
    const v = o[k];
    if (v === undefined || v === null) return null;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      this.bad(`${path}${k}`, "a number ≥ 0 or null", v);
      return null;
    }
    return v;
  }
  done<T>(value: T): Parsed<T> {
    return this.problems.length ? { ok: false, error: this.problems.join("; ") } : { ok: true, value };
  }
}

export function parseHive(raw: unknown): Parsed<HiveSettingsDecision> {
  const c = new Checker("hive.json");
  if (!isObj(raw)) return { ok: false, error: "hive.json: must be a JSON object" };
  const name = c.str(raw, "name", "");
  const hubUrl = c.str(raw, "hubUrl", "", /^https?:\/\/\S+$/);
  const release = c.str(raw, "release", "", RELEASE_RE);
  const autoUpgrade = c.bool(raw, "autoUpgrade", "", false);
  let ntfyTopic: string | null = null;
  if (raw.ntfyTopic !== undefined && raw.ntfyTopic !== null) {
    if (typeof raw.ntfyTopic !== "string" || raw.ntfyTopic === "") c.bad("ntfyTopic", "a string or null", raw.ntfyTopic);
    else ntfyTopic = raw.ntfyTopic;
  }
  return c.done({ name, hubUrl, release, autoUpgrade, ntfyTopic });
}

export function parseProjects(raw: unknown): Parsed<ProjectDecision[]> {
  const c = new Checker("projects.json");
  if (!Array.isArray(raw)) return { ok: false, error: "projects.json: must be a JSON list" };
  const list: ProjectDecision[] = [];
  raw.forEach((p, i) => {
    const at = `[${i}].`;
    if (!isObj(p)) return c.bad(`[${i}]`, "an object", p);
    const repo = c.str(p, "repo", at, PROJECT_RE);
    if (list.some((x) => x.repo.toLowerCase() === repo.toLowerCase())) c.bad(`${at}repo`, "listed once", repo);
    const paused = c.bool(p, "paused", at, false);
    const tm = p.ticketMaker ?? "suggestions";
    if (tm !== "full" && tm !== "suggestions" && tm !== "off") c.bad(`${at}ticketMaker`, '"full", "suggestions" or "off"', tm);
    const rules: Record<string, string> = {};
    if (p.rules !== undefined) {
      if (!isObj(p.rules)) c.bad(`${at}rules`, "an object of strings", p.rules);
      else
        for (const [k, v] of Object.entries(p.rules)) {
          if (typeof v !== "string") c.bad(`${at}rules.${k}`, "a string", v);
          else rules[k] = v;
        }
    }
    list.push({ repo, paused, ticketMaker: tm as ProjectDecision["ticketMaker"], rules });
  });
  return c.done(list);
}

export function parseAccount(login: string, raw: unknown): Parsed<AccountDecision> {
  const c = new Checker(`accounts/${login}.json`);
  if (!isObj(raw)) return { ok: false, error: `accounts/${login}.json: must be a JSON object` };
  const succession = c.numOrNull(raw, "succession", "");
  const paused = c.bool(raw, "paused", "", false);
  const maxWorkers = c.numOrNull(raw, "maxWorkers", "");
  const limits: Record<string, number> = {};
  if (raw.limits !== undefined) {
    if (!isObj(raw.limits)) c.bad("limits", "an object of numbers", raw.limits);
    else
      for (const [k, v] of Object.entries(raw.limits)) {
        if (typeof v !== "number" || !Number.isFinite(v)) c.bad(`limits.${k}`, "a number", v);
        else limits[k] = v;
      }
  }
  return c.done({ succession, paused, maxWorkers, limits });
}

/** read and validate every file the hub needs from a config repo */
export async function readDecisions(gh: Pick<HiveGitHub, "file" | "dir">, hive: string): Promise<Parsed<HiveDecisions>> {
  const need = async (path: string): Promise<Parsed<unknown>> => {
    const f = await gh.file(hive, path);
    if (!f.ok) return f;
    if (f.value === null) return { ok: false, error: `${hive}: ${path} does not exist` };
    return json(path, f.value);
  };
  const h = await need("hive.json");
  if (!h.ok) return h;
  const settings = parseHive(h.value);
  if (!settings.ok) return settings;
  const p = await need("projects.json");
  if (!p.ok) return p;
  const projects = parseProjects(p.value);
  if (!projects.ok) return projects;
  // no accounts/ directory is a hive whose members all take the defaults; a listing GitHub refuses is a failure
  const names = await gh.dir(hive, "accounts");
  if (!names.ok) return names;
  const accounts: Record<string, AccountDecision> = {};
  for (const name of names.value ?? []) {
    const m = /^([A-Za-z0-9-]+)\.json$/.exec(name);
    if (!m) continue;
    const login = m[1]!;
    const raw = await need(`accounts/${name}`);
    if (!raw.ok) return raw;
    const a = parseAccount(login, raw.value);
    if (!a.ok) return a;
    accounts[login.toLowerCase()] = a.value;
  }
  return { ok: true, value: { ...settings.value, projects: projects.value, accounts } };
}

/**
 * The decisions of each hive, re-read at most once a minute. When a read fails the last good decisions stay in use and
 * the failure is returned with them, so callers can act on the last known state and still report the failure.
 */
export class Decisions {
  private cache = new Map<string, { at: number; good: HiveDecisions | null; error: string | null }>();
  private inflight = new Map<string, Promise<void>>();

  constructor(
    private read: (hive: string) => Promise<Parsed<HiveDecisions>>,
    private now: () => number = Date.now,
    private ttlMs = DECISIONS_TTL_MS,
  ) {}

  /** forget the cached read so the next get reads GitHub (after the hub commits to the config repo) */
  invalidate(hive: string): void {
    const c = this.cache.get(hive.toLowerCase());
    if (c) c.at = -Infinity;
  }

  async get(hive: string): Promise<{ decisions: HiveDecisions | null; error: string | null }> {
    const key = hive.toLowerCase();
    const hit = this.cache.get(key);
    if (!hit || this.now() - hit.at >= this.ttlMs) {
      let p = this.inflight.get(key);
      if (!p) {
        p = this.read(hive)
          .then((r) => {
            const prev = this.cache.get(key);
            this.cache.set(key, r.ok ? { at: this.now(), good: r.value, error: null } : { at: this.now(), good: prev?.good ?? null, error: r.error });
          })
          .finally(() => this.inflight.delete(key));
        this.inflight.set(key, p);
      }
      await p;
    }
    const c = this.cache.get(key)!;
    return { decisions: c.good, error: c.error };
  }
}
