// The Decisions panel from a member's own terminal (#564): `hive decisions` and `hive decide`.
//
//   decisions [--project P] [--hive H] [--item <n>] [--json]
//       the project's open panel items, as the tab lists them, and a snapshot of what the hub sent (below). With --item, that one
//       item read fresh from GitHub, refreshing its snapshot entry. Read-only, so a hive session may run it.
//   decide <n> --project P (--yes | --option <i> | --answer-file F | --approve [--note-file F] | --deny [--note-file F])
//       one answer, through the hub's own store.decide (the same `expect` check, the same comment and relabel as a tab answer).
//       --unprompted is added by the member plugin's hook when it ran the command without a prompt (#642): the comment says so.
//
// Every answer needs the item in the snapshot `hive decisions` wrote, and the verb must fit the item's kind: --yes, --option and
// --answer-file answer a question that has a decision block; --approve and --deny answer a suggestion. `expect` is never typed by
// anyone: --yes sends the snapshot's recommendation and --option the snapshot's option text, byte for byte, so a block that moved
// since the member saw it is the hub's 409, not a wrong answer. --option counts from 1, the way the options are shown; the hub's
// index counts from 0, and the conversion is made in one place (optionBody).
//
// Exit 0: answered (or listed); 1: refused, failed or bad usage; 3: the item changed since it was shown (its snapshot entry is
// refreshed: ask again); 4: it is gone (answered elsewhere) or someone is answering it right now.
import { join, resolve as resolvePath } from "node:path";
import { context, hubRequest, type ClaimOptions, type Ctx } from "./claim.js";
import type { Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { slugDir } from "./paths.js";
import { err, ok, type Result } from "./result.js";
import { DECISION_BUSY, DECISION_CHANGED, DECISION_NOT_WAITING, DECISION_TEXT_MAX, recommendedOption } from "./shared/decisions.js";

export interface DecisionBlock {
  question: string;
  context: string;
  options: string[];
  recommended: string;
}
/** one panel item, as the hub sends it (only what the terminal reads) */
export interface DecisionItem {
  kind: "question" | "suggestion";
  number: number;
  title: string;
  url: string;
  author: string | null;
  channel: string | null;
  quote: string;
  block: DecisionBlock | null;
}

export interface DecideOptions extends ClaimOptions {
  /** the process environment: HIVE_SESSION says this is a hive session */
  env: Record<string, string | undefined>;
}

// ---------- the snapshot ----------

interface Snapshot {
  version: 1;
  hive: string;
  project: string;
  login: string;
  at: number;
  unread: boolean;
  items: DecisionItem[];
}

/** where `hive decisions` keeps what the hub sent: one file per hive, login and project (the project as the hive spells it) */
export const snapshotPath = (p: Paths, hive: string, login: string, project: string) =>
  join(p.cache, "decisions", slugDir(hive), login.toLowerCase(), `${slugDir(project).toLowerCase()}.json`);

function readSnapshot(io: Io, file: string): Snapshot | null {
  const r = io.readFile(file);
  if (!r.ok) return null;
  try {
    const s = JSON.parse(r.value) as Snapshot;
    return s && s.version === 1 && Array.isArray(s.items) ? s : null;
  } catch {
    return null;
  }
}

function writeSnapshot(io: Io, file: string, s: Snapshot): void {
  io.writeFile(file, JSON.stringify(s, null, 2) + "\n");
}

/** the snapshot with one item put in (replacing the same number, else last) or dropped */
function withItem(io: Io, ctx: Ctx, file: string, project: string, n: number, item: DecisionItem | null): void {
  const s: Snapshot = readSnapshot(io, file) ?? { version: 1, hive: ctx.hive, project, login: ctx.login, at: io.now(), unread: false, items: [] };
  const rest = s.items.filter((i) => i.number !== n);
  const at = s.items.findIndex((i) => i.number === n);
  const items = item ? (at >= 0 ? [...rest.slice(0, at), item, ...rest.slice(at)] : [...rest, item]) : rest;
  writeSnapshot(io, file, { ...s, items });
}

// ---------- what the hub answers ----------

const OLDER_HUB = "this hub does not serve decisions to the terminal yet (it is an older release); nothing was changed. Answer in the hub's Decisions tab for now.";

interface Reply {
  status: number;
  /** the JSON body, undefined when it was not JSON (an older hub's SPA catch-all answers unknown paths with index.html) */
  json: Record<string, unknown> | undefined;
  /** the JSON `error`, "" when there is none */
  error: string;
}

function reply(r: { status: number; body: string }): Reply {
  let json: Record<string, unknown> | undefined;
  try {
    const j = JSON.parse(r.body);
    json = j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : undefined;
  } catch {
    json = undefined;
  }
  return { status: r.status, json, error: typeof json?.error === "string" ? json.error : "" };
}

/** why a reply that is not the one wanted failed, as a line for the member (every line says nothing was changed, or why it was) */
function failure(ctx: Ctx, r: Reply, post: boolean): string {
  if (!r.json && (r.status === 200 || r.status === 404)) return OLDER_HUB;
  if (r.status === 401) return "the hub did not accept your GitHub sign-in: run `gh auth login` and try again.";
  if (r.status === 403) {
    // an answer marked as given without a prompt, and the member's setting for that is off on the hub (#642)
    if (post && r.error.includes("without a prompt")) return `the hub refused it: ${r.error}. Nothing was changed.`;
    // hiveRoute's 403 is "not a member"; store.decide's is a site with no hive writer (the old studio-member check applies)
    return post && !/not a member of the hive/.test(r.error)
      ? `the hub does not let ${ctx.login} answer decisions (${r.error || "403"}). That is the hub's setup, not your membership: its site has no hive writer configured; tell the hub's owner. Nothing was changed.`
      : `the hub says ${ctx.login} is not a member of ${ctx.hive}: only collaborators on the hive's config repo can use the terminal. Nothing was changed.`;
  }
  if (r.status === 429) return "the hub is rate limiting fresh reads: wait a moment and try again. Nothing was changed.";
  if (r.status === 503) return "the hub could not check your access with GitHub just now: try again in a minute. Nothing was changed.";
  if (r.status === 404 && r.error === "not found") return `the hub does not serve ${ctx.hive}.`;
  return `the hub answered ${r.status}${r.error ? `: ${r.error}` : ""}; nothing was changed.`;
}

type Fresh = { kind: "item"; item: DecisionItem } | { kind: "gone" } | { kind: "fail"; error: string };

/** one item read fresh from GitHub through the hub (not its 60-second cache) */
async function readFresh(io: Io, ctx: Ctx, project: string, n: number): Promise<Fresh> {
  const res = await hubRequest(io, ctx, "GET", `/decisions/${n}?project=${encodeURIComponent(project)}`);
  if (!res.ok) return { kind: "fail", error: res.error };
  const r = reply(res.value);
  if (r.status === 200 && r.json && typeof r.json.item === "object" && r.json.item) return { kind: "item", item: r.json.item as DecisionItem };
  if (r.status === 404 && r.error.includes(DECISION_NOT_WAITING)) return { kind: "gone" };
  return { kind: "fail", error: failure(ctx, r, false) };
}

// ---------- showing items ----------

/** an item's text is data from a ticket or a Discord post: no terminal control characters get through */
const clean = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
const indent = (text: string, by: string) => clean(text).split("\n").map((l) => by + l).join("\n");

function renderItem(i: DecisionItem): string[] {
  if (i.kind === "suggestion") {
    const who = i.author ? `from ${clean(i.author)}${i.channel ? ` in #${clean(i.channel)}` : ""}` : i.channel ? `in #${clean(i.channel)}` : "";
    return [`#${i.number} suggestion: ${clean(i.title)}${who ? ` (${who})` : ""}`, `  ${i.url}`, `  Quote:`, indent(i.quote, "    ")];
  }
  if (!i.block) return [`#${i.number} question: ${clean(i.title)} (being rewritten: it cannot be answered yet)`, `  ${i.url}`];
  const b = i.block;
  const out = [`#${i.number} question: ${clean(i.title)}`, `  ${i.url}`, `  Question: ${clean(b.question)}`];
  if (b.context) out.push("  Context:", indent(b.context, "    "));
  if (b.options.length) {
    out.push("  Options (answer with --option <number>):");
    const rec = recommendedOption(b.options, b.recommended);
    b.options.forEach((o, k) => out.push(`    ${k + 1}. ${clean(o)}${k === rec ? " (recommended)" : ""}`));
  }
  out.push("  Recommended:", indent(b.recommended, "    "));
  return out;
}

/** the item as --json prints it: `recommendedOption` is the number (from 1) of the option the recommendation names, or null (#600) */
const forJson = (i: DecisionItem) => {
  const at = i.block ? recommendedOption(i.block.options, i.block.recommended) : null;
  return { ...i, recommendedOption: at === null ? null : at + 1 };
};

// ---------- arguments ----------

interface Parsed {
  words: string[];
  flags: Record<string, string>;
  bools: Set<string>;
}

function parseArgs(args: string[], values: string[], bools: string[]): Result<Parsed> {
  const flags: Record<string, string> = {};
  const set = new Set<string>();
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (bools.includes(a)) set.add(a);
    else if (values.includes(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) return err(`${a} needs a value`);
      flags[a] = v;
    } else if (a.startsWith("--")) return err(`unknown option ${a}`);
    else words.push(a);
  }
  return ok({ words, flags, bools: set });
}

const DECIDE_VALUES = ["--hive", "--project", "--option", "--answer-file", "--note-file", "--as"];
const DECIDE_BOOLS = ["--yes", "--approve", "--deny", "--unprompted"];

// ---------- hive decide: what would be sent ----------

export type Verb = "yes" | "option" | "answer" | "approve" | "deny";

/** an answer, worked out and checked against the snapshot: everything `hive decide` does before it calls the hub */
export interface Prepared {
  ctx: Ctx;
  project: string;
  n: number;
  item: DecisionItem;
  verb: Verb;
  /** --option: the number as shown (from 1) */
  optionNumber: number | null;
  /** the member's words (--answer-file, or a --note-file), one trailing newline stripped */
  text: string | null;
  /** the file `text` was read from, as the member named it */
  file: string | null;
  snapshotFile: string;
  /** what the hub is sent */
  body: { verdict: "approve" | "deny"; text?: string; option?: number; expect?: string; unprompted?: true };
}

const oneNewline = (t: string) => t.replace(/\r?\n$/, "");

/** the hub's body for one verb: the one place --option's number from 1 becomes the hub's index from 0, and `expect` comes from the snapshot */
function bodyOf(verb: Verb, item: DecisionItem, optionNumber: number | null, text: string | null): Prepared["body"] {
  switch (verb) {
    case "yes":
      return { verdict: "approve", expect: item.block!.recommended };
    case "option": {
      const index = optionNumber! - 1;
      return { verdict: "approve", option: index, expect: item.block!.options[index]! };
    }
    case "answer":
      return { verdict: "approve", text: text! };
    case "approve":
      return { verdict: "approve", ...(text ? { text } : {}) };
    case "deny":
      return { verdict: "deny", ...(text ? { text } : {}) };
  }
}

function readText(io: Io, cwd: string, file: string, what: string): Result<string> {
  const r = io.readFile(resolvePath(cwd, file));
  if (!r.ok) return err(`cannot read ${what} ${file}: ${r.error}`);
  const text = oneNewline(r.value);
  if (what === "the answer file" && !text.trim()) return err(`${what} ${file} is empty.`);
  if (text.trim().length > DECISION_TEXT_MAX) return err(`${what} ${file} is ${text.trim().length} characters; the hub takes at most ${DECISION_TEXT_MAX}.`);
  return ok(text);
}

/**
 * Work out one answer and refuse everything the hub would not take, with no call to it: the verb, the snapshot entry, the verb
 * against the item's kind, --option's number, the files. `hive decide` sends what this returns; the member plugin's
 * confirmation hook shows the member what this returns, so the two cannot differ.
 */
export async function prepareDecide(io: Io, p: Paths, args: string[], o: DecideOptions): Promise<Result<Prepared>> {
  const parsed = parseArgs(args, DECIDE_VALUES, DECIDE_BOOLS);
  if (!parsed.ok) return parsed;
  const { words, flags, bools } = parsed.value;
  if (flags["--as"] !== undefined) return err("--as is refused: an answer is always made as the machine's active gh login, never another account's.");
  const ref = words[0] ? /^#?(\d+)$/.exec(words[0]) : null;
  if (!ref || words.length !== 1 || Number(ref[1]) <= 0) return err("hive decide needs one item number: hive decide <n> --project <owner/name> (--yes | --option <i> | --answer-file <f> | --approve | --deny).");
  const n = Number(ref[1]);

  const asked: Verb[] = [];
  if (bools.has("--yes")) asked.push("yes");
  if (flags["--option"] !== undefined) asked.push("option");
  if (flags["--answer-file"] !== undefined) asked.push("answer");
  if (bools.has("--approve")) asked.push("approve");
  if (bools.has("--deny")) asked.push("deny");
  if (asked.length !== 1) return err("say exactly one of --yes, --option <i>, --answer-file <f>, --approve, --deny.");
  const verb = asked[0]!;
  if (flags["--note-file"] !== undefined && verb !== "approve" && verb !== "deny") return err("--note-file goes with --approve or --deny; an answer to a question is --answer-file.");

  const ctx = await context(io, p, o, { ...(flags["--hive"] ? { "--hive": flags["--hive"] } : {}), ...(flags["--project"] ? { "--project": flags["--project"] } : {}) }, true);
  if (!ctx.ok) return ctx;
  // the hive's own spelling of the project: what the hub matches and what the snapshot is filed under, never the raw --project
  const project = ctx.value.project!;
  const snapshotFile = snapshotPath(p, ctx.value.hive, ctx.value.login, project);
  const item = readSnapshot(io, snapshotFile)?.items.find((i) => i.number === n);
  if (!item) return err(`#${n} is not in the list you were shown: run \`hive decisions --project ${project}\` first.`);

  if (item.kind === "question") {
    if (verb === "approve" || verb === "deny") return err(`#${n} is a question: answer it with --yes, --option <i> or --answer-file <f> (a question cannot be approved or declined).`);
    if (!item.block) return err(`#${n} is being rewritten (it has no decision block yet) and cannot be answered: skip it.`);
  } else if (verb !== "approve" && verb !== "deny") return err(`#${n} is a suggestion: answer it with --approve or --deny (--yes, --option and --answer-file are for questions).`);

  let optionNumber: number | null = null;
  if (verb === "option") {
    const raw = flags["--option"]!;
    const k = item.block!.options.length;
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > k)
      return err(k ? `--option ${raw} is not one of #${n}'s options: they are numbered 1 to ${k}.` : `#${n} has no options to pick: give your own answer with --answer-file <f>, or --yes.`);
    optionNumber = Number(raw);
  }

  let text: string | null = null;
  let file: string | null = null;
  const named = verb === "answer" ? flags["--answer-file"] : flags["--note-file"];
  if (named !== undefined) {
    const t = readText(io, o.cwd, named, verb === "answer" ? "the answer file" : "the note file");
    if (!t.ok) return t;
    text = t.value;
    file = named;
  }
  const body = { ...bodyOf(verb, item, optionNumber, text), ...(bools.has("--unprompted") ? { unprompted: true as const } : {}) };
  return ok({ ctx: ctx.value, project, n, item, verb, optionNumber, text, file, snapshotFile, body });
}

/** what an answer says, for the member to confirm: the item and the exact words that would be recorded */
export function describePrepared(x: Prepared): string[] {
  const quote = (t: string) => indent(t.trim().slice(0, DECISION_TEXT_MAX), "    ");
  const out = [`Answer ${x.project}#${x.n} (${clean(x.item.title)}) in ${x.ctx.hive}, signed in as ${x.ctx.login}:`];
  switch (x.verb) {
    case "yes":
      out.push("  Accept the recommendation:", quote(x.item.block!.recommended));
      break;
    case "option":
      out.push(`  Pick option ${x.optionNumber} of ${x.item.block!.options.length}:`, quote(x.item.block!.options[x.optionNumber! - 1]!));
      break;
    case "answer":
      out.push(`  Your own answer, from ${x.file}:`, quote(x.text!));
      break;
    case "approve":
    case "deny":
      out.push(x.verb === "approve" ? "  Approve this suggestion (it becomes ready for the hive's agents)" : "  Decline this suggestion (its ticket is closed as not planned)");
      if (x.text) out.push(`  with the ${x.verb === "approve" ? "note" : "reason"}, from ${x.file}:`, quote(x.text));
      break;
  }
  return out;
}

// ---------- the commands ----------

export async function decideCommand(io: Io, p: Paths, cmd: string, args: string[], o: DecideOptions): Promise<number> {
  if (cmd === "decisions") return decisions(io, p, args, o);
  if (cmd === "decide") return decide(io, p, args, o);
  o.say(`unknown command ${cmd}`);
  return 1;
}

const fail = (o: DecideOptions, msg: string): number => {
  o.say(msg);
  return 1;
};

async function decisions(io: Io, p: Paths, args: string[], o: DecideOptions): Promise<number> {
  const parsed = parseArgs(args, ["--hive", "--project", "--item"], ["--json"]);
  if (!parsed.ok) return fail(o, parsed.error);
  const { words, flags, bools } = parsed.value;
  if (words.length) return fail(o, `hive decisions takes no number (${words[0]}): use --item <n> to read one item.`);
  const item = flags["--item"];
  if (item !== undefined && !/^\d+$/.test(item)) return fail(o, `--item needs an item number, not ${item}.`);
  const ctx = await context(io, p, o, { ...(flags["--hive"] ? { "--hive": flags["--hive"] } : {}), ...(flags["--project"] ? { "--project": flags["--project"] } : {}) }, true);
  if (!ctx.ok) return fail(o, ctx.error);
  const c = ctx.value;
  const project = c.project!;
  const file = snapshotPath(p, c.hive, c.login, project);

  if (item !== undefined) {
    const n = Number(item);
    const f = await readFresh(io, c, project, n);
    if (f.kind === "fail") return fail(o, f.error);
    if (f.kind === "gone") {
      // it is no longer there, so a later --yes must not find it in the snapshot
      withItem(io, c, file, project, n, null);
      o.say(`#${n} ${DECISION_NOT_WAITING}: it was answered elsewhere, closed or relabelled.`);
      return 4;
    }
    withItem(io, c, file, project, n, f.item);
    if (bools.has("--json")) o.say(JSON.stringify({ item: forJson(f.item) }));
    else for (const l of renderItem(f.item)) o.say(l);
    return 0;
  }

  const res = await hubRequest(io, c, "GET", `/decisions?project=${encodeURIComponent(project)}`);
  if (!res.ok) return fail(o, res.error);
  const r = reply(res.value);
  if (r.status !== 200 || !r.json || !Array.isArray(r.json.decisions)) return fail(o, failure(c, r, false));
  const items = r.json.decisions as DecisionItem[];
  const unread = r.json.unread === true;
  writeSnapshot(io, file, { version: 1, hive: c.hive, project, login: c.login, at: io.now(), unread, items });
  if (bools.has("--json")) {
    o.say(JSON.stringify({ hive: r.json.hive ?? c.hive, project: r.json.project ?? project, decisions: items.map(forJson), unread }));
    return 0;
  }
  if (unread) o.say(`WARNING: the hub could not read ${project} from GitHub just now: this list may be missing items or old, not empty.`);
  if (!items.length) {
    o.say(`nothing is waiting for a decision in ${project}.`);
    return 0;
  }
  o.say(`${items.length} waiting for a decision in ${project}:`);
  for (const i of items) for (const l of renderItem(i)) o.say(l);
  return 0;
}

async function decide(io: Io, p: Paths, args: string[], o: DecideOptions): Promise<number> {
  if (o.env.HIVE_SESSION !== undefined) return fail(o, "a hive session never answers decisions: they are a person's to make. `hive decide` is for a member's own terminal.");
  const prep = await prepareDecide(io, p, args, o);
  if (!prep.ok) return fail(o, prep.error);
  const x = prep.value;
  const { ctx, project, n } = x;
  const path = `/decisions/${n}?project=${encodeURIComponent(project)}`;

  // a suggestion has no `expect` either: the item must still be the suggestion the member saw, not a question it has become since
  if (x.verb === "approve" || x.verb === "deny") {
    const f = await readFresh(io, ctx, project, n);
    if (f.kind === "fail") return fail(o, f.error);
    if (f.kind === "gone") return gone(io, x, o);
    if (f.item.kind !== x.item.kind) return changed(io, x, o, f);
  }
  // the text path has no `expect` on the hub, like the tab: the block the member answered must still be the current one
  if (x.verb === "answer") {
    const f = await readFresh(io, ctx, project, n);
    if (f.kind === "fail") return fail(o, f.error);
    if (f.kind === "gone") return gone(io, x, o);
    if (JSON.stringify(f.item.block) !== JSON.stringify(x.item.block)) return changed(io, x, o, f);
  }

  const res = await hubRequest(io, ctx, "POST", path, x.body);
  if (!res.ok) return fail(o, res.error);
  const r = reply(res.value);
  if (r.status === 204) {
    withItem(io, ctx, x.snapshotFile, project, n, null);
    o.say(`answered ${project}#${n}: ${answerWords(x)}`);
    return 0;
  }
  if (r.error.includes(DECISION_NOT_WAITING)) return gone(io, x, o);
  if (r.error.includes(DECISION_BUSY)) {
    o.say(`#${n} ${DECISION_BUSY} right now: it may still be open. Skip it; the closing list shows if it is.`);
    return 4;
  }
  if (r.error.includes(DECISION_CHANGED)) return changed(io, x, o, await readFresh(io, ctx, project, n));
  return fail(o, failure(ctx, r, true));
}

function answerWords(x: Prepared): string {
  switch (x.verb) {
    case "yes":
      return "accepted the recommendation";
    case "option":
      return `picked option ${x.optionNumber}`;
    case "answer":
      return "recorded your answer";
    case "approve":
      return "approved";
    case "deny":
      return "declined";
  }
}

/** exit 4: nobody is waiting on it any more; its snapshot entry goes so a later verb cannot reuse it */
function gone(io: Io, x: Prepared, o: DecideOptions): number {
  withItem(io, x.ctx, x.snapshotFile, x.project, x.n, null);
  o.say(`#${x.n} ${DECISION_NOT_WAITING}: it was answered elsewhere, closed or relabelled. Nothing was recorded by this command.`);
  return 4;
}

/** exit 3: the block moved; the fresh one replaces the snapshot's, so the next --yes or --option is made from what is shown now */
function changed(io: Io, x: Prepared, o: DecideOptions, f: Fresh): number {
  if (f.kind === "gone") return gone(io, x, o);
  o.say(`#${x.n} ${DECISION_CHANGED}: nothing was recorded.`);
  if (f.kind === "fail") {
    o.say(`${f.error} Read it again with \`hive decisions --project ${x.project} --item ${x.n}\`.`);
    return 3;
  }
  withItem(io, x.ctx, x.snapshotFile, x.project, x.n, f.item);
  o.say("Now:");
  for (const l of renderItem(f.item)) o.say(l);
  return 3;
}
