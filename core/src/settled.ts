// `hive settled`: the hive's settled decisions log from a member's terminal or a hive session (#565, plan TD6).
//
//   search <words…> [--project <owner/repo>] [--history] [--json]
//       the local config clone's decisions/*.json, no hub call. Read-only.
//   show <ref> [--json]
//       one entry and its chain: what it replaced and what replaced it.
//   add (--question <q> | --question-file <f>) (--answer <a> | --answer-file <f>) --by <login>[,<login>] [--source <url|ref>] …
//       (--project <owner/repo> | --hive) [--date YYYY-MM-DD] [--via issue|chat|grill] [--supersedes <ref>] [--tag <t>]
//       one entry through the hub's token route; always unconfirmed (only as good as its source; a member can delete it on the site).
//   import <file.json>
//       up to 200 entries through the same route (the backfill).
//   backfill [--days 90] --out <file.json>
//       read-only: the answers the hub recorded on the hive's projects' issues, as a file `import` takes.
//
// Every subcommand takes `--in <owner/repo>` to say which hive when the machine serves several (`--hive` is the hive-wide scope of `add`).
// Exit 0 done, 1 failed, refused or bad usage (a failed batch exits 1 naming what landed).
import { join, resolve as resolvePath } from "node:path";
import { context, hubRequest, type ClaimOptions, type Ctx } from "./claim.js";
import { loadHive, readConfigSync } from "./config/load.js";
import type { Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { err, ok, type Result } from "./result.js";
import {
  ANSWER_MAX, QUESTION_MAX, allEntries, answerOf, blockOf, entryLines, isHubRaised, pairAnswer, pairSource, parseRef, parseSettledFile, refOf, sameAnswer, sameScope, scopeKey, search, searchLines,
  type EntryInput, type SettledFile, type SettledItem, type SettledSource,
} from "./shared/settled.js";

export interface SettledOptions extends ClaimOptions {
  /** the process environment */
  env: Record<string, string | undefined>;
}

/** how old the local clone may be before search says so */
export const STALE_SYNC_MS = 5 * 60_000;

// ---------- arguments ----------

export interface Parsed {
  words: string[];
  /** every value a flag was given, in order (a repeated flag keeps all) */
  flags: Map<string, string[]>;
  bools: Set<string>;
}

export function parseArgs(args: string[], values: string[], bools: string[]): Result<Parsed> {
  const flags = new Map<string, string[]>();
  const set = new Set<string>();
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (bools.includes(a)) set.add(a);
    else if (values.includes(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) return err(`${a} needs a value (for text with dollar signs, quotes or backticks use the -file form)`);
      flags.set(a, [...(flags.get(a) ?? []), v]);
    } else if (a.startsWith("--")) return err(`unknown option ${a}`);
    else words.push(a);
  }
  return ok({ words, flags, bools: set });
}

const one = (x: Parsed, name: string): string | undefined => x.flags.get(name)?.at(-1);

/** `--in`/`--project` as the context wants them (its `--hive` names the hive) */
function ctxFlags(x: Parsed): Record<string, string> {
  const inHive = one(x, "--in");
  const project = one(x, "--project");
  return { ...(inHive ? { "--hive": inHive } : {}), ...(project ? { "--project": project } : {}) };
}

// ---------- the local clone ----------

interface Loaded {
  files: SettledFile[];
  /** one line per file that does not parse */
  problems: string[];
}

/** every decisions/*.json of the hive's config clone; a file that does not parse is named and left out */
export function loadSettled(io: Io, p: Paths, hive: string): Loaded {
  const dir = join(p.config(hive), "decisions");
  const names = io.list(dir);
  if (!names.ok) return { files: [], problems: [] };
  const files: SettledFile[] = [];
  const problems: string[] = [];
  for (const n of names.value.filter((x) => /\.json$/i.test(x))) {
    const raw = io.readFile(join(dir, n));
    if (!raw.ok) {
      problems.push(`decisions/${n} could not be read: ${raw.error}`);
      continue;
    }
    const parsed = parseSettledFile(raw.value);
    if (parsed.ok) files.push(parsed.value);
    else problems.push(`decisions/${n} is not a valid settled file: ${parsed.error}`);
  }
  return { files, problems };
}

const minutesText = (ms: number): string => {
  const m = Math.floor(ms / 60_000);
  return m < 120 ? `${m} minutes` : `${Math.floor(m / 60)} hours`;
};

/** the line search starts with when the clone is old (or was never synced), else null */
function syncNote(io: Io, p: Paths, hive: string): string | null {
  const at = readConfigSync(io, p, hive)?.fetchedAt ?? null;
  if (at === null) return "note: this machine has no record of syncing the hive's config, so answers recorded since it was cloned may be missing.";
  const age = io.now() - at;
  return age > STALE_SYNC_MS ? `note: this machine last synced the hive's config ${minutesText(age)} ago, so answers recorded since may be missing.` : null;
}

const fail = (o: SettledOptions, msg: string): number => {
  o.say(msg);
  return 1;
};

// ---------- search and show ----------

const USAGE_SEARCH = "usage: hive settled search <words…> [--project <owner/repo>] [--history] [--json]";
const USAGE_SHOW = "usage: hive settled show <ref> [--json]   (a ref is <owner/repo>:D<n> or hive:D<n>)";

async function searchCmd(io: Io, p: Paths, args: string[], o: SettledOptions): Promise<number> {
  const x = parseArgs(args, ["--project", "--in"], ["--history", "--json"]);
  if (!x.ok) return fail(o, `${x.error}\n${USAGE_SEARCH}`);
  if (!x.value.words.length) return fail(o, USAGE_SEARCH);
  const ctx = await context(io, p, o, ctxFlags(x.value), false, false);
  if (!ctx.ok) return fail(o, ctx.error);
  const { hive, project } = ctx.value;
  const loaded = loadSettled(io, p, hive);
  const result = search(allEntries(loaded.files), x.value.words, { history: x.value.bools.has("--history"), ...(project ? { project } : {}) });
  const note = syncNote(io, p, hive);
  const exit = loaded.problems.length ? 1 : 0;
  if (x.value.bools.has("--json")) {
    o.say(
      JSON.stringify({
        hive,
        query: x.value.words,
        partial: result.partial,
        hits: result.hits.map((h) => ({ ref: h.ref, status: h.status, replacedBy: h.replacedBy, entry: h.entry })),
        groups: result.groups,
        problems: loaded.problems,
        syncNote: note,
      }),
    );
    return exit;
  }
  if (note) o.say(note);
  for (const l of loaded.problems) o.say(l);
  const words = x.value.words.join(" ");
  if (!result.hits.length) o.say(`no settled decision matches "${words}"`);
  else {
    if (result.partial) o.say(`no settled decision matches all of "${words}"; partial matches:`);
    for (const l of searchLines(result)) o.say(l);
  }
  return exit;
}

/** the entries a ref's chain runs through, nearest first: what an entry replaced (every depth), or what replaced it (every depth) */
function chainOf(items: SettledItem[], start: SettledItem): { replaces: SettledItem[]; replacedBy: SettledItem[] } {
  const key = (ref: string): string | null => {
    const r = parseRef(ref);
    return r ? `${scopeKey(r.scope)}:${r.id}` : null;
  };
  const byKey = new Map(items.map((i) => [key(i.ref)!, i]));
  const seen = new Set([key(start.ref)!]);
  const replaces: SettledItem[] = [];
  const older = (i: SettledItem): SettledItem[] => {
    const refs = new Set(i.entry.supersedes);
    for (const other of items) if (other.replacedBy && key(other.replacedBy) === key(i.ref)) refs.add(other.ref);
    return [...refs].map((r) => byKey.get(key(r) ?? "")).filter((x): x is SettledItem => x !== undefined);
  };
  const queue = [start];
  while (queue.length) {
    for (const x of older(queue.shift()!)) {
      const k = key(x.ref)!;
      if (seen.has(k)) continue;
      seen.add(k);
      replaces.push(x);
      queue.push(x);
    }
  }
  const replacedBy: SettledItem[] = [];
  for (let cur: SettledItem | undefined = start; cur?.replacedBy; ) {
    const next: SettledItem | undefined = byKey.get(key(cur.replacedBy) ?? "");
    if (!next || seen.has(key(next.ref)!)) break;
    seen.add(key(next.ref)!);
    replacedBy.push(next);
    cur = next;
  }
  return { replaces, replacedBy };
}

async function showCmd(io: Io, p: Paths, args: string[], o: SettledOptions): Promise<number> {
  const x = parseArgs(args, ["--in"], ["--json"]);
  if (!x.ok) return fail(o, `${x.error}\n${USAGE_SHOW}`);
  if (x.value.words.length !== 1) return fail(o, USAGE_SHOW);
  const want = parseRef(x.value.words[0]!);
  if (!want) return fail(o, `${x.value.words[0]} is not a ref: ${USAGE_SHOW}`);
  const ctx = await context(io, p, o, ctxFlags(x.value), false, false);
  if (!ctx.ok) return fail(o, ctx.error);
  const loaded = loadSettled(io, p, ctx.value.hive);
  const items = allEntries(loaded.files);
  const item = items.find((i) => sameScope(i.scope, want.scope) && i.entry.id === want.id);
  for (const l of loaded.problems) o.say(l);
  if (!item) return fail(o, `no settled decision ${refOf(want.scope, want.id)}`);
  const chain = chainOf(items, item);
  if (x.value.bools.has("--json")) {
    const flat = (i: SettledItem) => ({ ref: i.ref, status: i.status, replacedBy: i.replacedBy, ...i.entry });
    o.say(JSON.stringify({ ...flat(item), chain: { replaces: chain.replaces.map(flat), replacedBy: chain.replacedBy.map(flat) } }));
    return loaded.problems.length ? 1 : 0;
  }
  for (const l of entryLines(item)) o.say(l);
  const section = (title: string, list: SettledItem[]) => {
    if (!list.length) return;
    o.say(`${title}:`);
    for (const i of list) for (const l of entryLines(i)) o.say(`  ${l}`);
  };
  section("Replaces", chain.replaces);
  section("Replaced by", chain.replacedBy);
  return loaded.problems.length ? 1 : 0;
}

// ---------- the hub's token route ----------

/** the most entries one import may hold (TD5) */
export const MAX_IMPORT = 200;

/** what the hub's POST /settled answers on a 200 */
interface ImportReply {
  refs: string[];
  skipped: { entry: number; ref: string }[];
  batch: string;
  failed?: { file: string; error: string }[];
  notes?: string[];
}

/** a context's error, with the hive picker named the way `hive settled` spells it */
const ctxError = (e: string): string => e.replaceAll("--hive <owner/repo>", "--in <owner/repo>");

function jsonOf(body: string): Record<string, unknown> | undefined {
  try {
    const j = JSON.parse(body);
    return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** why the hub's answer to the token route was not the one wanted, as a line for the member (every line says nothing was recorded) */
function refusal(ctx: Ctx, status: number, error: string): string {
  switch (status) {
    case 400:
      return `the hub refused it: ${error}; nothing was recorded.`;
    case 401:
      return "the hub did not accept your GitHub sign-in: run `gh auth login` and try again. Nothing was recorded.";
    case 403:
      return `the hub says ${ctx.login} is not a member of ${ctx.hive}: only collaborators on the hive's config repo can record decisions. Nothing was recorded.`;
    case 404:
      return `the hub does not serve the settled log for ${ctx.hive} (an older hub release, or not this hive's hub). Nothing was recorded.`;
    case 413:
      return `the hub says the request is too large (${error || "256 KB at most"}): split the file. Nothing was recorded.`;
    case 502:
      return `the hub could not write to GitHub just now (${error || "502"}); nothing was recorded. Try again in a minute.`;
    default:
      return `the hub answered ${status}${error ? `: ${error}` : ""}; nothing was recorded.`;
  }
}

/** one POST of entries to the token route: the hub's reply, or the line to show */
async function postEntries(io: Io, ctx: Ctx, entries: unknown[]): Promise<Result<ImportReply>> {
  const res = await hubRequest(io, ctx, "POST", "/settled", { entries });
  if (!res.ok) return res;
  const j = jsonOf(res.value.body);
  if (res.value.status !== 200) return err(refusal(ctx, res.value.status, typeof j?.error === "string" ? j.error : ""));
  if (!j || !Array.isArray(j.refs) || !Array.isArray(j.skipped)) return err("the hub's answer was not what the settled route sends (an older hub release?); the entries may or may not be recorded: search before trying again.");
  return ok(j as unknown as ImportReply);
}

/** what landed, entry by entry when the hub's answer can be lined up with the request, else as lists */
function sayReply(o: SettledOptions, reply: ImportReply, sent: number): void {
  const skipped = new Map(reply.skipped.map((s) => [s.entry, s.ref]));
  if (!reply.failed?.length && reply.refs.length + skipped.size === sent) {
    let next = 0;
    for (let i = 1; i <= sent; i++) o.say(skipped.has(i) ? `entry ${i}: already recorded as ${skipped.get(i)}` : `entry ${i}: ${reply.refs[next++]}`);
  } else {
    for (const ref of reply.refs) o.say(`recorded ${ref}`);
    for (const s of reply.skipped) o.say(`entry ${s.entry}: already recorded as ${s.ref}`);
  }
  for (const f of reply.failed ?? []) o.say(`FAILED ${f.file}: ${f.error}`);
  for (const n of reply.notes ?? []) o.say(`note: ${n}`);
}

// ---------- add ----------

const USAGE_ADD =
  "usage: hive settled add (--question <q> | --question-file <f>) (--answer <a> | --answer-file <f>) --by <login>[,<login>] [--source <url|ref>] … (--project <owner/repo> | --hive) [--date YYYY-MM-DD] [--via issue|chat|grill] [--supersedes <ref>] [--tag <t>]";
const ADD_VIAS = ["issue", "chat", "grill"];

/** a text file's words: one trailing newline (the heredoc's) dropped, nothing else touched */
export function readText(io: Io, cwd: string, file: string, what: string): Result<string> {
  const r = io.readFile(resolvePath(cwd, file));
  if (!r.ok) return err(`cannot read ${what} ${file}: ${r.error}`);
  return ok(r.value.replace(/\r?\n$/, ""));
}

/** a field given inline or as a file (exactly one of them), as the words */
function textField(io: Io, cwd: string, x: Parsed, name: "question" | "answer"): Result<string> {
  const inline = x.flags.get(`--${name}`);
  const file = x.flags.get(`--${name}-file`);
  if (inline && file) return err(`give --${name} or --${name}-file, not both`);
  if (!inline && !file) return err(`hive settled add needs --${name} or --${name}-file`);
  const text = inline ? ok(inline.at(-1)!) : readText(io, cwd, file!.at(-1)!, `the ${name} file`);
  if (!text.ok) return text;
  if (!text.value.trim()) return err(`the ${name}${file ? ` file ${file.at(-1)}` : ""} is empty.`);
  const max = name === "question" ? QUESTION_MAX : ANSWER_MAX;
  if (text.value.length > max) return err(`the ${name} is ${text.value.length} characters; the log takes at most ${max}: say it shorter, and give the issue in --source.`);
  if (name === "question" && /[\r\n]/.test(text.value)) return err("the question must be one line.");
  return text;
}

const listOf = (x: Parsed, name: string, split = false): string[] => [...new Set((x.flags.get(name) ?? []).flatMap((v) => (split ? v.split(",") : [v])).map((v) => v.trim()).filter(Boolean))];

async function addCmd(io: Io, p: Paths, args: string[], o: SettledOptions): Promise<number> {
  const x = parseArgs(args, ["--question", "--question-file", "--answer", "--answer-file", "--by", "--source", "--project", "--date", "--via", "--supersedes", "--tag", "--in"], ["--hive"]);
  if (!x.ok) return fail(o, `${x.error}\n${USAGE_ADD}`);
  const q = textField(io, o.cwd, x.value, "question");
  if (!q.ok) return fail(o, q.error);
  const a = textField(io, o.cwd, x.value, "answer");
  if (!a.ok) return fail(o, a.error);
  const by = listOf(x.value, "--by", true);
  if (!by.length) return fail(o, `hive settled add needs --by <login>[,<login>]: who decided it.`);
  const hiveScope = x.value.bools.has("--hive");
  const project = one(x.value, "--project");
  if (hiveScope === (project !== undefined)) return fail(o, hiveScope ? "give --project <owner/repo> or --hive, not both." : "hive settled add needs --project <owner/repo> or --hive (the hive-wide scope).");
  const via = one(x.value, "--via") ?? "issue";
  if (!ADD_VIAS.includes(via)) return fail(o, `--via must be issue, chat or grill (the hub's recorder owns hub and call, and import owns backfill); got ${via}.`);
  const date = one(x.value, "--date") ?? new Date(io.now()).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return fail(o, `--date must be a date, YYYY-MM-DD; got ${date}.`);
  const supersedes = listOf(x.value, "--supersedes");
  for (const r of supersedes) if (!parseRef(r)) return fail(o, `--supersedes ${r} is not a ref: use <owner/repo>:D<n> or hive:D<n>.`);
  let sources = listOf(x.value, "--source");
  if (!sources.length) {
    if (via !== "chat") return fail(o, "hive settled add needs a --source: the issue or comment URL (or owner/repo#n) the answer came from. Only --via chat may leave it out.");
    sources = [`chat:${new Date(io.now()).toISOString()}`];
  }
  const ctx = await context(io, p, o, ctxFlags(x.value), !hiveScope);
  if (!ctx.ok) return fail(o, ctxError(ctx.error));
  const tags = listOf(x.value, "--tag");
  const entry = {
    decidedOn: date, question: q.value, answer: a.value, decidedBy: by, via, sources, scope: hiveScope ? "hive" : ctx.value.project!,
    ...(supersedes.length ? { supersedes } : {}), ...(tags.length ? { tags } : {}),
    // given now, not copied from an older record: going back to an earlier answer is recorded (#588)
    answeredNow: true,
  };
  const r = await postEntries(io, ctx.value, [entry]);
  if (!r.ok) return fail(o, r.error);
  const skipped = r.value.skipped[0];
  if (skipped) o.say(`already recorded as ${skipped.ref}: nothing was added.`);
  else o.say(`recorded ${r.value.refs[0]} (unconfirmed: only as good as its source; a member can delete it on the hive's site).`);
  for (const f of r.value.failed ?? []) o.say(`FAILED ${f.file}: ${f.error}`);
  for (const n of r.value.notes ?? []) o.say(`note: ${n}`);
  return r.value.failed?.length ? 1 : 0;
}

// ---------- import ----------

const USAGE_IMPORT = "usage: hive settled import <file.json>   (a list of entries, or {\"entries\": [...]}; at most 200)";

async function importCmd(io: Io, p: Paths, args: string[], o: SettledOptions): Promise<number> {
  const x = parseArgs(args, ["--in"], []);
  if (!x.ok) return fail(o, `${x.error}\n${USAGE_IMPORT}`);
  if (x.value.words.length !== 1) return fail(o, USAGE_IMPORT);
  const file = x.value.words[0]!;
  const text = io.readFile(resolvePath(o.cwd, file));
  if (!text.ok) return fail(o, `cannot read ${file}: ${text.error}`);
  let doc: unknown;
  try {
    doc = JSON.parse(text.value);
  } catch {
    return fail(o, `${file} is not JSON.`);
  }
  const entries = Array.isArray(doc) ? doc : doc && typeof doc === "object" ? (doc as { entries?: unknown }).entries : undefined;
  if (!Array.isArray(entries)) return fail(o, `${file} must be a list of entries, or {"entries": [...]}.`);
  if (!entries.length) return fail(o, `${file} holds no entries.`);
  if (entries.length > MAX_IMPORT) return fail(o, `${file} holds ${entries.length} entries; at most ${MAX_IMPORT} go in one import: split it.`);
  const ctx = await context(io, p, o, ctxFlags(x.value), false);
  if (!ctx.ok) return fail(o, ctxError(ctx.error));
  // a file is a copy of older records: only `add` says an answer is being given now (#588)
  const records = entries.map((e: unknown) => {
    if (!e || typeof e !== "object" || Array.isArray(e)) return e;
    const { answeredNow: _, ...rest } = e as Record<string, unknown>;
    return rest;
  });
  const r = await postEntries(io, ctx.value, records);
  if (!r.ok) return fail(o, r.error);
  sayReply(o, r.value, entries.length);
  o.say(`batch ${r.value.batch}: every entry is unconfirmed: only as good as its source; a member can delete one on the hive's site.`);
  if (r.value.failed?.length) {
    o.say(`${r.value.refs.length} of ${entries.length} entries landed; the files above failed: fix them and run the same import again (what landed is skipped).`);
    return 1;
  }
  return 0;
}

// ---------- backfill ----------

const USAGE_BACKFILL = "usage: hive settled backfill [--days 90] --out <file.json>";
const DEFAULT_DAYS = 90;

/** what `import` takes for one answer the hub recorded on an issue (the route reads no more than this) */
type BackfillEntry = Pick<EntryInput, "decidedOn" | "question" | "answer" | "decidedBy" | "via" | "sources" | "tags"> & { scope: string };

interface BackfillCounts {
  project: string;
  issues: number;
  /** answer comments by the hub's own login */
  answers: number;
  entries: number;
  /** `Decision (via site, …)` or `**Declined** by` comments by anyone but the hub's login */
  forged: number;
  /** an `Approve? …` ticket: its answer binds that one ticket */
  approve: number;
  /** a block the hub raised itself (the quiet clock; older releases also the verifying escalation) */
  hubRaised: number;
  /** an answer with no decision block before it */
  unpaired: number;
  /** `Same as <ref>`: the recorder resolves it, a backfill cannot */
  sameAs: number;
  error?: string;
}

/** a question cut at a word to at most `max` characters, ending `…` (the recorder's clip, hub/src/server/settled.ts) */
function clipQuestion(q: string, max = QUESTION_MAX): string {
  const one = q.replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  const cut = one.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > max / 2 ? cut.slice(0, at) : cut).trimEnd()}…`;
}

/** an answer cut so it and the pointer to the issue fit in `max` characters */
function clipAnswer(a: string, url: string, max = ANSWER_MAX): string {
  if (a.length <= max) return a;
  const tail = `… (full answer on ${url})`;
  return `${a.slice(0, max - tail.length).trimEnd()}${tail}`;
}

interface GhComment {
  by: string;
  body: string;
  at: string;
  url: string;
}
interface GhIssue {
  number: number;
  title: string;
  body: string | null;
  url: string;
  by: string | null;
  at: string;
  comments: number;
  pull: boolean;
}

/** gh's --jq prints one JSON object per line (per page): the lines as objects */
function jsonLines<T>(text: string): Result<T[]> {
  try {
    return ok(text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T));
  } catch {
    return err("GitHub's answer was not what was asked for (not JSON lines)");
  }
}

async function readIssues(ctx: Ctx, repo: string, since: string): Promise<Result<GhIssue[]>> {
  const r = await ctx.gh.api(
    ctx.login, "--paginate", `repos/${repo}/issues?state=all&since=${since}&per_page=100`, "--jq",
    ".[] | {number, title, body, url: .html_url, by: .user.login, at: .created_at, comments, pull: (.pull_request != null)}",
  );
  return r.ok ? jsonLines<GhIssue>(r.value) : r;
}

async function readComments(ctx: Ctx, repo: string, n: number): Promise<Result<GhComment[]>> {
  const r = await ctx.gh.api(ctx.login, "--paginate", `repos/${repo}/issues/${n}/comments?per_page=100`, "--jq", ".[] | {by: .user.login, body: .body, at: .created_at, url: .html_url}");
  return r.ok ? jsonLines<GhComment>(r.value) : r;
}

const seconds = (iso: string): number | null => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
};

/**
 * The hub's own answer comments on one project's issues, as entries. A `Decision (via site, <login>): …` or `**Declined** by @<login>`
 * comment counts only when the hub's own login wrote it (W6): some projects are public, and anyone may type those words.
 */
async function backfillProject(ctx: Ctx, repo: string, since: string, hubLogin: string, members: Set<string>, existing: SettledItem[]): Promise<{ counts: BackfillCounts; entries: BackfillEntry[]; already: { index: number; ref: string }[] }> {
  const counts: BackfillCounts = { project: repo, issues: 0, answers: 0, entries: 0, forged: 0, approve: 0, hubRaised: 0, unpaired: 0, sameAs: 0 };
  const entries: BackfillEntry[] = [];
  const issues = await readIssues(ctx, repo, since);
  if (!issues.ok) return { counts: { ...counts, error: issues.error }, entries, already: [] };
  const hub = hubLogin.toLowerCase();
  for (const issue of issues.value.filter((i) => !i.pull)) {
    counts.issues++;
    if (issue.comments === 0) continue;
    const comments = await readComments(ctx, repo, issue.number);
    if (!comments.ok) return { counts: { ...counts, error: comments.error }, entries, already: [] };
    const sources: SettledSource[] = [{ text: issue.body ?? "", at: seconds(issue.at), by: issue.by }, ...comments.value.map((c) => ({ text: c.body, at: seconds(c.at), by: c.by }))];
    for (const c of comments.value) {
      const read = answerOf(c.body);
      if (!read) continue;
      if (c.by.toLowerCase() !== hub) {
        counts.forged++;
        continue;
      }
      counts.answers++;
      if (/^\s*Approve\?/.test(issue.title)) {
        counts.approve++;
        continue;
      }
      const at = seconds(c.at);
      if (at === null) continue;
      const block = pairAnswer(sources, members, at);
      if (!block) {
        counts.unpaired++;
        continue;
      }
      if (isHubRaised(pairSource(sources, members, at)!.text)) {
        counts.hubRaised++;
        continue;
      }
      // the same reading the recorder makes, so a re-run after the recorder took an answer finds it already there
      const answer = answerOf(c.body, block)!;
      if (answer.sameAs) {
        counts.sameAs++;
        continue;
      }
      entries.push({
        decidedOn: c.at.slice(0, 10), question: clipQuestion(block.question), answer: clipAnswer(answer.answer, issue.url), decidedBy: [answer.by ?? hubLogin], via: "backfill",
        sources: [issue.url, c.url], scope: repo, ...(answer.tags.length ? { tags: answer.tags } : {}),
      });
      counts.entries++;
    }
  }
  const already = entries.flatMap((e, i) => {
    const same = existing.find((x) => sameAnswer({ scope: e.scope, sources: e.sources, answer: e.answer, question: e.question }, { scope: x.scope, sources: x.entry.sources, answer: x.entry.answer, question: x.entry.question }));
    return same ? [{ index: i, ref: same.ref }] : [];
  });
  return { counts, entries, already };
}

async function backfillCmd(io: Io, p: Paths, args: string[], o: SettledOptions): Promise<number> {
  const x = parseArgs(args, ["--days", "--out", "--in"], []);
  if (!x.ok) return fail(o, `${x.error}\n${USAGE_BACKFILL}`);
  const out = one(x.value, "--out");
  if (!out || x.value.words.length) return fail(o, USAGE_BACKFILL);
  const daysText = one(x.value, "--days") ?? String(DEFAULT_DAYS);
  if (!/^\d+$/.test(daysText) || Number(daysText) < 1 || Number(daysText) > 3650) return fail(o, `--days must be a whole number of days, 1 to 3650; got ${daysText}.`);
  const days = Number(daysText);
  const ctx = await context(io, p, o, ctxFlags(x.value), false);
  if (!ctx.ok) return fail(o, ctxError(ctx.error));
  const cfg = loadHive(io, p, ctx.value.hive);
  if (!cfg.ok) return fail(o, `the config of ${ctx.value.hive} is unreadable on this machine: ${cfg.error}`);

  // who wrote the comments: only the hub's own login counts (W6)
  const info = await hubRequest(io, ctx.value, "GET", "/settled/info");
  if (!info.ok) return fail(o, info.error);
  const j = jsonOf(info.value.body);
  const hubLogin = typeof j?.hubLogin === "string" ? j.hubLogin : "";
  if (info.value.status !== 200 || !hubLogin) {
    return fail(o, `could not learn the hub's own login (the hub answered ${info.value.status}${typeof j?.error === "string" ? `: ${j.error}` : ""}), so a forged answer comment could not be told from a real one. Nothing was written.`);
  }

  const loaded = loadSettled(io, p, ctx.value.hive);
  for (const l of loaded.problems) o.say(l);
  const existing = allEntries(loaded.files);
  const since = new Date(io.now() - days * 86_400_000).toISOString();
  const members = new Set([...Object.keys(cfg.value.accounts), ctx.value.login, hubLogin].map((l) => l.toLowerCase()));

  const summary: BackfillCounts[] = [];
  const entries: BackfillEntry[] = [];
  const alreadyRecorded: { entry: number; ref: string }[] = [];
  for (const proj of cfg.value.projects) {
    const r = await backfillProject(ctx.value, proj.repo, since, hubLogin, members, existing);
    summary.push(r.counts);
    for (const a of r.already) alreadyRecorded.push({ entry: entries.length + a.index + 1, ref: a.ref });
    entries.push(...r.entries);
  }

  for (const c of summary) {
    if (c.error) {
      o.say(`${c.project}: could not read its issues (${c.error})`);
      continue;
    }
    const skipped = [c.approve && `${c.approve} Approve? ticket${c.approve === 1 ? "" : "s"}`, c.hubRaised && `${c.hubRaised} hub-raised`, c.unpaired && `${c.unpaired} with no decision block`, c.sameAs && `${c.sameAs} "Same as"`].filter(Boolean);
    o.say(
      `${c.project}: ${c.issues} issues read, ${c.entries} entr${c.entries === 1 ? "y" : "ies"}${c.forged ? `, ${c.forged} forged answer comment${c.forged === 1 ? "" : "s"} ignored` : ""}${skipped.length ? `; skipped ${skipped.join(", ")}` : ""}`,
    );
  }
  if (alreadyRecorded.length) o.say(`${alreadyRecorded.length} already in the log (import will skip them): ${alreadyRecorded.map((a) => `entry ${a.entry} is ${a.ref}`).join("; ")}`);

  const doc = { generatedAt: new Date(io.now()).toISOString(), hive: ctx.value.hive, hubLogin, days, summary, alreadyRecorded, entries };
  const w = io.writeFile(resolvePath(o.cwd, out), `${JSON.stringify(doc, null, 2)}\n`);
  if (!w.ok) return fail(o, `cannot write ${out}: ${w.error}`);
  o.say(`wrote ${entries.length} entr${entries.length === 1 ? "y" : "ies"} to ${out}. Review them (drop what is not a settled answer), then \`hive settled import ${out}\`${entries.length > MAX_IMPORT ? ` in files of at most ${MAX_IMPORT}` : ""}.`);
  return summary.some((c) => c.error) || loaded.problems.length ? 1 : 0;
}

// ---------- the command ----------

export async function settledCommand(io: Io, p: Paths, args: string[], o: SettledOptions): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "search":
      return searchCmd(io, p, rest, o);
    case "show":
      return showCmd(io, p, rest, o);
    case "add":
      return addCmd(io, p, rest, o);
    case "import":
      return importCmd(io, p, rest, o);
    case "backfill":
      return backfillCmd(io, p, rest, o);
    default:
      return fail(o, "usage: hive settled search <words…> | show <ref> | add … | import <file.json> | backfill --out <file.json>");
  }
}

