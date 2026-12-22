// The usage snapshot per account (spec module 16, #333). The daemon is its main producer: every tick it calls
// refreshUsage for each account in machine.json, which reads Anthropic's OAuth usage endpoint with that account's own
// Claude Code login at most every USAGE_REFRESH_MS and writes cache/usage.<login>.json. The one other producer is
// writePeerUsage, which copies the hub's last report of the hive's other accounts into the same files. Everything else (pace, check
// A03, the hub report, the session prompt) reads that file. Lessons carried over from hive-usage.sh:
//  - the access token is read from the macOS keychain or <claudeConfigDir>/.credentials.json and is never printed,
//    logged or put on a command line: it goes only into the request's Authorization header;
//  - an expired login is never refreshed (refresh tokens rotate, so refreshing here would log Claude Code out); the
//    snapshot keeps its last good numbers, the error is recorded and A03 FAILs once they are 30 min old;
//  - resets_at comes as an ISO string with fractional seconds and an offset (hive-rate.sh), and a reset at the epoch
//    (1970) means no window has started yet.
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { CheckResult } from "./checks/types.js";
import type { HiveConfig, MachineAccount } from "./shared/config.js";
import { expandHome, readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { pace, paceLimits, readyCount, USAGE_STALE_MS, type Pace, type UsageRead } from "./pace.js";
import { err, ok, type Result } from "./result.js";
import { getToken, tokenCommand, tokenInStore, tokenMeta } from "./io/tokenstore.js";
import type { UsageSnapshot as ReportUsage } from "./shared/protocol.js";
import { readThrottle } from "./throttle.js";
import { readTracker, type TrackerSnapshot } from "./tracker.js";

export const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/** how often the daemon asks the endpoint; well inside USAGE_STALE_MS so one failed call does not make pace UNKNOWN */
export const USAGE_REFRESH_MS = 5 * 60_000;
/** a reset at or before this is the epoch placeholder: no window has started */
const NO_WINDOW_MS = 86_400_000;
/** a snapshot stamped further ahead than this is from a broken clock, not fresh */
export const USAGE_FUTURE_MS = 5 * 60_000;
/** a tracker snapshot older than this gives no ready count (null, never its old number) */
export const READY_FRESH_MS = 10 * 60_000;

export interface UsageWindow {
  /** percent of the window used, whole numbers (floored); null when the endpoint gave none */
  usedPct: number | null;
  /** epoch ms the window resets; null when no window has started */
  resetsAt: number | null;
}

export interface UsageSnapshot {
  /** epoch ms the numbers were read */
  at: number;
  fiveHour: UsageWindow;
  weekly: UsageWindow;
}

/** what cache/usage.<login>.json holds */
export interface UsageFile {
  version: 1;
  login: string;
  /** the last good snapshot; null until the first good read */
  snapshot: UsageSnapshot | null;
  attemptedAt: number;
  /** why the most recent attempt failed; null when it worked */
  error: string | null;
}

/** the login is lower-cased so the hub's spelling, the config's key and machine.json's login all name one file */
export const usageFile = (p: Paths, login: string) => join(p.cache, `usage.${login.toLowerCase()}.json`);

/**
 * The macOS keychain items Claude Code may keep this config dir's login under: with CLAUDE_CONFIG_DIR set it adds the
 * first 8 hex digits of the dir's sha256; the default ~/.claude login is also stored without a suffix.
 */
export function keychainServices(io: Io, claudeConfigDir: string): string[] {
  const dir = expandHome(io, claudeConfigDir);
  const hashed = `Claude Code-credentials-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`;
  return dir === join(io.home, ".claude") ? [hashed, "Claude Code-credentials"] : [hashed];
}

/** the raw credentials JSON of an account's Claude Code login, or why there is none */
export async function readCredentials(io: Io, a: MachineAccount): Promise<Result<string>> {
  const looked: string[] = [];
  if (io.platform === "darwin")
    for (const s of keychainServices(io, a.claudeConfigDir)) {
      const r = await io.run("security", ["find-generic-password", "-s", s, "-w"]);
      if (!r.ok) return err(`cannot read the keychain: ${r.error}`);
      if (r.value.code === 0 && r.value.stdout.trim()) return ok(r.value.stdout);
      // 44: no such item; anything else is the keychain refusing, which must not read as "not signed in"
      if (r.value.code !== 44) return err(`keychain item "${s}": security exited ${r.value.code}: ${r.value.stderr.trim().split("\n").pop() ?? ""}`);
      looked.push(`keychain "${s}"`);
    }
  const file = join(expandHome(io, a.claudeConfigDir), ".credentials.json");
  if (io.exists(file)) return io.readFile(file);
  looked.push(file);
  return err(`no Claude Code login for ${a.login} (looked in ${looked.join(", ")}): sign in with CLAUDE_CONFIG_DIR=${a.claudeConfigDir} claude`);
}

/** the access token from credentials JSON; an expired one is an error, never refreshed here */
export function accessToken(raw: string, now: number): Result<string> {
  let c: unknown;
  try {
    c = JSON.parse(raw);
  } catch {
    return err("the Claude Code credentials are not valid JSON");
  }
  const o = (c as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } } | null)?.claudeAiOauth;
  if (typeof o?.accessToken !== "string" || o.accessToken === "") return err("the Claude Code credentials have no OAuth access token");
  if (typeof o.expiresAt === "number" && o.expiresAt > 0 && o.expiresAt <= now)
    return err(`the Claude Code login expired at ${new Date(o.expiresAt).toISOString()}; a running Claude session refreshes it (the hive never does: refresh tokens rotate and would log Claude Code out)`);
  return ok(o.accessToken);
}

/** the largest epoch ms Date can hold; a bigger "time" would make toISOString throw inside the checks */
const MAX_DATE_MS = 8.64e15;

/** when an account's Claude sign-in ends, and whether that is its long-lived token (#426) or the normal login */
export interface SignIn {
  endsAt: number | null;
  longLived: boolean;
}

/**
 * When the account's Claude sign-in ends (check A07, #389, #426). A long-lived token stored on this machine (`hive token`)
 * is what sessions run with, so its estimated end (from its record; the keychain is not touched) is the sign-in's end.
 * Without one it is the normal login's refresh-token expiry (not the access token's, which renews every few hours),
 * read from the same login refreshUsage reads; null when the login records no such field, an error when it cannot be
 * read. Only the date leaves this function.
 */
export async function signInEnds(io: Io, p: Paths, a: MachineAccount): Promise<Result<SignIn>> {
  const meta = tokenMeta(io, p, a.login);
  if (!meta.ok) return err(meta.error);
  if (meta.value) {
    // the record alone could outlive a deleted or lost token: the store must still hold it
    const there = await tokenInStore(io, p, a.login);
    if (!there.ok) return err(there.error);
    if (!there.value) return err(`the long-lived token for ${a.login} is recorded but gone from the store: run \`${tokenCommand(a.login)}\``);
    return ok({ endsAt: meta.value.endsAt, longLived: true });
  }
  const creds = await readCredentials(io, a);
  if (!creds.ok) return err(creds.error);
  let c: unknown;
  try {
    c = JSON.parse(creds.value);
  } catch {
    return err("the Claude Code credentials are not valid JSON");
  }
  const v = (c as { claudeAiOauth?: { refreshTokenExpiresAt?: unknown } } | null)?.claudeAiOauth?.refreshTokenExpiresAt;
  if (v === undefined || v === null) return ok({ endsAt: null, longLived: false });
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > MAX_DATE_MS) return err(`the sign-in end in the Claude Code login is not a time (${typeof v})`);
  return ok({ endsAt: v, longLived: false });
}

/** one window of the endpoint's answer: utilization floored, resets_at (ISO with offset and fractions) to epoch ms */
function parseWindow(w: unknown, name: string): Result<UsageWindow> {
  if (w === undefined || w === null) return ok({ usedPct: null, resetsAt: null });
  if (typeof w !== "object") return err(`${name} is not an object`);
  const { utilization: u, resets_at: r } = w as { utilization?: unknown; resets_at?: unknown };
  if (u !== undefined && u !== null && (typeof u !== "number" || !Number.isFinite(u) || u < 0)) return err(`${name}.utilization is ${JSON.stringify(u)}`);
  let resetsAt: number | null = null;
  if (typeof r === "number" && Number.isFinite(r)) resetsAt = r < 1e12 ? r * 1000 : r;
  else if (typeof r === "string") {
    const t = Date.parse(r);
    if (Number.isNaN(t)) return err(`${name}.resets_at is not a time: ${JSON.stringify(r)}`);
    resetsAt = t;
  } else if (r !== undefined && r !== null) return err(`${name}.resets_at is ${JSON.stringify(r)}`);
  if (resetsAt !== null && resetsAt <= NO_WINDOW_MS) resetsAt = null;
  return ok({ usedPct: typeof u === "number" ? Math.floor(u) : null, resetsAt });
}

/** the usage endpoint's body as a snapshot taken at `at` */
export function parseUsageBody(body: string, at: number): Result<UsageSnapshot> {
  let j: unknown;
  try {
    j = JSON.parse(body);
  } catch {
    return err("the usage endpoint's answer is not JSON");
  }
  if (typeof j !== "object" || j === null || !("five_hour" in j || "seven_day" in j)) return err("the usage endpoint's answer has neither five_hour nor seven_day");
  const o = j as { five_hour?: unknown; seven_day?: unknown };
  const fiveHour = parseWindow(o.five_hour, "five_hour");
  if (!fiveHour.ok) return err(`unexpected usage answer: ${fiveHour.error}`);
  const weekly = parseWindow(o.seven_day, "seven_day");
  if (!weekly.ok) return err(`unexpected usage answer: ${weekly.error}`);
  return ok({ at, fiveHour: fiveHour.value, weekly: weekly.value });
}

const isWindow = (w: unknown): w is UsageWindow =>
  typeof w === "object" && w !== null && ["usedPct", "resetsAt"].every((k) => (w as Record<string, unknown>)[k] === null || typeof (w as Record<string, unknown>)[k] === "number");

/** the account's usage as pace and A03 see it: the last good snapshot (with the latest error), or why there is none */
export function readUsage(io: Io, p: Paths, login: string): UsageRead {
  const f = usageFile(p, login);
  if (!io.exists(f)) return { ok: false, why: "missing", error: `no usage snapshot yet (${f})` };
  const r = readJson<UsageFile>(io, f);
  if (!r.ok) return { ok: false, why: "unreadable", error: r.error };
  const v = r.value;
  if (typeof v !== "object" || v === null || v.version !== 1 || (v.error !== null && typeof v.error !== "string"))
    return { ok: false, why: "unreadable", error: `${f}: not a usage snapshot file` };
  if (v.snapshot === null) return { ok: false, why: "missing", error: `no good usage read yet${v.error ? `: ${v.error}` : ""}` };
  const s = v.snapshot;
  if (typeof s !== "object" || typeof s.at !== "number" || !isWindow(s.fiveHour) || !isWindow(s.weekly))
    return { ok: false, why: "unreadable", error: `${f}: the snapshot is malformed` };
  return { ok: true, snapshot: s, error: v.error };
}

function readFile(io: Io, p: Paths, login: string): UsageFile | null {
  const r = readJson<UsageFile>(io, usageFile(p, login));
  return r.ok && typeof r.value === "object" && r.value !== null && r.value.version === 1 ? r.value : null;
}

/** what refreshUsage left in the file, and whether this call read the endpoint (not stored) */
export type RefreshedUsage = UsageFile & { attempted: boolean };

/**
 * Refresh one account's snapshot when the last attempt is USAGE_REFRESH_MS old (the daemon is the only caller). A
 * failure keeps the last good snapshot and records why; the result is what the file now holds, or an error when it
 * could not be written.
 */
export async function refreshUsage(io: Io, p: Paths, a: MachineAccount, everyMs = USAGE_REFRESH_MS): Promise<Result<RefreshedUsage>> {
  const prev = readFile(io, p, a.login);
  const now = io.now();
  if (prev && now - prev.attemptedAt < everyMs && now >= prev.attemptedAt) return ok({ ...prev, attempted: false });
  const write = (snapshot: UsageSnapshot | null, error: string | null): Result<RefreshedUsage> => {
    const file: UsageFile = { version: 1, login: a.login, snapshot, attemptedAt: now, error };
    const w = io.mkdirp(p.cache);
    if (!w.ok) return err(`usage ${a.login}: ${w.error}`);
    const r = writeJson(io, usageFile(p, a.login), file);
    return r.ok ? ok({ ...file, attempted: true }) : err(`usage ${a.login}: cannot write the snapshot: ${r.error}`);
  };
  const keep = prev?.snapshot ?? null;
  // The normal login's usage endpoint first (free). Sessions that run on the long-lived token (#426) no longer refresh
  // that login, and the token itself is inference-only, so the usage endpoint refuses it. When the login cannot be used
  // and a long-lived token is stored, usage is read from the rate-limit headers of a one-token message sent with that
  // token (probeUsage): nothing needs a running session or a person.
  const creds = await readCredentials(io, a);
  const login: Result<string> = creds.ok ? accessToken(creds.value, now) : creds;
  const probe = async (why: string): Promise<Result<RefreshedUsage>> => {
    const long = await getToken(io, p, a.login);
    if (!long.ok) return write(keep, `${why}; the long-lived token cannot be read: ${long.error}`);
    if (long.value === null) return write(keep, why);
    const s = await probeUsage(io, long.value, now);
    return s.ok ? write(s.value, null) : write(keep, `${why}; reading usage with the long-lived token failed: ${s.error}${/refused/.test(s.error) ? ` (run \`${tokenCommand(a.login)}\`)` : ""}`);
  };
  if (!login.ok) return probe(login.error);
  const res = await io.http(USAGE_URL, {
    method: "GET",
    headers: { Authorization: `Bearer ${login.value}`, "anthropic-beta": "oauth-2025-04-20" },
    timeoutMs: 20_000,
  });
  if (!res.ok) return write(keep, `usage endpoint unreachable: ${res.error}`);
  if (res.value.status === 401 || res.value.status === 403) return probe(`usage endpoint answered HTTP ${res.value.status}`);
  if (res.value.status !== 200) return write(keep, `usage endpoint answered HTTP ${res.value.status}`);
  const snap = parseUsageBody(res.value.body, now);
  return snap.ok ? write(snap.value, null) : write(keep, snap.error);
}

export const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const PROBE_MODEL = "claude-haiku-5-5";

/** one rate-limit window from the unified headers: utilization is a fraction (0.42 = 42%), reset is epoch seconds */
function headerWindow(h: Record<string, string>, w: "5h" | "7d"): Result<UsageWindow | null> {
  const u = h[`anthropic-ratelimit-unified-${w}-utilization`];
  const r = h[`anthropic-ratelimit-unified-${w}-reset`];
  if (u === undefined && r === undefined) return ok(null);
  const util = u === undefined ? null : Number(u);
  const reset = r === undefined ? null : Number(r);
  if ((util !== null && (!Number.isFinite(util) || util < 0)) || (reset !== null && !Number.isFinite(reset))) return err(`the ${w} rate-limit headers are not numbers`);
  const resetsAt = reset === null ? null : reset < 1e12 ? reset * 1000 : reset;
  return ok({ usedPct: util === null ? null : Math.floor(util * 100), resetsAt: resetsAt !== null && resetsAt <= NO_WINDOW_MS ? null : resetsAt });
}

/**
 * The account's usage from the rate-limit headers of a one-token message sent with its long-lived token (inference
 * scope is all that token has). The token goes only in the Authorization header; the answer's body is never kept.
 */
export async function probeUsage(io: Io, token: string, at: number): Promise<Result<UsageSnapshot>> {
  const res = await io.http(MESSAGES_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: PROBE_MODEL, max_tokens: 1, system: "You are Claude Code, Anthropic's official CLI for Claude.", messages: [{ role: "user", content: "." }] }),
    timeoutMs: 30_000,
  });
  if (!res.ok) return err(`unreachable: ${res.error.split(token).join("[token]")}`);
  if (res.value.status === 401 || res.value.status === 403) return err(`the token was refused (HTTP ${res.value.status})`);
  if (res.value.status !== 200 && res.value.status !== 429) return err(`HTTP ${res.value.status}`);
  const five = headerWindow(res.value.headers, "5h");
  const week = headerWindow(res.value.headers, "7d");
  if (!five.ok) return err(five.error);
  if (!week.ok) return err(week.error);
  if (five.value === null && week.value === null) return err("the answer carried no rate-limit headers");
  return ok({ at, fiveHour: five.value ?? { usedPct: null, resetsAt: null }, weekly: week.value ?? { usedPct: null, resetsAt: null } });
}

const mins = (ms: number) => `${Math.floor(ms / 60_000)} min`;

/** check A03 (spec section 8): the account's usage snapshot is under 30 min old; missing or unreadable is UNKNOWN */
export function usageCheck(login: string, u: UsageRead | undefined, now: number): CheckResult {
  const scope = `account:${login}`;
  const r = (status: CheckResult["status"], detail: string): CheckResult => ({ id: "A03", scope, status, detail });
  if (!u) return r("UNKNOWN", "usage snapshot not read");
  if (!u.ok) return r("UNKNOWN", u.error);
  const s = u.snapshot;
  const age = now - s.at;
  const last = u.error ? `; last refresh failed: ${u.error}` : "";
  if (age < -USAGE_FUTURE_MS) return r("UNKNOWN", `usage snapshot is stamped ${mins(-age)} in the future: this machine's clock is wrong`);
  if (age >= USAGE_STALE_MS) return r("FAIL", `usage snapshot is ${mins(age)} old${last}`);
  if (s.fiveHour.usedPct === null && s.fiveHour.resetsAt === null && s.weekly.usedPct === null && s.weekly.resetsAt === null)
    return r("UNKNOWN", "usage snapshot has no rate-limit data");
  return r("PASS", `5h ${s.fiveHour.usedPct ?? "?"}%, weekly ${s.weekly.usedPct ?? "?"}%, ${mins(Math.max(0, age))} old${last}`);
}

/** the `usage` of the account's hub report (spec section 5); null when there is no good snapshot */
export function usageReport(u: UsageRead): ReportUsage | null {
  return u.ok ? { at: u.snapshot.at, fiveHour: u.snapshot.fiveHour.usedPct, weekly: u.snapshot.weekly.usedPct, fiveHourResetsAt: u.snapshot.fiveHour.resetsAt, weeklyResetsAt: u.snapshot.weekly.resetsAt } : null;
}

/**
 * Peers' usage from the hub's `live` into this machine's cache, so pace and the session prompt see every account of
 * the hive, not only this machine's (the TM assigns by headroom; without peers they all read as unknown and got no
 * tickets, 2026-12-07). This machine's own accounts are never written here: their snapshot has one producer,
 * refreshUsage. An older report never replaces a newer snapshot. One stamped beyond USAGE_FUTURE_MS ahead of this
 * machine's clock (a fast peer clock, or this machine's slow one) is skipped and reported as an error, so D05 shows the
 * skew instead of every peer silently reading as unknown; a stored snapshot stamped that far ahead never blocks a newer
 * report. A failed write is collected and the other peers are still written.
 */
export function writePeerUsage(io: Io, p: Paths, peers: Record<string, ReportUsage> | undefined, own: string[]): Result<string[]> {
  const mine = new Set(own.map((l) => l.toLowerCase()));
  const wrote: string[] = [];
  const errors: string[] = [];
  const todo = Object.entries(peers ?? {});
  if (!todo.length) return ok(wrote);
  const d = io.mkdirp(p.cache);
  if (!d.ok) return err(`peer usage: ${d.error}`);
  const horizon = io.now() + USAGE_FUTURE_MS;
  for (const [name, u] of todo) {
    const login = name.toLowerCase();
    if (mine.has(login) || !/^[a-z0-9-]+$/.test(login)) continue;
    if (u.at > horizon) {
      errors.push(`peer usage ${login}: stamped ${Math.round((u.at - io.now()) / 1000)}s ahead of this machine's clock (a peer's clock is fast or this one is slow)`);
      continue;
    }
    const prev = readFile(io, p, login);
    if (prev?.snapshot && prev.snapshot.at <= horizon && prev.snapshot.at >= u.at) continue;
    const file: UsageFile = {
      version: 1,
      login,
      snapshot: { at: u.at, fiveHour: { usedPct: u.fiveHour, resetsAt: u.fiveHourResetsAt ?? null }, weekly: { usedPct: u.weekly, resetsAt: u.weeklyResetsAt ?? null } },
      attemptedAt: u.at,
      error: null,
    };
    const w = writeJson(io, usageFile(p, login), file);
    if (!w.ok) {
      errors.push(`peer usage ${login}: ${w.error}`);
      continue;
    }
    wrote.push(login);
  }
  return errors.length ? err(errors.join("; ")) : ok(wrote);
}

/** This account's pace now, from its snapshot, its limits in the config repo, the hive's tracker and the machine throttle. */
export function paceFor(io: Io, p: Paths, hive: HiveConfig, login: string, tracker: TrackerSnapshot | null): Pace {
  return pace({
    now: io.now(),
    usage: readUsage(io, p, login),
    limits: paceLimits(hive.accounts[login]),
    ready: readyCount(tracker, hive.projects, login),
    throttle: readThrottle(io, p),
  });
}

/**
 * Pace and usage for the session prompt (#330's placeholders): the session's own account always (no snapshot reads as
 * UNKNOWN, never as the configured max), and every other account of the hive this machine has a snapshot for.
 */
export function promptUsages(io: Io, p: Paths, hive: HiveConfig, self: string): Record<string, { pace: Pace; usage: UsageRead }> {
  // the daemon refreshes the tracker every few minutes; an older one says nothing about ready work now
  const t = readTracker(io, p, hive.id);
  const tracker = t && io.now() - t.fetchedAt < READY_FRESH_MS ? t : null;
  const out: Record<string, { pace: Pace; usage: UsageRead }> = {};
  for (const login of new Set([self, ...Object.keys(hive.accounts)])) {
    const usage = readUsage(io, p, login);
    if (login !== self && !usage.ok && usage.why === "missing") continue;
    out[login] = { pace: paceFor(io, p, hive, login, tracker), usage };
  }
  return out;
}
