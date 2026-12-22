// The newest model of each family, found by asking Anthropic, never written down by hand. The hive's settings name a
// family (haiku, sonnet, opus), never a version, and a family must mean its newest release. Claude Code's own aliases
// can lag a release (Sonnet 5.6 shipped while `sonnet` still meant 5.5), so the daemon lists the models with an
// account's own sign-in at most every NEWEST_REFRESH_MS, keeps the newest id per family in cache/models.json, and:
//   - every hive run passes them to claude as --settings env (newestModelArgs), which beats any settings.json pin;
//   - each account's Claude config dir gets them in its settings.json env (syncUserSettings), so the person's own
//     Claude Code sessions on the machine use the newest models too.
// A machine that has never read the list passes nothing extra and runs on Claude Code's aliases.
import { join } from "node:path";
import { expandHome, readJson, stripBom, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import type { MachineAccount } from "./shared/config.js";
import { err, ok, type Result } from "./result.js";
import { getToken } from "./io/tokenstore.js";
import { accessToken, readCredentials } from "./usage.js";

export const MODELS_URL = "https://api.anthropic.com/v1/models?limit=1000";
/** how often the list is read; a release reaches every machine within this */
export const NEWEST_REFRESH_MS = 6 * 60 * 60_000;
/** how soon a failed read is tried again */
export const NEWEST_RETRY_MS = 15 * 60_000;
/** the families an alias names, each with the Claude Code variable that says which model the alias means */
export const FAMILIES = ["haiku", "sonnet", "opus", "fable"] as const;
export type Family = (typeof FAMILIES)[number];
export const familyEnv = (f: Family) => `ANTHROPIC_DEFAULT_${f.toUpperCase()}_MODEL`;

export interface NewestFile {
  version: 1;
  attemptedAt: number;
  /** the newest model id per family from the last good read; empty until one */
  newest: Partial<Record<Family, string>>;
  /** why the last attempt failed; null when it worked */
  error: string | null;
}

export const newestFile = (p: Paths) => join(p.cache, "models.json");

/** the newest id per family in a Models API answer: the latest created_at among ids named claude-<family>-<numbers> */
export function newestFrom(body: string): Result<Partial<Record<Family, string>>> {
  let data: unknown;
  try {
    data = (JSON.parse(body) as { data?: unknown }).data;
  } catch {
    return err("the models list is not JSON");
  }
  if (!Array.isArray(data)) return err("the models list has no data");
  const best: Partial<Record<Family, { id: string; at: number }>> = {};
  for (const m of data as { id?: unknown; created_at?: unknown }[]) {
    if (typeof m?.id !== "string" || typeof m.created_at !== "string") continue;
    const at = Date.parse(m.created_at);
    if (!Number.isFinite(at)) continue;
    for (const f of FAMILIES) {
      if (!new RegExp(`^claude-${f}(-[0-9]+)+$`).test(m.id)) continue;
      const b = best[f];
      if (!b || at > b.at) best[f] = { id: m.id, at };
    }
  }
  const out: Partial<Record<Family, string>> = {};
  for (const f of FAMILIES) if (best[f]) out[f] = best[f]!.id;
  return Object.keys(out).length ? ok(out) : err("the models list names no haiku, sonnet, opus or fable model");
}

export function readNewest(io: Io, p: Paths): NewestFile | null {
  const r = readJson<NewestFile>(io, newestFile(p));
  return r.ok && typeof r.value === "object" && r.value !== null && r.value.version === 1 ? r.value : null;
}

/** the env that makes each family alias mean its newest model; empty when the list has never been read */
export function newestEnv(io: Io, p: Paths): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [f, id] of Object.entries(readNewest(io, p)?.newest ?? {})) env[familyEnv(f as Family)] = id;
  return env;
}

/** the claude arguments for newestEnv: --settings, because a settings.json env pin beats the environment but not --settings */
export function newestModelArgs(io: Io, p: Paths): string[] {
  const env = newestEnv(io, p);
  return Object.keys(env).length ? ["--settings", JSON.stringify({ env })] : [];
}

async function listModels(io: Io, token: string): Promise<Result<Partial<Record<Family, string>>>> {
  const res = await io.http(MODELS_URL, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "anthropic-version": "2023-06-01" },
    timeoutMs: 20_000,
  });
  if (!res.ok) return err(`unreachable: ${res.error.split(token).join("[token]")}`);
  if (res.value.status !== 200) return err(`HTTP ${res.value.status}`);
  return newestFrom(res.value.body);
}

/**
 * Read the newest models when the last attempt is NEWEST_REFRESH_MS old (NEWEST_RETRY_MS after a failed one), with the
 * first account whose sign-in works (its normal login, else its long-lived token). A failure keeps the last good list and
 * records why; a family a new list leaves out keeps its last id.
 */
export async function refreshNewest(io: Io, p: Paths, accounts: MachineAccount[], everyMs = NEWEST_REFRESH_MS): Promise<Result<NewestFile & { attempted: boolean }>> {
  const prev = readNewest(io, p);
  const now = io.now();
  const wait = prev?.error ? Math.min(NEWEST_RETRY_MS, everyMs) : everyMs;
  if (prev && now - prev.attemptedAt < wait && now >= prev.attemptedAt) return ok({ ...prev, attempted: false });
  const why: string[] = [];
  let found: Partial<Record<Family, string>> | null = null;
  for (const a of accounts) {
    const creds = await readCredentials(io, a);
    const login = creds.ok ? accessToken(creds.value, now) : creds;
    const tokens: string[] = [];
    if (login.ok) tokens.push(login.value);
    else why.push(`${a.login}: ${login.error}`);
    const long = await getToken(io, p, a.login);
    if (long.ok && long.value) tokens.push(long.value);
    for (const t of tokens) {
      const r = await listModels(io, t);
      if (r.ok) {
        found = r.value;
        break;
      }
      why.push(`${a.login}: ${r.error}`);
    }
    if (found) break;
  }
  const file: NewestFile = { version: 1, attemptedAt: now, newest: { ...prev?.newest, ...found }, error: found ? null : `cannot list the models: ${why.join("; ") || "no account"}` };
  const m = io.mkdirp(p.cache);
  if (!m.ok) return err(`models: ${m.error}`);
  const w = writeJson(io, newestFile(p), file);
  return w.ok ? ok({ ...file, attempted: true }) : err(`models: cannot write the list: ${w.error}`);
}

/**
 * Put the newest models into an account's Claude Code settings.json env, so the person's own sessions on this machine
 * use them too. Only the family variables change and only when they differ; every other setting is kept. A settings
 * file that is not JSON is left alone and said, and so is one set to Bedrock or Vertex, whose model ids differ. Returns
 * what changed (empty when nothing did).
 */
export function syncUserSettings(io: Io, p: Paths, a: MachineAccount): Result<string[]> {
  const env = newestEnv(io, p);
  if (!Object.keys(env).length) return ok([]);
  const file = join(expandHome(io, a.claudeConfigDir), "settings.json");
  let settings: Record<string, unknown> = {};
  if (io.exists(file)) {
    const r = io.readFile(file);
    if (!r.ok) return err(`cannot read ${file}: ${r.error}`);
    try {
      const v = JSON.parse(stripBom(r.value)) as unknown;
      if (typeof v !== "object" || v === null || Array.isArray(v)) return err(`${file} is not a JSON object; left alone`);
      settings = v as Record<string, unknown>;
    } catch {
      return err(`${file} is not valid JSON; left alone`);
    }
  }
  const cur = typeof settings.env === "object" && settings.env !== null && !Array.isArray(settings.env) ? (settings.env as Record<string, unknown>) : {};
  if (cur.CLAUDE_CODE_USE_BEDROCK || cur.CLAUDE_CODE_USE_VERTEX) return ok([]);
  const changed = Object.entries(env).filter(([k, v]) => cur[k] !== v);
  if (!changed.length) return ok([]);
  settings.env = { ...cur, ...env };
  const m = io.mkdirp(expandHome(io, a.claudeConfigDir));
  if (!m.ok) return err(m.error);
  const w = writeJson(io, file, settings);
  return w.ok ? ok(changed.map(([k, v]) => `${k}=${v}`)) : err(`cannot write ${file}: ${w.error}`);
}
