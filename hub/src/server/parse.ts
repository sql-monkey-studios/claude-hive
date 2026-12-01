// Pure parsers for what the hive scripts put on the private channel and in account confs.
// Formats: template/tools/agents/hive-msg.sh ("<handle> <TYPE> <text>") and hive-beacon.sh (the USAGE text).
import { STUDIO_SETTINGS_SPEC, isMaxWorkers, isTicketMakerMode, type AccountLimits, type ChannelMessage, type StudioSettings, type TicketMakerMode, type Usage } from "../shared/types.js";

export const MESSAGE_TYPES = new Set(["CLAIM", "RELEASE", "USAGE", "ASK", "ANSWER", "INFO", "FIRE", "HELLO", "TM", "TICK"]);

interface NtfyEvent {
  id?: string;
  time?: number;
  event?: string;
  message?: string;
  tags?: string[];
}

/** One ntfy JSON event to a channel message, or null for keepalives, opens and anything not in hive-msg.sh's format. */
export function parseNtfyEvent(e: NtfyEvent): ChannelMessage | null {
  if (e.event !== "message" || typeof e.message !== "string" || !e.id || typeof e.time !== "number") return null;
  const m = /^(\S+) (\S+) ?([\s\S]*)$/.exec(e.message.trim());
  if (!m || !MESSAGE_TYPES.has(m[2])) return null;
  // hive-msg.sh send ends every line with its daily send count, " [s<n>/<max>]": not part of the text
  const msg: ChannelMessage = { id: e.id, time: e.time, from: m[1], type: m[2], text: m[3].replace(/ ?\[s\d+\/\d+\]$/, "") };
  // hive-msg.sh send tags the ntfy copy "m-<id>" with the id it also gives the hub copy: the dedupe key (issue #135)
  const mid = (Array.isArray(e.tags) ? e.tags : []).map((t) => /^m-([A-Za-z0-9._-]{1,64})$/.exec(String(t))?.[1]).find(Boolean);
  if (mid) msg.mid = mid;
  return msg;
}

export const isoToEpoch = (s: string | undefined): number | null => {
  if (!s || s.startsWith("1970-01-01")) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
};

/** the claude-hive version a game's tools/agents/MANIFEST names ("# claude-hive <sha>"), null when it names none */
export function parseManifestVersion(text: string): string | null {
  const m = /^# claude-hive ([0-9a-f]{7,40})\s*$/m.exec(text);
  return m ? m[1] : null;
}

/** USAGE text: "<5h>% <7d>% <7d reset ISO> r5=<5h reset ISO> agents=<n> at=<ISO> [claude_at=<ISO>] [pace=AHEAD|ON_PACE|BEHIND|BURN|UNKNOWN [why=<token>, UNKNOWN only]
 * [win5=<n> idle=<n>]] [mode=AT|MT] [tmaker=full|suggestions|off]" (pace from hive-pace.sh; mode and tmaker once the beacon carries them) */
export function parseUsage(text: string): Usage {
  const [p5, p7, r7] = text.trim().split(/\s+/);
  const kv: Record<string, string> = {};
  for (const m of text.matchAll(/(?:^|\s)([a-z_0-9]+)=(\S+)/g)) kv[m[1]] = m[2];
  const pct = (s: string | undefined) => {
    const n = s?.endsWith("%") ? Number(s.slice(0, -1)) : NaN;
    return Number.isFinite(n) ? Math.floor(n) : null;
  };
  const weeklyReset = isoToEpoch(r7) === null ? null : r7;
  const fiveHourReset = isoToEpoch(kv.r5) === null ? null : kv.r5;
  const agents = kv.agents !== undefined && /^\d+$/.test(kv.agents) ? Number(kv.agents) : null;
  return {
    fiveHour: fiveHourReset ? pct(p5) : null,
    fiveHourReset,
    weekly: weeklyReset ? pct(p7) : null,
    weeklyReset,
    agents,
    at: isoToEpoch(kv.at),
    mode: kv.mode === "AT" || kv.mode === "MT" ? kv.mode : null,
    pace: kv.pace === "AHEAD" || kv.pace === "ON_PACE" || kv.pace === "BEHIND" || kv.pace === "BURN" || kv.pace === "UNKNOWN" ? kv.pace : null,
    paceWhy: kv.pace === "UNKNOWN" && /^[a-z0-9-]{1,20}$/.test(kv.why ?? "") ? kv.why : null,
    lastWindow: /^\d+$/.test(kv.win5 ?? "") && /^\d+$/.test(kv.idle ?? "") ? { used: Number(kv.win5), idleMinutes: Number(kv.idle) } : null,
    ticketMaker: isTicketMakerMode(kv.tmaker) ? kv.tmaker : kv.tmaker === "on" ? "full" : null,
    throttled: kv.thr === "1",
    drill: kv.drill === "fail" ? "fail" : null,
    tmCrash: /^\d{1,3}$/.test(kv.tmcrash ?? "") ? Number(kv.tmcrash) : null,
    repoAccess: kv.repo_access === "1" ? true : kv.repo_access === "0" ? false : null,
    backoff: (kv.bo ?? "").split(",").flatMap((x) => {
      const m = /^([a-z][a-z0-9-]{0,19})@(\d{9,11})$/.exec(x);
      return m ? [{ daemon: m[1], since: Number(m[2]) }] : [];
    }),
    hive: (() => {
      const m = /^([0-9a-f]{7,40}|none|unknown)(-modified)?$/.exec(kv.hive ?? "");
      if (!m) return null;
      return { version: /^[0-9a-f]{7,40}$/.test(m[1]) ? m[1] : null, modified: !!m[2], checkout: /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/.test(kv.checkout ?? "") ? kv.checkout : null };
    })(),
    throttleWhy: kv.thr === "1" && /^[A-Za-z0-9=,./%:_-]{1,120}$/.test(kv.thr_why ?? "") ? kv.thr_why : null,
  };
}

/** TM text: "<handle> until <reset ISO>" or "<handle> until failover <expiry epoch>". Returns the holder and expiry (epoch s). */
export function parseTm(text: string): { holder: string; until: number | null; failover: boolean } | null {
  const m = /^(\S+) until (?:failover (\d+)|(\S+))/.exec(text.trim());
  if (!m) return null;
  return { holder: m[1], until: m[2] ? Number(m[2]) : isoToEpoch(m[3]), failover: !!m[2] };
}

/** A shell-sourceable account conf (KEY=value lines, # comments, optional quotes), as hive_conf_of reads it. */
export function parseConf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(raw);
    if (!m || m[1] in out) continue;
    let v = m[2].replace(/\s+#.*$/, "").trim();
    if (/^".*"$/.test(v) || /^'.*'$/.test(v)) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** Account handle from a conf file name, or null for _shared.conf, example-*.conf and non-confs (hive_handles' rule). */
export function handleFromConfName(name: string): string | null {
  if (!name.endsWith(".conf")) return null;
  const h = name.slice(0, -5);
  return h.startsWith("_") || h.startsWith("example-") ? null : h;
}

/** studio/hive/projects.conf: one owner/name per line, top first; # comments and blanks ignored, duplicates dropped */
export function parseStack(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const v = raw.replace(/#.*$/, "").trim();
    if (/^[\w.-]+\/[\w.-]+$/.test(v) && !out.includes(v)) out.push(v);
  }
  return out;
}

/** studio/hive/accounts-active.conf: handle=on|off lines, in triagemaster order (top first); a handle not listed is on */
export function parseActive(text: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*([\w.-]+)\s*=\s*(on|off)\b/.exec(raw.replace(/#.*$/, ""));
    if (m) out.set(m[1], m[2] === "on");
  }
  return out;
}

/** rewrites `key` lines in a conf, keeping comments and other lines; appends keys not present */
export function setConfLines(text: string, values: [string, string][]): string {
  const lines = text.replace(/\n$/, "").split(/\r?\n/);
  for (const [k, v] of values) {
    const i = lines.findIndex((l) => !l.trim().startsWith("#") && l.includes("=") && l.split("=")[0].trim() === k);
    if (i >= 0) lines[i] = `${k}=${v}`;
    else lines.push(`${k}=${v}`);
  }
  return lines.join("\n") + "\n";
}

/** the accounts file with its comment header kept and the handle lines rewritten in `order` */
export function renderActive(text: string, order: [string, boolean][]): string {
  const header = text.split(/\r?\n/).filter((l) => l.trim().startsWith("#"));
  return [...header, ...order.map(([h, on]) => `${h}=${on ? "on" : "off"}`)].join("\n") + "\n";
}

const LIMIT_KEYS = { five_h: "fiveHour", weekly: "weekly" } as const;

/** a ticket limit: an integer percent 1-100 */
export const isLimitPct = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 100;

/** studio/hive/account-limits.conf: "<handle> [five_h=<1-100>] [weekly=<1-100>] [auto_file=<0|1>] [max_workers=<1-6>]" lines, # comments; keyed by lowercased handle */
export function parseLimits(text: string): Map<string, AccountLimits> {
  const out = new Map<string, AccountLimits>();
  for (const raw of text.split(/\r?\n/)) {
    const [handle, ...kvs] = raw.replace(/#.*$/, "").trim().split(/\s+/);
    if (!handle || !/^(\*|[\w.-]+)$/.test(handle) || out.has(handle.toLowerCase())) continue;
    const limits: AccountLimits = { fiveHour: null, weekly: null, autoFile: null };
    for (const kv of kvs) {
      const m = /^(five_h|weekly)=(\d+)$/.exec(kv);
      if (m && isLimitPct(Number(m[2]))) limits[LIMIT_KEYS[m[1] as keyof typeof LIMIT_KEYS]] = Number(m[2]);
      const f = /^auto_file=([01])$/.exec(kv);
      if (f) limits.autoFile = f[1] === "1";
      const w = /^max_workers=(\d+)$/.exec(kv);
      if (w && isMaxWorkers(Number(w[1]))) limits.maxWorkers = Number(w[1]);
    }
    out.set(handle.toLowerCase(), limits);
  }
  return out;
}

/** sets one handle's line in the limits file, keeping other lines, comments and unknown keys; a line left with no keys goes */
export function setLimitsLine(text: string, handle: string, limits: AccountLimits): string {
  const lines = text.replace(/\n$/, "").split(/\r?\n/);
  const words = (l: string) => l.replace(/#.*$/, "").trim().split(/\s+/);
  const i = lines.findIndex((l) => !l.trim().startsWith("#") && words(l)[0].toLowerCase() === handle.toLowerCase());
  const [name, ...rest] = i < 0 ? [handle] : words(lines[i]);
  const keys = [
    ...(limits.fiveHour === null ? [] : [`five_h=${limits.fiveHour}`]),
    ...(limits.weekly === null ? [] : [`weekly=${limits.weekly}`]),
    ...(limits.autoFile === null ? [] : [`auto_file=${limits.autoFile ? 1 : 0}`]),
    ...(limits.maxWorkers == null ? [] : [`max_workers=${limits.maxWorkers}`]),
    ...rest.filter((kv) => !/^(five_h|weekly|auto_file|max_workers)=/.test(kv)),
  ];
  const line = keys.length ? `${name} ${keys.join(" ")}` : null;
  if (i >= 0 && line) lines[i] = line;
  else if (i >= 0) lines.splice(i, 1);
  else if (line) lines.push(line);
  return lines.join("\n") + "\n";
}

/** the stack file with its comment header kept and the repo lines replaced */
export function renderStack(text: string, repos: string[]): string {
  const header = text.split(/\r?\n/).filter((l) => l.trim().startsWith("#"));
  return [...header, ...repos].join("\n") + "\n";
}

/** Issue numbers a PR says it works on: Closes|Fixes|Resolves|Refs #N (hive-triage-watch.sh's rule). */
export function linkedIssues(text: string): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs)\s*:?\s*#(\d+)/gi)) out.add(Number(m[1]));
  return [...out];
}

/** studio/hive/ticket-maker.conf: "<owner/repo>=full|suggestions|off" lines, # comments; keyed by lowercased repo, bad lines ignored */
export function parseTicketMaker(text: string): Map<string, TicketMakerMode> {
  const out = new Map<string, TicketMakerMode>();
  for (const raw of text.split(/\r?\n/)) {
    const m = /^([\w.-]+\/[\w.-]+)\s*=\s*(\w+)$/.exec(raw.replace(/#.*$/, "").trim());
    if (m && isTicketMakerMode(m[2])) out.set(m[1].toLowerCase(), m[2]);
  }
  return out;
}

/** studio/hive/settings.conf: key=value lines, # comments; unknown keys and out-of-range or non-integer values are ignored */
export function parseSettings(text: string): Partial<StudioSettings> {
  const out: Partial<StudioSettings> = {};
  const byKey = new Map(Object.entries(STUDIO_SETTINGS_SPEC).map(([name, spec]) => [spec.key, { name: name as keyof StudioSettings, ...spec }]));
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const i = line.indexOf("=");
    if (i < 0) continue;
    const spec = byKey.get(line.slice(0, i).trim());
    const v = line.slice(i + 1).trim();
    if (!spec || !/^\d+$/.test(v)) continue;
    const n = Number(v);
    if (n >= spec.min && n <= spec.max) out[spec.name] = n;
  }
  return out;
}

/** is this a valid value for that setting */
export const isSetting = (name: keyof StudioSettings, n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= STUDIO_SETTINGS_SPEC[name].min && n <= STUDIO_SETTINGS_SPEC[name].max;
