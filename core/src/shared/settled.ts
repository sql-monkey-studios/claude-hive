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
  /** URLs, `owner/repo#n` refs, entry refs (`<scope>:D<n>`), or `chat:<ISO time>` for an answer given in a chat with no URL */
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
const CHAT_SOURCE = /^chat:(\S+)$/;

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

/** a source is a URL, an `owner/repo#n` ref, an entry ref, or `chat:<ISO time>` for an answer given in a chat with no URL (W9) */
const sourceProblem = (s: string): string | null => {
  if (s.length > 500) return "must be at most 500 characters";
  if (SOURCE.test(s) || parseRef(s)) return null;
  const chat = CHAT_SOURCE.exec(s);
  if (chat) return validIso(chat[1]!) ? null : "chat: needs an ISO time (chat:2026-12-05T10:30:00Z)";
  return "must be a URL, owner/repo#n, an entry ref or chat:<ISO time>";
};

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
  stringList(e.sources, "sources", 1, SOURCES_MAX, sourceProblem, out);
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
  const id = nextId(file);
  const ref = refOf(file.scope, id);
  const dropped: string[] = [];
  const supersedes = sameFileRefs(file, input.supersedes ?? [], dropped);
  const entry = buildEntry(id, now, input, supersedes);
  const entries = withLinks(file.entries, supersedes.map((r) => ({ ref: r, by: ref })), file.scope);
  return { file: { ...file, entries: [...entries, entry] }, ref, added: true, dropped };
}

const nextId = (file: SettledFile): string => `D${file.entries.reduce((m, e) => Math.max(m, idNumber(e.id)), 0) + 1}`;

/** `supersedes` with a same-scope ref canonicalised to the file's scope; a same-scope ref that names no entry is dropped (reported in `dropped`) */
function sameFileRefs(file: SettledFile, refs: string[], dropped: string[]): string[] {
  const out: string[] = [];
  for (const r of refs) {
    const p = parseRef(r);
    if (p && sameScope(p.scope, file.scope)) {
      if (!file.entries.some((e) => e.id === p.id)) dropped.push(r);
      else if (!out.includes(refOf(file.scope, p.id))) out.push(refOf(file.scope, p.id));
    } else if (!out.includes(r)) out.push(r);
  }
  return out;
}

/** the entry as it will be stored; throws, naming the entry and fields, when it would not parse */
function buildEntry(id: string, now: Date, input: EntryInput, supersedes: string[]): SettledEntry {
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
  return entry;
}

/** each same-scope target gets `supersededBy` set (one already superseded keeps its first replacement) */
function withLinks(entries: SettledEntry[], links: { ref: string; by: string }[], scope: string): SettledEntry[] {
  const by = new Map<string, string>();
  for (const l of links) {
    const p = parseRef(l.ref);
    if (p && sameScope(p.scope, scope) && !by.has(p.id)) by.set(p.id, l.by);
  }
  return entries.map((e) => (by.has(e.id) && e.supersededBy === null ? { ...e, supersededBy: by.get(e.id)! } : e));
}

/** what the token route's batch form takes: an entry, a batch-local `key` (never stored), and the scope it is for (the file's when absent) */
export interface BatchInput extends EntryInput {
  key?: string;
  scope?: string;
  /** the answer is being given now (`hive settled add`), not copied from an older record (an import): only this can go back to an earlier answer (#588). Never stored. */
  answeredNow?: boolean;
}

export interface BatchResult {
  file: SettledFile;
  /** one per input: its ref (the existing entry's when it was skipped), null for an input of another scope */
  refs: (string | null)[];
  /** false: skipped as a repeat (origin or sameAnswer) or for another scope */
  added: boolean[];
  /** one per input: null when its ref is current in the returned file (or it has none), else what replaced it (`replacedBy` null: it is retracted) */
  notCurrent: ({ replacedBy: string | null } | null)[];
  /** refs the batch could not use: same-file refs naming no entry, and `#key`s resolved to a confirmed entry that stays current */
  dropped: string[];
}

const BATCH_KEY = /^[a-z0-9-]{1,40}$/;

/**
 * The batch form of `record` (B3): ids in input order, `supersedes` may hold `"#<key>"` naming another input of the batch, in
 * either order. A pair lands in one commit with the older entry already superseded. Inputs for another scope are not written;
 * they only take part in the key check (a `#key` may name only an entry of its own scope). An input that repeats an `origin`
 * or is `sameAnswer` as an entry already there (or earlier in the batch) is skipped, and a `#key` naming it resolves to that
 * entry's ref (superseding it only when that entry is unconfirmed). The exception is going back to an earlier answer (#588):
 * an `answeredNow` input whose matches have all been replaced or retracted (as the file was, not counting this batch) is
 * recorded, unless it is dated before that happened or cites the very comment a match came from. Without the flag every match is a repeat: a skipped input leaves no trace, so its date cannot tell a later
 * answer from an import run twice. Throws on a bad or duplicate key, an unknown key, a cycle,
 * a cross-scope key, or an entry that would not parse; the file is never changed.
 */
export function recordMany(file: SettledFile, inputs: BatchInput[], now: Date): BatchResult {
  const keyAt = new Map<string, number>();
  inputs.forEach((inp, i) => {
    if (inp.key === undefined) return;
    if (!BATCH_KEY.test(inp.key)) throw new Error(`input ${i + 1}: key "${inp.key}" must be 1 to 40 characters of a-z, 0-9 and -`);
    if (keyAt.has(inp.key)) throw new Error(`duplicate key "${inp.key}"`);
    keyAt.set(inp.key, i);
  });
  const scopeOf = (i: number) => inputs[i]!.scope ?? file.scope;
  const keyed = (i: number) => (inputs[i]!.supersedes ?? []).filter((r) => r.startsWith("#")).map((r) => r.slice(1));
  const edges = inputs.map((_, i) =>
    keyed(i).map((k) => {
      const j = keyAt.get(k);
      if (j === undefined) throw new Error(`input ${i + 1}: unknown key "${k}" in supersedes`);
      if (!sameScope(scopeOf(i), scopeOf(j))) throw new Error(`input ${i + 1}: key "${k}" names an entry of another scope; a pair across scopes is two imports`);
      return j;
    }),
  );
  const state: number[] = inputs.map(() => 0);
  const visit = (i: number, path: number[]): void => {
    if (state[i] === 2) return;
    if (state[i] === 1) throw new Error(`cycle in supersedes keys: ${[...path.slice(path.indexOf(i)), i].map((x) => inputs[x]!.key).join(" -> ")}`);
    state[i] = 1;
    for (const j of edges[i]!) visit(j, [...path, i]);
    state[i] = 2;
  };
  inputs.forEach((_, i) => visit(i, []));

  // pass 1: which inputs are written, and their ids
  const known: Known[] = allEntries([file]).map((i) => ({ ...i.entry, ref: i.ref, replacedBy: i.replacedBy }));
  let next = Number(nextId(file).slice(1));
  const refs: (string | null)[] = [];
  const added: boolean[] = [];
  const ids: (string | null)[] = [];
  inputs.forEach((inp, i) => {
    ids.push(null);
    if (!sameScope(scopeOf(i), file.scope)) {
      refs.push(null);
      added.push(false);
      return;
    }
    let repeat = inp.origin !== undefined ? known.find((k) => k.origin === inp.origin) : undefined;
    if (!repeat) {
      const same = known.filter((k) => sameAnswer({ scope: file.scope, sources: k.sources, answer: k.answer, question: k.question }, { scope: file.scope, sources: inp.sources, answer: inp.answer, question: inp.question }));
      // sameAnswer ignores the question for an issue source, so another question's "Yes" on the ticket must not stand in for this one's
      const mine = same.filter((k) => fold(k.question) === fold(inp.question));
      const pool = mine.length ? mine : same;
      // the comment an entry already came from, added again, is that old answer read again, not a new one
      const reread = COMMENT_URL.test(inp.sources[0] ?? "") && same.some((k) => k.sources[0] === inp.sources[0]);
      const back = inp.answeredNow && !reread && pool.every((k) => inp.decidedOn >= goneSince(k, known));
      // one that still stands first, so the ref handed back is current whenever one is
      repeat = pool.find((k) => !k.retracted && !k.replacedBy) ?? (back ? undefined : pool.at(-1));
    }
    if (repeat) {
      refs.push(repeat.ref);
      added.push(false);
      return;
    }
    const id = `D${next++}`;
    ids[i] = id;
    refs.push(refOf(file.scope, id));
    added.push(true);
    known.push({
      ref: refOf(file.scope, id), replacedBy: null, retracted: null, question: inp.question, answer: inp.answer, sources: inp.sources, decidedOn: inp.decidedOn,
      confirmedBy: inp.confirmedBy, ...(inp.origin !== undefined ? { origin: inp.origin } : {}),
    });
  });

  // pass 2: resolve the keys now that every id exists, build the entries, set the old ones' supersededBy
  const dropped: string[] = [];
  const built: SettledEntry[] = [];
  const links: { ref: string; by: string }[] = [];
  inputs.forEach((inp, i) => {
    if (!added[i]) return;
    const sup: string[] = [];
    const plain: string[] = [];
    for (const r of inp.supersedes ?? []) {
      if (!r.startsWith("#")) {
        plain.push(r);
        continue;
      }
      const j = keyAt.get(r.slice(1))!;
      const ref = refs[j]!;
      if (!added[j] && known.find((k) => k.ref === ref)!.confirmedBy !== null) {
        dropped.push(`${r} names ${ref}, which is confirmed and stays current`);
        continue;
      }
      if (!sup.includes(ref)) sup.push(ref);
    }
    for (const r of sameFileRefs(file, plain, dropped)) if (!sup.includes(r)) sup.push(r);
    built.push(buildEntry(ids[i]!, now, inp, sup));
    for (const r of sup) links.push({ ref: r, by: refs[i]! });
  });
  const linkedFile = { ...file, entries: [...withLinks(file.entries, links, file.scope), ...withLinks(built, links, file.scope)] };
  const result = foldRepeats(linkedFile, new Set(built.map((e) => e.id)));
  const status = new Map(allEntries([result]).map((i) => [i.ref, i]));
  const notCurrent = refs.map((ref) => {
    const item = ref === null ? undefined : status.get(ref);
    return item && item.status !== "current" ? { replacedBy: item.replacedBy } : null;
  });
  return { file: result, refs, added, notCurrent, dropped };
}

/** a URL that points at one comment (or one place) rather than a whole issue */
const COMMENT_URL = /^https?:\/\/[^#\s]+#\S+$/;

/** what `recordMany` needs to know of an entry in the file, or of one the batch is about to write */
type Known = Pick<SettledEntry, "question" | "answer" | "sources" | "decidedOn" | "confirmedBy" | "origin" | "retracted"> & { ref: string; replacedBy: string | null };

/** the date `k` stopped being the answer: when it was retracted, else the date of the answer at the end of its replacements */
function goneSince(k: Known, known: Known[]): string {
  if (k.retracted) return k.retracted.at.slice(0, 10);
  const seen = new Set<Known>();
  let cur = k;
  while (!seen.has(cur)) {
    seen.add(cur);
    const next = known.find((x) => x.ref === cur.replacedBy);
    if (!next) break;
    cur = next;
  }
  return cur.decidedOn;
}

/**
 * One active answer per question: a new entry and a current one that ask the same question on the same ticket (sameQuestion)
 * leave only the newer (by decidedOn, then file order) current. An unconfirmed entry never replaces a confirmed one.
 */
function foldRepeats(file: SettledFile, fresh: Set<string>): SettledFile {
  const entries = file.entries.map((e) => ({ ...e }));
  const current = new Set(allEntries([file]).filter((i) => i.status === "current").map((i) => i.entry.id));
  entries.forEach((a, i) => {
    for (const b of entries.slice(i + 1)) {
      if (!current.has(a.id)) return;
      if (!current.has(b.id) || !(fresh.has(a.id) || fresh.has(b.id)) || !sameQuestion(a, b)) continue;
      const [older, newer] = a.decidedOn <= b.decidedOn ? [a, b] : [b, a];
      if (older.confirmedBy !== null && newer.confirmedBy === null) continue;
      older.supersededBy = refOf(file.scope, newer.id);
      // an entry that was already in the file keeps its own `supersedes`; readers follow either link
      if (fresh.has(newer.id)) newer.supersedes = [...newer.supersedes, refOf(file.scope, older.id)];
      current.delete(older.id);
    }
  });
  return { ...file, entries };
}

/**
 * The ids of an entry and of every older answer behind it in the file, however many replacements back. An entry already
 * retracted replaces nothing, so the walk stops there: what it once replaced stands (or fell) on its own.
 */
export function chainIds(file: SettledFile, id: string): Set<string> {
  const ids = new Set([id]);
  const inFile = (ref: string): string | null => {
    const p = parseRef(ref);
    return p && sameScope(p.scope, file.scope) ? p.id : null;
  };
  // a Set visits what is added while it is walked, so this follows the whole chain and ends on a cycle
  for (const cur of ids) {
    if (cur !== id && file.entries.find((e) => e.id === cur)?.retracted) continue;
    for (const e of file.entries) {
      if (e.id === cur) for (const r of e.supersedes) { const o = inFile(r); if (o) ids.add(o); }
      else if (e.supersededBy && inFile(e.supersededBy) === cur) ids.add(e.id);
    }
  }
  return ids;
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
 * Every entry of the files with its status. An entry is not current when it is retracted, when its `supersededBy` names an
 * entry that is not retracted, or when any entry in any file that is not retracted has it in `supersedes` (so an old answer
 * is never read as current, even between the two commits of a cross-file supersession). A retracted entry replaces
 * nothing: retracting a wrong replacement brings the old answer back (W1). A `supersededBy` naming an entry in no file read
 * still counts, since that entry may sit in a file not loaded.
 */
export function allEntries(files: SettledFile[]): SettledItem[] {
  const key = (scope: string, id: string) => `${scopeKey(scope)}:${id}`;
  const byKey = new Map<string, SettledEntry>();
  for (const f of files) for (const e of f.entries) byKey.set(key(f.scope, e.id), e);
  const replacer = new Map<string, string>();
  for (const f of files) {
    for (const e of f.entries) {
      if (e.retracted) continue;
      for (const r of e.supersedes) {
        const p = parseRef(r);
        if (p && !replacer.has(key(p.scope, p.id))) replacer.set(key(p.scope, p.id), refOf(f.scope, e.id));
      }
    }
  }
  const out: SettledItem[] = [];
  for (const f of files) {
    for (const e of f.entries) {
      let replacedBy: string | null = null;
      if (!e.retracted) {
        const by = e.supersededBy ? parseRef(e.supersededBy) : null;
        const target = by ? byKey.get(key(by.scope, by.id)) : undefined;
        if (e.supersededBy && !target?.retracted) replacedBy = e.supersededBy;
        replacedBy ??= replacer.get(key(f.scope, e.id)) ?? null;
      }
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

/** current entries of one scope that answer one question: the lead (newest confirmed) and the others, each marked */
export interface SettledGroup {
  lead: string;
  /** `older`: older than the lead; `unconfirmed`: newer than the lead but nobody confirmed it */
  also: { ref: string; kind: "older" | "unconfirmed" }[];
}

export interface SearchResult {
  hits: SettledItem[];
  /** the hits matched only some of the words (at least half): shown as partial matches */
  partial: boolean;
  /** same-question groups among the current hits (F3); the hits already have each group together, its lead first */
  groups: SettledGroup[];
}

const linked = (a: SettledItem, b: SettledItem): boolean =>
  a.entry.related.some((r) => {
    const p = parseRef(r);
    return !!p && sameScope(p.scope, b.scope) && p.id === b.entry.id;
  });

/**
 * Same-question groups among the current hits (F3): same-scope entries whose questions are strictly similar, or one of which
 * lists the other in `related` (a reworded `Prior decision:` the recorder did not supersede). The lead is the newest confirmed
 * member (the newest when none is confirmed); the hits are reordered so a group sits together at its first member's place.
 */
function grouped(hits: SettledItem[]): { hits: SettledItem[]; groups: SettledGroup[] } {
  const cur = hits.filter((h) => h.status === "current");
  const parent = cur.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  for (let i = 0; i < cur.length; i++) {
    for (let j = i + 1; j < cur.length; j++) {
      const a = cur[i]!;
      const b = cur[j]!;
      if (sameScope(a.scope, b.scope) && (linked(a, b) || linked(b, a) || similar(a.entry.question, [b], "strict").length > 0)) parent[root(j)] = root(i);
    }
  }
  const members = new Map<number, SettledItem[]>();
  cur.forEach((h, i) => members.set(root(i), [...(members.get(root(i)) ?? []), h]));
  const groupOf = new Map<string, SettledItem[]>();
  const groups: SettledGroup[] = [];
  for (const m of members.values()) {
    if (m.length < 2) continue;
    const byNew = [...m].sort(newestFirst);
    const lead = byNew.find((x) => x.entry.confirmedBy !== null) ?? byNew[0]!;
    const rest = byNew.filter((x) => x !== lead);
    const ordered = [lead, ...rest];
    for (const x of ordered) groupOf.set(x.ref, ordered);
    groups.push({ lead: lead.ref, also: rest.map((x) => ({ ref: x.ref, kind: newestFirst(x, lead) < 0 ? "unconfirmed" : "older" })) });
  }
  const out: SettledItem[] = [];
  const done = new Set<string>();
  for (const h of hits) {
    if (done.has(h.ref)) continue;
    for (const x of groupOf.get(h.ref) ?? [h]) {
      if (!done.has(x.ref)) out.push(x);
      done.add(x.ref);
    }
  }
  const at = new Map(out.map((h, i) => [h.ref, i]));
  groups.sort((a, b) => at.get(a.lead)! - at.get(b.lead)!);
  return { hits: out, groups };
}

/**
 * Case-insensitive search over question, answer and tags: every word must appear; when no entry has them all, entries
 * with at least half the words are the partial matches. Superseded and retracted entries only with `history`. Order:
 * the project's scope, then the hive's, then the others; newest first within each; entries that answer one question
 * together, the newest confirmed one first (`groups`).
 */
export function search(items: SettledItem[], words: string[], opts: SearchOptions = {}): SearchResult {
  const ws = [...new Set(words.flatMap(wordsOf))];
  if (!ws.length) return { hits: [], partial: false, groups: [] };
  const pool = items.filter((i) => opts.history || i.status === "current");
  const hay = (i: SettledItem) => `${i.entry.question}\n${i.entry.answer}\n${(i.entry.tags ?? []).join(" ")}`.toLowerCase();
  const scored = pool.map((item) => ({ item, n: ws.filter((w) => hay(item).includes(w)).length }));
  const order = (list: { item: SettledItem }[]) => rankedHits(list.map((s) => s.item), opts);
  const all = scored.filter((s) => s.n === ws.length);
  if (all.length) return { ...grouped(order(all)), partial: false };
  const some = scored.filter((s) => s.n > 0 && s.n * 2 >= ws.length);
  return { ...grouped(order(some)), partial: some.length > 0 };
}

/** the given project's scope first, then the hive's, then the others; newest first within each */
function rankedHits(list: SettledItem[], opts: SearchOptions): SettledItem[] {
  const rank = (i: SettledItem) => (opts.project && sameScope(i.scope, opts.project) ? 0 : i.scope === "hive" ? 1 : 2);
  return [...list].sort((a, b) => rank(a) - rank(b) || newestFirst(a, b));
}

/**
 * Every entry of the view with no words to match (the site's list): the current ones, or all with `history`, in `search`'s
 * order and with its same-question groups.
 */
export function browse(items: SettledItem[], opts: SearchOptions = {}): SearchResult {
  return { ...grouped(rankedHits(items.filter((i) => opts.history || i.status === "current"), opts)), partial: false };
}

/** the CLI's text for a search: each hit's lines, and under a group's lead one `also current, older: <ref>` line per other member (unconfirmed newer ones say so) */
export function searchLines(result: SearchResult): string[] {
  const lead = new Map(result.groups.map((g) => [g.lead, g]));
  return result.hits.flatMap((h) => [...entryLines(h), ...(lead.get(h.ref)?.also ?? []).map((a) => `  also current, ${a.kind}: ${a.ref}`)]);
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

/** the line the hub puts directly under the decision marker of the blocks it raises itself (the quiet clock; older releases also the verifying escalation), so recording them is skipped (F1) */
export const HUB_RAISED_MARK = "<!-- hive-hub-raised -->";
const HEAD = /^\*\*(Question|Context|Options|Recommended):\*\*(.*)$/i;
const BULLET = /^(?:[-*]|\d+[.)])\s+(.*)$/;
const FENCE = /^(```|~~~)/;
const isMark = (line: string) => line.trim() === MARK;

/** the block a text's newest marker opens: the same reading as the hub's parseDecisionBlock (hub/src/server/decision-block.ts), which cannot be imported here */
export function blockOf(text: string): SettledBlock | null {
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
 * The source a member's answer answered: the newest one written by a member (`members`, lowercased logins) at or before
 * `answerAt` (epoch seconds) that holds a decision marker. Sources run oldest first. As in the panel, the newest member source
 * with a marker decides, whether or not its block is complete.
 */
export function pairSource(sources: SettledSource[], members: ReadonlySet<string>, answerAt: number): SettledSource | null {
  for (let i = sources.length - 1; i >= 0; i--) {
    const s = sources[i]!;
    if (!s.by || !members.has(s.by.toLowerCase())) continue;
    if (s.at !== null && s.at > answerAt) continue;
    if (!s.text.split(/\r?\n/).some(isMark)) continue;
    return s;
  }
  return null;
}

/**
 * The block a member's answer answered: the block of `pairSource`. A marker whose block is incomplete means "being
 * rewritten" and gives null, never an older block.
 */
export function pairAnswer(sources: SettledSource[], members: ReadonlySet<string>, answerAt: number): SettledBlock | null {
  const s = pairSource(sources, members, answerAt);
  return s ? blockOf(s.text) : null;
}

const QUIET_QUESTION = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?, are you still working on #\d+\?$/;
const VERIFYING_QUESTION = /^Is #\d+ done: can it be closed, or what work is left\?$/;

/**
 * Whether the hub itself raised this block (F1): an operational question (is a claim still wanted, is a ticket done) that is
 * not a product call, so its answer is not recorded. By what the block is, never by who posted it (the hub posts as a login that
 * is also a hive account): the marker line directly under the newest decision marker, or, for blocks posted before the
 * marker existed, the question texts quietclock.ts and verifying.ts built then. A marker anywhere else, say quoted in Context,
 * does not count.
 */
export function isHubRaised(blockText: string): boolean {
  const lines = blockText.split(/\r?\n/);
  let start = -1;
  lines.forEach((l, i) => {
    if (isMark(l)) start = i;
  });
  if (start < 0) return false;
  if ((lines[start + 1] ?? "").trim() === HUB_RAISED_MARK) return true;
  const q = blockOf(blockText)?.question;
  return q !== undefined && (QUIET_QUESTION.test(q) || VERIFYING_QUESTION.test(q));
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

const PRIOR_LINE = /^\s*(?:[-*]\s+)?(?:\*\*)?Prior decision:(?:\*\*)?(.*)$/i;

/** whether a text has a `Prior decision:` line (a bullet and bold are allowed), whatever it cites */
export function hasPriorLine(text: string): boolean {
  return text.split(/\r?\n/).some((line) => PRIOR_LINE.test(line));
}

/** the refs a text cites as settled: those on `Prior decision: <ref>` lines, and a leading `Same as <ref>` */
export function priorRefs(text: string): string[] {
  const out: string[] = [];
  const add = (r: string[]) => r.forEach((x) => out.includes(x) || out.push(x));
  const lead = /^\s*Same as\s+(\S+)/i.exec(text);
  if (lead) add(refsIn(lead[1]!));
  for (const line of text.split(/\r?\n/)) {
    const m = PRIOR_LINE.exec(line);
    if (m) add(refsIn(m[1]!));
  }
  return out;
}

/** what a member's answer says, as the log records it */
export interface AnswerRead {
  answer: string;
  /** `accepted-recommendation` for a "Yes", `unprompted` for an answer given without a permission prompt (#642) */
  tags: string[];
  /** the ref a `Same as <ref>` answer points at: the recorder resolves it to that entry's answer */
  sameAs: string | null;
  /** the login a comment names, else null */
  by: string | null;
}

const YES = /^yes, go with the recommendation:\s*/i;

/** the line the hub ends an answer comment with when a member's session recorded it without a permission prompt (#642) */
export const UNPROMPTED_NOTE = "_Given in a member's own session without a permission prompt._";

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
 * A closing UNPROMPTED_NOTE (or `unprompted` on the event) says how the answer was given (#642): it is not part of the
 * answer, and tags it `unprompted`.
 */
export function answerOf(from: string | { verdict: "approve" | "deny"; reason: string | null; unprompted?: boolean }, block: SettledBlock | null = null): AnswerRead | null {
  if (typeof from !== "string") {
    if (from.verdict === "deny") return marked({ answer: declined(from.reason ?? ""), tags: [], sameAs: null, by: null }, from.unprompted);
    return from.reason === null && !block ? null : marked(answerFrom(from.reason ?? "", block, null), from.unprompted);
  }
  const whole = from.replace(/\r\n/g, "\n").trim();
  const tail = `\n\n${UNPROMPTED_NOTE}`;
  const noted = whole.endsWith(tail);
  const read = commentAnswer(noted ? whole.slice(0, -tail.length).trim() : whole, block);
  return read && marked(read, noted);
}

const marked = (read: AnswerRead, unprompted?: boolean): AnswerRead => (unprompted ? { ...read, tags: [...read.tags, "unprompted"] } : read);

/** `answerOf` for a comment's own words, its closing note already taken off */
function commentAnswer(body: string, block: SettledBlock | null): AnswerRead | null {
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

/** `<repo name>#<n>` of the issue a source points at, any comment anchor and the owner dropped; null when it points at anything else */
function issueKey(source: string | undefined): string | null {
  const s = (source ?? "").trim();
  const url = /^https?:\/\/github\.com\/[^/]+\/([^/]+)\/(?:issues|pull)\/(\d+)/i.exec(s);
  if (url) return `${url[1]!.toLowerCase()}#${url[2]}`;
  const short = /^[^/\s]+\/([^#\s]+)#(\d+)/.exec(s);
  if (short) return `${short[1]!.toLowerCase()}#${short[2]}`;
  return null;
}

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();
const fold = (s: string | undefined): string => collapse(s ?? "").toLowerCase();

/** the pieces of an entry (or an input) that decide whether two records say the same thing */
export interface SameAnswerFields {
  scope: string;
  sources: string[];
  answer: string;
  /** compared (whitespace collapsed, case folded) when the first source is not an issue */
  question?: string;
}

/**
 * The same scope, the same answer once whitespace is collapsed, and the same first source: an issue (anchor and owner dropped)
 * or, for anything else (a file URL, `chat:`, an entry ref), the same text and the same question, so two different questions
 * from one document with one answer are both kept (W7).
 */
export function sameAnswer(a: SameAnswerFields, b: SameAnswerFields): boolean {
  if (!sameScope(a.scope, b.scope) || collapse(a.answer) !== collapse(b.answer)) return false;
  const ka = issueKey(a.sources[0]);
  const kb = issueKey(b.sources[0]);
  if (ka !== null || kb !== null) return ka === kb;
  const plain = (s: string | undefined) => (s ?? "").trim().replace(/#.*$/, "").toLowerCase();
  return plain(a.sources[0]) === plain(b.sources[0]) && fold(a.question) === fold(b.question);
}

/** the same question (whitespace collapsed, case folded) asked on the same issue: wording alone is not enough, two tickets can ask "Should we build this now?" */
export function sameQuestion(a: { question: string; sources: string[] }, b: { question: string; sources: string[] }): boolean {
  const k = issueKey(a.sources[0]);
  return k !== null && k === issueKey(b.sources[0]) && fold(a.question) === fold(b.question);
}

// ---- the panel's guard ----

const STOP = new Set(["a", "an", "the", "is", "are", "was", "were", "be", "do", "does", "did", "we", "you", "i", "it", "of", "to", "for", "in", "on", "at", "and", "or", "this", "that", "should", "will", "can", "our", "with", "about", "so", "as", "if", "by", "us", "my", "your", "there", "what", "when", "where", "who", "whom", "whose", "which", "how", "why"]);

function contentWords(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of s.toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length < 2 || STOP.has(w)) continue;
    out.add(w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w);
  }
  return out;
}

export type SimilarMode = "strict" | "hint";

/**
 * The current entries a new question probably repeats, by content words (stop words and question words dropped). Best first
 * (closest wording, then newest), at most two. `"strict"` (the recorder, which may supersede an entry on it): at least two
 * words shared and shared words at least half of the shorter question's. `"hint"` (the panel, where a person decides): the
 * same, or one shared word when the shorter question has at most two words. A hint can therefore be wrong ("launch price"
 * against "launch date"); a strict miss is an accepted limit.
 */
export function similar(question: string, items: SettledItem[], mode: SimilarMode): SettledItem[] {
  const q = contentWords(question);
  const scored: { item: SettledItem; ratio: number; jaccard: number }[] = [];
  for (const item of items) {
    if (item.status !== "current") continue;
    const e = contentWords(item.entry.question);
    let shared = 0;
    for (const w of q) if (e.has(w)) shared++;
    const small = Math.min(q.size, e.size);
    const ratio = shared / Math.max(1, small);
    const enough = shared >= 2 || (mode === "hint" && shared >= 1 && small <= 2);
    if (enough && ratio >= 0.5) scored.push({ item, ratio, jaccard: shared / (q.size + e.size - shared) });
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
