// People's decisions for a hive, read from its config repo (spec section 4, ADR 0002). They are held in memory for a
// minute and never written to the hub's database. The hub validates only the fields it uses; any file that is missing
// where it must exist, unreadable or invalid makes the whole read a failure, never defaults.
import type { Parsed } from "../../shared/core/protocol.js";
import type { HiveGitHub } from "./github.js";

export interface AccountDecision {
  /** lower runs first; null: after every numbered account */
  succession: number | null;
  paused: boolean;
}

export interface HiveDecisions {
  name: string;
  release: string;
  ntfyTopic: string | null;
  projects: { repo: string; paused: boolean }[];
  /** lowercased login -> its accounts/<login>.json; a member without a file gets the defaults */
  accounts: Record<string, AccountDecision>;
}

export const DEFAULT_ACCOUNT: AccountDecision = { succession: null, paused: false };
export const DECISIONS_TTL_MS = 60_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function json(file: string, text: string): Parsed<unknown> {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (e) {
    return { ok: false, error: `${file}: not valid JSON (${e instanceof Error ? e.message : String(e)})` };
  }
}

export function parseHive(raw: unknown): Parsed<Pick<HiveDecisions, "name" | "release" | "ntfyTopic">> {
  if (!isObj(raw)) return { ok: false, error: "hive.json: must be a JSON object" };
  const bad: string[] = [];
  if (typeof raw.name !== "string" || !raw.name) bad.push("name must be a non-empty string");
  if (typeof raw.release !== "string" || !/^v\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/.test(raw.release)) bad.push("release must be a release tag like v2.0.0");
  const topic = raw.ntfyTopic ?? null;
  if (topic !== null && (typeof topic !== "string" || !topic)) bad.push("ntfyTopic must be a string or null");
  if (bad.length) return { ok: false, error: `hive.json: ${bad.join("; ")}` };
  return { ok: true, value: { name: raw.name as string, release: raw.release as string, ntfyTopic: topic as string | null } };
}

export function parseProjects(raw: unknown): Parsed<HiveDecisions["projects"]> {
  if (!Array.isArray(raw)) return { ok: false, error: "projects.json: must be a JSON list" };
  const bad: string[] = [];
  const out: HiveDecisions["projects"] = [];
  raw.forEach((p, i) => {
    if (!isObj(p) || typeof p.repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(p.repo)) return void bad.push(`[${i}].repo must be owner/name`);
    if (p.paused !== undefined && typeof p.paused !== "boolean") return void bad.push(`[${i}].paused must be true or false`);
    out.push({ repo: p.repo, paused: p.paused === true });
  });
  return bad.length ? { ok: false, error: `projects.json: ${bad.join("; ")}` } : { ok: true, value: out };
}

export function parseAccount(login: string, raw: unknown): Parsed<AccountDecision> {
  const file = `accounts/${login}.json`;
  if (!isObj(raw)) return { ok: false, error: `${file}: must be a JSON object` };
  const bad: string[] = [];
  const s = raw.succession ?? null;
  if (s !== null && (typeof s !== "number" || !Number.isFinite(s) || s < 0)) bad.push("succession must be a number ≥ 0 or null");
  if (raw.paused !== undefined && typeof raw.paused !== "boolean") bad.push("paused must be true or false");
  if (bad.length) return { ok: false, error: `${file}: ${bad.join("; ")}` };
  return { ok: true, value: { succession: s as number | null, paused: raw.paused === true } };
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
