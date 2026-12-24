// People's decisions for a hive, read from its config repo (spec section 4, ADR 0002). They are held in memory for a
// minute and never written to the hub's database. The files are validated by the core's own parsers
// (core/src/shared/config.ts, generated into hub/src/shared/core/ by scripts/sync-core.mjs), so the hub and every
// machine accept exactly the same files; any file that is missing where it must exist, unreadable or invalid makes the
// whole read a failure, never defaults.
import {
  REPO_RE,
  parseAccount as coreParseAccount,
  parseHiveSettings,
  parseProjects as coreParseProjects,
  type AccountSettings,
  type HiveSettings,
  type Parsed,
  type ProjectEntry,
} from "../../shared/core/config.js";
import type { HiveGitHub } from "./github.js";

export type AccountDecision = AccountSettings;
export type ProjectDecision = ProjectEntry;
export type HiveSettingsDecision = HiveSettings;

/** the config repo's files, as the core reads them */
export interface HiveDecisions extends HiveSettings {
  /** in priority order */
  projects: ProjectDecision[];
  /** lowercased login -> its accounts/<login>.json; a member without a file gets the defaults */
  accounts: Record<string, AccountDecision>;
}

export const DEFAULT_ACCOUNT: AccountDecision = { succession: null, paused: false, maxWorkers: null, limits: {}, plan: "pro" };
export const DECISIONS_TTL_MS = 60_000;
export { RELEASE_RE } from "../../shared/types.js";
export const PROJECT_RE = REPO_RE;

export function json(file: string, text: string): Parsed<unknown> {
  try {
    // a leading byte-order mark (Windows PowerShell writes one) is not an error: it stopped the whole hive, 2026-12-07
    return { ok: true, value: JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown };
  } catch (e) {
    return { ok: false, error: `${file}: not valid JSON (${e instanceof Error ? e.message : String(e)})` };
  }
}

export const parseHive = (raw: unknown): Parsed<HiveSettingsDecision> => parseHiveSettings(raw);
export const parseProjects = (raw: unknown): Parsed<ProjectDecision[]> => coreParseProjects(raw);
export const parseAccount = (login: string, raw: unknown): Parsed<AccountDecision> => coreParseAccount(login, raw);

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
  /** the read a get may join; it resolves to false when an invalidate dropped it, and its result then counts for nothing */
  private inflight = new Map<string, Promise<boolean>>();

  constructor(
    private read: (hive: string) => Promise<Parsed<HiveDecisions>>,
    private now: () => number = Date.now,
    private ttlMs = DECISIONS_TTL_MS,
  ) {}

  /**
   * forget the cached read so the next get reads GitHub (after the hub writes to the config repo). A read already in
   * flight may have missed the commit, so it is dropped too (#677).
   */
  invalidate(hive: string): void {
    const key = hive.toLowerCase();
    const c = this.cache.get(key);
    if (c) c.at = -Infinity;
    this.inflight.delete(key);
  }

  async get(hive: string): Promise<{ decisions: HiveDecisions | null; error: string | null }> {
    const key = hive.toLowerCase();
    const hit = this.cache.get(key);
    if (!hit || this.now() - hit.at >= this.ttlMs) {
      const counted = await (this.inflight.get(key) ?? this.start(hive, key));
      // a dropped read answers nobody, not even those who asked before the commit: they take the read that replaced it
      if (!counted) return this.get(hive);
    }
    const c = this.cache.get(key)!;
    return { decisions: c.good, error: c.error };
  }

  private start(hive: string, key: string): Promise<boolean> {
    const p: Promise<boolean> = this.read(hive)
      .then((r) => {
        if (this.inflight.get(key) !== p) return false;
        const prev = this.cache.get(key);
        this.cache.set(key, r.ok ? { at: this.now(), good: r.value, error: null } : { at: this.now(), good: prev?.good ?? null, error: r.error });
        return true;
      })
      .finally(() => {
        if (this.inflight.get(key) === p) this.inflight.delete(key);
      });
    this.inflight.set(key, p);
    return p;
  }
}
