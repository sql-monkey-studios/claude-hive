// The settled decisions log (#565, docs/plans/565-decisions-log.md TD1 to TD3): the format of the config repo's
// `decisions/*.json` files and every pure rule about them. One file per scope (a project or the hive); the hub writes
// them, the hive CLI and the site read them, and all of them call only this module for the format, so they cannot
// disagree. Pure TypeScript with no imports (like config.ts): the hub's build copies this folder into
// hub/src/shared/core/ (hub/scripts/sync-core.mjs, #344), so nothing here may touch the file system or the clock.

/** a validated value, or the problems found; the same shape as config.ts's Parsed */
export type SettledParsed<T> = { ok: true; value: T } | { ok: false; error: string };

export type SettledVia = "hub" | "call" | "issue" | "chat" | "grill" | "backfill";
export const SETTLED_VIAS: readonly SettledVia[] = ["hub", "call", "issue", "chat", "grill", "backfill"];

/** the most bytes a settled file may serialize to: the contents API stops at 1 MB, and the recorder refuses a write past this */
export const MAX_SETTLED_BYTES = 900000;

/** the `decisions/README.md` every hive was seeded with before the settled log (create.ts): the recorder replaces the README only when it is exactly this */
export const SETTLED_README_OLD = "# Decisions\n\nFree-form notes the team keeps (grill logs and the like). The hive never reads this folder.\n";

/** what `decisions/README.md` says now: the folder holds the settled log, the hub writes it, sessions search it (the seed in create.ts and the recorder's replacement both use this) */
export const SETTLED_README_TEXT =
  "# Decisions\n\nThe hive's settled decisions: one JSON file per project, and `hive-wide.json` for the whole hive. Each entry is an answer a member gave to a Decision, with who decided, when, where it came from and what replaced it.\n\nThe hub writes these files; do not edit them by hand. Search them with `hive settled search <words>`. To correct an answer, use the Settled view on the hive's site.\n";

export const QUESTION_MAX = 300;
export const ANSWER_MAX = 2000;
export const DECIDED_BY_MAX = 10;
export const SOURCES_MAX = 5;
export const TAGS_MAX = 8;
/** the longest word a backfill entry may use for a decider who is not a login ("owner") */
export const WORDS_BY_MAX = 60;

export interface SettledRetraction {
  by: string;
  at: string;
  why: string;
}

export interface SettledEntry {
  /** `D<n>`: the highest in the file plus one, never reused */
  id: string;
  /** YYYY-MM-DD */
  decidedOn: string;
  /** ISO time the entry was written */
  recordedAt: string;
  /** one line */
  question: string;
  answer: string;
  /** GitHub logins; only a backfill entry may use the source's own words (`owner`) */
  decidedBy: string[];
  via: SettledVia;
  /** URLs or `owner/repo#n` refs */
  sources: string[];
  recordedBy: string;
  /** the member who confirmed it, or null: an unconfirmed entry is as good as its source */
  confirmedBy: string | null;
  /** refs of the entries this one replaces */
  supersedes: string[];
  /** the ref of the entry that replaced this one */
  supersededBy: string | null;
  /** refs a block cited that the recorder did not supersede */
  related: string[];
  retracted: SettledRetraction | null;
  tags?: string[];
  /** idempotency key: `<repo>#<n>@<answeredAt ISO>` */
  origin?: string;
  /** the import this entry came with, so a reviewed backfill is confirmed in one click */
  batch?: string;
}

export interface SettledFile {
  version: 1;
  /** `<owner>/<repo>` or `hive` */
  scope: string;
  entries: SettledEntry[];
}

// ---- names and refs ----

const REPO_SCOPE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const ID = /^D[1-9]\d*$/;
const REF = /^(hive|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):(D[1-9]\d*)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const SOURCE = /^(?:https?:\/\/\S+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)$/;

export const isSettledScope = (scope: string): boolean => scope === "hive" || REPO_SCOPE.test(scope);

/** where a scope's file lives in the config repo: `decisions/<owner>__<repo>.json` lower-cased, or `decisions/hive-wide.json` */
export function scopeFile(scope: string): string {
  if (scope === "hive") return "decisions/hive-wide.json";
  if (!REPO_SCOPE.test(scope)) throw new Error(`not a settled scope: "${scope}" (expected "hive" or "<owner>/<repo>")`);
  return `decisions/${scope.toLowerCase().replace("/", "__")}.json`;
}

/** two spellings of one scope compare equal: the hive, or a project by repo name alone (a transferred repo keeps its file, as claim.ts sameRepo does) */
export function scopeKey(scope: string): string {
  if (scope === "hive") return "hive";
  const i = scope.indexOf("/");
  return `p:${(i < 0 ? scope : scope.slice(i + 1)).toLowerCase()}`;
}

export const sameScope = (a: string, b: string): boolean => scopeKey(a) === scopeKey(b);

export const refOf = (scope: string, id: string): string => `${scope}:${id}`;

/** a ref's scope and id, or null when it is not `<scope>:D<n>` */
export function parseRef(ref: string): { scope: string; id: string } | null {
  const m = REF.exec(ref);
  return m ? { scope: m[1]!, id: m[2]! } : null;
}

const idNumber = (id: string): number => Number(id.slice(1));

// ---- parsing ----

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function validDate(s: string): boolean {
  if (!DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const validIso = (s: string): boolean => ISO.test(s) && !Number.isNaN(Date.parse(s));

function stringList(v: unknown, field: string, min: number, max: number, each: (s: string) => string | null, out: string[]): void {
  if (!Array.isArray(v)) {
    out.push(`${field} must be a list`);
    return;
  }
  if (v.length < min || v.length > max) out.push(`${field} must hold ${min === max ? min : `${min} to ${max}`} item${max === 1 ? "" : "s"} (has ${v.length})`);
  v.forEach((s, i) => {
    if (typeof s !== "string") return void out.push(`${field}[${i}] must be a string`);
    const bad = each(s);
    if (bad) out.push(`${field}[${i}] ${bad}`);
  });
}

const refProblem = (s: string): string | null => (parseRef(s) ? null : `"${s}" is not a ref (<scope>:D<n>)`);

/** every problem with one entry's fields, each naming the field; the entry's identity is the caller's prefix */
function entryProblems(e: Record<string, unknown>): string[] {
  const out: string[] = [];
  const str = (k: string, max: number, min = 1, oneLine = false) => {
    const v = e[k];
    if (typeof v !== "string") return void out.push(`${k} must be a string`);
    if (v.trim().length < min) out.push(`${k} must not be empty`);
    if (v.length > max) out.push(`${k} is longer than ${max} characters (${v.length})`);
    if (oneLine && /[\r\n]/.test(v)) out.push(`${k} must be one line`);
  };
  if (typeof e.id !== "string" || !ID.test(e.id)) out.push("id must look like D<n>");
  if (typeof e.decidedOn !== "string" || !validDate(e.decidedOn)) out.push("decidedOn must be a date, YYYY-MM-DD");
  if (typeof e.recordedAt !== "string" || !validIso(e.recordedAt)) out.push("recordedAt must be an ISO time");
  str("question", QUESTION_MAX, 1, true);
  str("answer", ANSWER_MAX);
  const via = e.via;
  if (typeof via !== "string" || !SETTLED_VIAS.includes(via as SettledVia)) out.push(`via must be one of ${SETTLED_VIAS.join(", ")}`);
  const words = via === "backfill";
  stringList(e.decidedBy, "decidedBy", 1, DECIDED_BY_MAX, (s) => (words ? (s.trim() && s.length <= WORDS_BY_MAX && !/[\r\n]/.test(s) ? null : `must be 1 to ${WORDS_BY_MAX} characters on one line`) : LOGIN.test(s) ? null : "must be a GitHub login"), out);
  stringList(e.sources, "sources", 1, SOURCES_MAX, (s) => (SOURCE.test(s) && s.length <= 500 ? null : "must be a URL or owner/repo#n"), out);
  if (typeof e.recordedBy !== "string" || !LOGIN.test(e.recordedBy)) out.push("recordedBy must be a GitHub login");
  if (e.confirmedBy !== null && (typeof e.confirmedBy !== "string" || !LOGIN.test(e.confirmedBy))) out.push("confirmedBy must be a GitHub login or null");
  stringList(e.supersedes, "supersedes", 0, 50, refProblem, out);
  if (e.supersededBy !== null && (typeof e.supersededBy !== "string" || refProblem(e.supersededBy))) out.push("supersededBy must be a ref or null");
  stringList(e.related, "related", 0, 50, refProblem, out);
  const r = e.retracted;
  if (r !== null) {
    if (!isObj(r)) out.push("retracted must be {by, at, why} or null");
    else {
      if (typeof r.by !== "string" || !LOGIN.test(r.by)) out.push("retracted.by must be a GitHub login");
      if (typeof r.at !== "string" || !validIso(r.at)) out.push("retracted.at must be an ISO time");
      if (typeof r.why !== "string" || !r.why.trim() || r.why.length > ANSWER_MAX) out.push(`retracted.why must be 1 to ${ANSWER_MAX} characters`);
    }
  }
  if (e.tags !== undefined) stringList(e.tags, "tags", 0, TAGS_MAX, (s) => (s.trim() && s.length <= 60 && !/[\r\n]/.test(s) ? null : "must be 1 to 60 characters on one line"), out);
  for (const k of ["origin", "batch"]) if (e[k] !== undefined && (typeof e[k] !== "string" || !(e[k] as string).trim() || (e[k] as string).length > 200)) out.push(`${k} must be 1 to 200 characters`);
  return out;
}

/**
 * A settled file's text as a validated file, or every problem found (up to ten), each naming the entry and field.
 * `scope`, when given, is the scope the file must hold (its name's scope): a file holding another one is rejected.
 */
export function parseSettledFile(raw: string, scope?: string): SettledParsed<SettledFile> {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: `not JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  const bad = (problems: string[]): SettledParsed<SettledFile> => ({ ok: false, error: `${problems.slice(0, 10).join("; ")}${problems.length > 10 ? `; and ${problems.length - 10} more` : ""}` });
  if (!isObj(data)) return bad(["a settled file must be a JSON object"]);
  const problems: string[] = [];
  if (data.version !== 1) problems.push("version must be 1");
  const fileScope = data.scope;
  if (typeof fileScope !== "string" || !isSettledScope(fileScope)) problems.push('scope must be "hive" or "<owner>/<repo>"');
  else if (scope !== undefined && !sameScope(fileScope, scope)) problems.push(`scope "${fileScope}" is not this file's scope "${scope}"`);
  if (!Array.isArray(data.entries)) problems.push("entries must be a list");
  if (problems.length) return bad(problems);
  const seen = new Set<string>();
  (data.entries as unknown[]).forEach((e, i) => {
    if (!isObj(e)) return void problems.push(`entry #${i + 1} must be an object`);
    const name = typeof e.id === "string" && ID.test(e.id) ? `entry ${e.id}` : `entry #${i + 1}`;
    for (const p of entryProblems(e)) problems.push(`${name}: ${p}`);
    if (typeof e.id === "string") {
      if (seen.has(e.id)) problems.push(`${name}: duplicate id`);
      seen.add(e.id);
    }
  });
  if (problems.length) return bad(problems);
  return { ok: true, value: data as unknown as SettledFile };
}

// ---- writing ----

/** an entry's keys in the order TD1 lists them, so a file's diff shows only what changed */
function ordered(e: SettledEntry): Record<string, unknown> {
  const o: Record<string, unknown> = {
    id: e.id, decidedOn: e.decidedOn, recordedAt: e.recordedAt, question: e.question, answer: e.answer, decidedBy: e.decidedBy, via: e.via,
    sources: e.sources, recordedBy: e.recordedBy, confirmedBy: e.confirmedBy, supersedes: e.supersedes, supersededBy: e.supersededBy,
    related: e.related, retracted: e.retracted,
  };
  if (e.tags !== undefined) o.tags = e.tags;
  if (e.origin !== undefined) o.origin = e.origin;
  if (e.batch !== undefined) o.batch = e.batch;
  return o;
}

/** the file as the hub and the CLI write it: 2-space indentation, a trailing newline */
export function serializeSettledFile(file: SettledFile): string {
  return `${JSON.stringify({ version: file.version, scope: file.scope, entries: file.entries.map(ordered) }, null, 2)}\n`;
}

/** the bytes the file serializes to */
export const settledBytes = (file: SettledFile): number => new TextEncoder().encode(serializeSettledFile(file)).length;

/** false when writing the file would take it past MAX_SETTLED_BYTES (the recorder refuses that write) */
export const fitsSettledSize = (file: SettledFile): boolean => settledBytes(file) <= MAX_SETTLED_BYTES;

/** what a caller supplies for a new entry; the id, the time and the supersession links are set by record() */
export interface EntryInput {
  decidedOn: string;
  question: string;
  answer: string;
  decidedBy: string[];
  via: SettledVia;
  sources: string[];
  recordedBy: string;
  confirmedBy: string | null;
  supersedes?: string[];
  related?: string[];
  tags?: string[];
  origin?: string;
  batch?: string;
}

export interface RecordResult {
  file: SettledFile;
  /** the new entry's ref, or the old one's when the origin was already in the file */
  ref: string;
  /** false: the origin was already in the file, which comes back unchanged */
  added: boolean;
  /** same-file refs in `supersedes` that name no entry: dropped from the entry (the caller logs them) */
  dropped: string[];
}

/**
 * Add an entry to a file (a new file, never mutated). The id is the highest in the file plus one. A same-scope ref in
 * `supersedes` sets that entry's `supersededBy` (one already superseded keeps its first replacement; readers see both
 * links anyway). An `origin` already in the file returns the file unchanged and the old ref, so a retry is a no-op
 * success. Throws, naming the field, when the entry would not parse (clip before calling).
 */
export function record(file: SettledFile, input: EntryInput, now: Date): RecordResult {
  if (input.origin !== undefined) {
    const old = file.entries.find((e) => e.origin === input.origin);
    if (old) return { file, ref: refOf(file.scope, old.id), added: false, dropped: [] };
  }
  const id = `D${file.entries.reduce((m, e) => Math.max(m, idNumber(e.id)), 0) + 1}`;
  const ref = refOf(file.scope, id);
  const dropped: string[] = [];
  const supersedes: string[] = [];
  for (const r of input.supersedes ?? []) {
    const p = parseRef(r);
    if (p && sameScope(p.scope, file.scope)) {
      if (!file.entries.some((e) => e.id === p.id)) dropped.push(r);
      else if (!supersedes.includes(refOf(file.scope, p.id))) supersedes.push(refOf(file.scope, p.id));
    } else if (!supersedes.includes(r)) supersedes.push(r);
  }
  const entry: SettledEntry = {
    id, decidedOn: input.decidedOn, recordedAt: now.toISOString(), question: input.question, answer: input.answer, decidedBy: [...input.decidedBy],
    via: input.via, sources: [...input.sources], recordedBy: input.recordedBy, confirmedBy: input.confirmedBy, supersedes, supersededBy: null,
    related: [...(input.related ?? [])], retracted: null,
  };
  if (input.tags !== undefined) entry.tags = [...input.tags];
  if (input.origin !== undefined) entry.origin = input.origin;
  if (input.batch !== undefined) entry.batch = input.batch;
  const problems = entryProblems(entry as unknown as Record<string, unknown>);
  if (problems.length) throw new Error(`entry ${id}: ${problems.join("; ")}`);
  const sameFile = new Set(supersedes.map((r) => parseRef(r)!).filter((p) => sameScope(p.scope, file.scope)).map((p) => p.id));
  const entries = file.entries.map((e) => (sameFile.has(e.id) && e.supersededBy === null ? { ...e, supersededBy: ref } : e));
  return { file: { ...file, entries: [...entries, entry] }, ref, added: true, dropped };
}

// ---- reading ----

export type SettledStatus = "current" | "superseded" | "retracted";

/** an entry with where it lives and whether it still stands */
export interface SettledItem {
  ref: string;
  scope: string;
  entry: SettledEntry;
  status: SettledStatus;
  /** the ref that replaced it (its own `supersededBy`, else the entry whose `supersedes` names it); null when current or retracted only */
  replacedBy: string | null;
}

/**
 * Every entry of the files with its status. An entry is not current when it has `supersededBy`, when any entry in any
 * file has it in `supersedes` (so an old answer is never read as current, even between the two commits of a
 * cross-file supersession), or when it is retracted.
 */
export function allEntries(files: SettledFile[]): SettledItem[] {
  const key = (scope: string, id: string) => `${scopeKey(scope)}:${id}`;
  const replacer = new Map<string, string>();
  for (const f of files) {
    for (const e of f.entries) {
      for (const r of e.supersedes) {
        const p = parseRef(r);
        if (p && !replacer.has(key(p.scope, p.id))) replacer.set(key(p.scope, p.id), refOf(f.scope, e.id));
      }
    }
  }
  const out: SettledItem[] = [];
  for (const f of files) {
    for (const e of f.entries) {
      const replacedBy = e.supersededBy ?? replacer.get(key(f.scope, e.id)) ?? null;
      const status: SettledStatus = e.retracted ? "retracted" : replacedBy ? "superseded" : "current";
      out.push({ ref: refOf(f.scope, e.id), scope: f.scope, entry: e, status, replacedBy });
    }
  }
  return out;
}

/** the entries that still stand, from every file */
export const currentEntries = (files: SettledFile[]): SettledItem[] => allEntries(files).filter((i) => i.status === "current");

const wordsOf = (s: string): string[] => s.toLowerCase().split(/\s+/).filter(Boolean);

const newestFirst = (a: SettledItem, b: SettledItem): number =>
  b.entry.decidedOn.localeCompare(a.entry.decidedOn) || b.entry.recordedAt.localeCompare(a.entry.recordedAt) || idNumber(b.entry.id) - idNumber(a.entry.id);

export interface SearchOptions {
  /** also superseded and retracted entries, each marked with what replaced it */
  history?: boolean;
  /** `<owner>/<repo>`: its entries come first, then the hive's, then the other projects' */
  project?: string;
}

export interface SearchResult {
  hits: SettledItem[];
  /** the hits matched only some of the words (at least half): shown as partial matches */
  partial: boolean;
}

/**
 * Case-insensitive search over question, answer and tags: every word must appear; when no entry has them all, entries
 * with at least half the words are the partial matches. Superseded and retracted entries only with `history`. Order:
 * the project's scope, then the hive's, then the others; newest first within each.
 */
export function search(items: SettledItem[], words: string[], opts: SearchOptions = {}): SearchResult {
  const ws = [...new Set(words.flatMap(wordsOf))];
  if (!ws.length) return { hits: [], partial: false };
  const pool = items.filter((i) => opts.history || i.status === "current");
  const hay = (i: SettledItem) => `${i.entry.question}\n${i.entry.answer}\n${(i.entry.tags ?? []).join(" ")}`.toLowerCase();
  const scored = pool.map((item) => ({ item, n: ws.filter((w) => hay(item).includes(w)).length }));
  const rank = (i: SettledItem) => (opts.project && sameScope(i.scope, opts.project) ? 0 : i.scope === "hive" ? 1 : 2);
  const order = (list: { item: SettledItem }[]) => list.map((s) => s.item).sort((a, b) => rank(a) - rank(b) || newestFirst(a, b));
  const all = scored.filter((s) => s.n === ws.length);
  if (all.length) return { hits: order(all), partial: false };
  const some = scored.filter((s) => s.n > 0 && s.n * 2 >= ws.length);
  return { hits: order(some), partial: some.length > 0 };
}

// ---- pairing an answer with its question ----

/** one place a decision block may be written: the issue body or a comment (the shape of the hub's DecisionSource) */
export interface SettledSource {
  text: string;
  /** epoch seconds it was written */
  at: number | null;
  by: string | null;
}

/** a hand-off block (core/plugin/rules/hive.md section 2): the question a member answered */
export interface SettledBlock {
  question: string;
  context: string;
  options: string[];
  recommended: string;
}

const MARK = "<!-- hive-decision -->";
const HEAD = /^\*\*(Question|Context|Options|Recommended):\*\*(.*)$/i;
const BULLET = /^(?:[-*]|\d+[.)])\s+(.*)$/;
const FENCE = /^(```|~~~)/;
const isMark = (line: string) => line.trim() === MARK;

/** the block a text's newest marker opens: the same reading as the hub's parseDecisionBlock (hub/src/server/decision-block.ts), which cannot be imported here */
function blockOf(text: string): SettledBlock | null {
  const lines = text.split(/\r?\n/);
  let start = -1;
  lines.forEach((l, i) => {
    if (isMark(l)) start = i;
  });
  if (start < 0) return null;
  const parts: Record<"question" | "context" | "options" | "recommended", string[]> = { question: [], context: [], options: [], recommended: [] };
  let cur: keyof typeof parts | null = null;
  const add = (line: string) => {
    if (!cur || !line) return;
    if (cur === "options") {
      const b = BULLET.exec(line);
      if (b) {
        if (b[1]!.trim()) parts.options.push(b[1]!.trim());
      } else if (parts.options.length > 0) parts.options[parts.options.length - 1] += ` ${line}`;
      else parts.options.push(line);
      return;
    }
    parts[cur].push(line);
  };
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim();
    if (FENCE.test(line)) break;
    const head = HEAD.exec(line);
    if (head) {
      cur = head[1]!.toLowerCase() as keyof typeof parts;
      add(head[2]!.trim());
      continue;
    }
    add(line);
  }
  const question = parts.question.join(" ").trim();
  const recommended = parts.recommended.join("\n").trim();
  if (!question || !recommended) return null;
  return { question, context: parts.context.join("\n").trim(), options: parts.options, recommended };
}

/**
 * The block a member's answer answered: the newest block written by a member (`members`, lowercased logins) at or
 * before `answerAt` (epoch seconds). Sources run oldest first. The newest member source holding a marker decides, as in
 * the panel: a marker whose block is incomplete means "being rewritten" and gives null, never an older block.
 */
export function pairAnswer(sources: SettledSource[], members: ReadonlySet<string>, answerAt: number): SettledBlock | null {
  for (let i = sources.length - 1; i >= 0; i--) {
    const s = sources[i]!;
    if (!s.by || !members.has(s.by.toLowerCase())) continue;
    if (s.at !== null && s.at > answerAt) continue;
    if (!s.text.split(/\r?\n/).some(isMark)) continue;
    return blockOf(s.text);
  }
  return null;
}

/** refs after a token, with the punctuation and backticks a sentence puts around them dropped */
function refsIn(s: string): string[] {
  const out: string[] = [];
  for (const tok of s.split(/[\s,;]+/)) {
    const t = tok.replace(/^[`("'*_]+|[`)"'*_.:!?]+$/g, "");
    if (parseRef(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

/** the refs a text cites as settled: those on `Prior decision: <ref>` lines, and a leading `Same as <ref>` */
export function priorRefs(text: string): string[] {
  const out: string[] = [];
  const add = (r: string[]) => r.forEach((x) => out.includes(x) || out.push(x));
  const lead = /^\s*Same as\s+(\S+)/i.exec(text);
  if (lead) add(refsIn(lead[1]!));
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:[-*]\s+)?(?:\*\*)?Prior decision:(?:\*\*)?(.*)$/i.exec(line);
    if (m) add(refsIn(m[1]!));
  }
  return out;
}

/** what a member's answer says, as the log records it */
export interface AnswerRead {
  answer: string;
  /** `accepted-recommendation` for a "Yes" */
  tags: string[];
  /** the ref a `Same as <ref>` answer points at: the recorder resolves it to that entry's answer */
  sameAs: string | null;
  /** the login a comment names, else null */
  by: string | null;
}

const YES = /^yes, go with the recommendation:\s*/i;

function answerFrom(text: string, block: SettledBlock | null, by: string | null): AnswerRead {
  const t = text.trim();
  const same = /^Same as\s+(\S+)\s*$/i.exec(t);
  const sameAs = same ? refsIn(same[1]!)[0] ?? null : null;
  if (YES.test(t) || (t === "" && block)) {
    const rest = t.replace(YES, "").trim() || block?.recommended || "";
    return { answer: rest, tags: ["accepted-recommendation"], sameAs: null, by };
  }
  return { answer: t, tags: [], sameAs, by };
}

const declined = (note: string): string => (note.trim() ? `Declined: ${note.trim()}` : "Declined, no reason given");
const unquote = (body: string): string => body.split("\n").map((l) => l.replace(/^>\s?/, "")).join("\n").trim();

/**
 * The answer a member gave, as the log records it, from either the hub's event (`{verdict, reason}`) or the comment
 * `decideNow` posted: `Decision (via site, <login>): <answer>` (one line, or after a blank line as `> ` quoted lines)
 * and `**Declined** by @<login>.` with an optional quoted note. "Yes" (the block's recommendation) is the
 * recommendation with the tag `accepted-recommendation`; a refusal is `Declined: <note>` or `Declined, no reason given`.
 * Null when the text is neither (an `**Approved**` ticket approval is not an answer to a question).
 */
export function answerOf(from: string | { verdict: "approve" | "deny"; reason: string | null }, block: SettledBlock | null = null): AnswerRead | null {
  if (typeof from !== "string") {
    if (from.verdict === "deny") return { answer: declined(from.reason ?? ""), tags: [], sameAs: null, by: null };
    return from.reason === null && !block ? null : answerFrom(from.reason ?? "", block, null);
  }
  const body = from.replace(/\r\n/g, "\n").trim();
  const dec = /^Decision \(via site, ([^,)]+)\):(.*)$/s.exec(body);
  if (dec) {
    const rest = dec[2]!;
    const text = /^[ \t]*\n/.test(rest) ? unquote(rest.trim()) : rest.trim();
    return answerFrom(text, block, dec[1]!.trim());
  }
  const no = /^\*\*Declined\*\* by @([A-Za-z0-9-]+(?:\[bot\])?)\.(.*)$/s.exec(body);
  if (no) {
    const note = no[2]!.split(/\n\n_via the hive hub/)[0]!.trim();
    return { answer: declined(unquote(note)), tags: [], sameAs: null, by: no[1]! };
  }
  return null;
}

/** `<repo name>#<n>` of the issue a source points at, any comment anchor and the owner dropped; the source itself, lower-cased, when it is no issue */
function issueKey(source: string | undefined): string {
  const s = (source ?? "").trim();
  const url = /^https?:\/\/github\.com\/[^/]+\/([^/]+)\/(?:issues|pull)\/(\d+)/i.exec(s);
  if (url) return `${url[1]!.toLowerCase()}#${url[2]}`;
  const short = /^[^/\s]+\/([^#\s]+)#(\d+)/.exec(s);
  if (short) return `${short[1]!.toLowerCase()}#${short[2]}`;
  return s.replace(/#.*$/, "").toLowerCase();
}

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

/** the pieces of an entry (or an input) that decide whether two records say the same thing */
export interface SameAnswerFields {
  scope: string;
  sources: string[];
  answer: string;
}

/** the same scope, the same issue (first source, anchor and owner dropped) and the same answer once whitespace is collapsed */
export function sameAnswer(a: SameAnswerFields, b: SameAnswerFields): boolean {
  return sameScope(a.scope, b.scope) && issueKey(a.sources[0]) === issueKey(b.sources[0]) && collapse(a.answer) === collapse(b.answer);
}

// ---- the panel's guard ----

const STOP = new Set(["a", "an", "the", "is", "are", "was", "were", "be", "do", "does", "did", "we", "you", "i", "it", "of", "to", "for", "in", "on", "at", "and", "or", "this", "that", "should", "will", "can", "our", "with", "about", "so", "as", "if", "by", "us", "my", "your", "there"]);

function contentWords(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of s.toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length < 2 || STOP.has(w)) continue;
    out.add(w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w);
  }
  return out;
}

/**
 * The current entries a new question probably repeats (the Decisions panel's "Answered before" hint): at least two
 * content words shared, and shared words at least half of the shorter question's content words. Best first (closest
 * wording, then newest), at most two.
 */
export function similar(question: string, items: SettledItem[]): SettledItem[] {
  const q = contentWords(question);
  const scored: { item: SettledItem; ratio: number; jaccard: number }[] = [];
  for (const item of items) {
    if (item.status !== "current") continue;
    const e = contentWords(item.entry.question);
    let shared = 0;
    for (const w of q) if (e.has(w)) shared++;
    const ratio = shared / Math.max(1, Math.min(q.size, e.size));
    if (shared >= 2 && ratio >= 0.5) scored.push({ item, ratio, jaccard: shared / (q.size + e.size - shared) });
  }
  return scored.sort((a, b) => b.ratio - a.ratio || b.jaccard - a.jaccard || newestFirst(a.item, b.item)).slice(0, 2).map((s) => s.item);
}

// ---- the CLI's text ----

/** an entry as the CLI prints it: question, answer, who decided and recorded it, how far to trust it, what replaced it */
export function entryLines(item: SettledItem): string[] {
  const e = item.entry;
  const state = item.status === "current" ? "current" : item.status === "retracted" ? "retracted" : `superseded by ${item.replacedBy}`;
  const lines = [
    `${item.ref} (${state}) ${e.decidedOn}: ${e.question}`,
    ...e.answer.split("\n").map((l, i) => (i === 0 ? `  Answer: ${l}` : `    ${l}`)),
    `  Decided by ${e.decidedBy.join(", ")}; via ${e.via}; recorded by ${e.recordedBy}; ${e.confirmedBy ? `confirmed by ${e.confirmedBy}` : "unconfirmed"}`,
    `  Sources: ${e.sources.join(", ")}`,
  ];
  if (e.retracted) lines.push(`  Retracted by ${e.retracted.by} on ${e.retracted.at.slice(0, 10)}: ${e.retracted.why}`);
  if (e.supersedes.length) lines.push(`  Replaces: ${e.supersedes.join(", ")}`);
  if (e.related.length) lines.push(`  Related: ${e.related.join(", ")}`);
  if (e.tags?.length) lines.push(`  Tags: ${e.tags.join(", ")}`);
  return lines;
}
