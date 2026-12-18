// The hub's recorder for the settled decisions log (#565, docs/plans/565-decisions-log.md TD4, TD9). Every answer a member
// gives through HubStore.decide to a question (the Decisions panel, a call item, the terminal grill) becomes one entry in the
// hive's config repo, `decisions/<scope>.json`, committed as that member. The listener only writes an outbox row (a throw
// there would turn a landed answer into a 500); a single-flight flush then does the work, oldest row first: read the question
// from GitHub, take the answer, clip, commit through the recorder's own ConfigWriter, then (when the answer replaces an entry
// in another file) mark that entry superseded in a second commit. A row is deleted only when everything has landed. The hub
// database is not the record (ADR 0002): a row lives seconds, and the answers are still on their tickets.
// What is not recorded is decided by what a block is (core's isHubRaised: the hub-raised marker or the two fixed question texts)
// and by an `Approve?` ticket title, never by who posted the block: the hub's login also posts real questions.
import type Database from "better-sqlite3";
import { scrub } from "./scrub.js";
import {
  SETTLED_README_OLD, SETTLED_README_TEXT, QUESTION_MAX, ANSWER_MAX, allEntries, answerOf, blockOf, fitsSettledSize, isHubRaised, pairSource, parseRef, parseSettledFile, priorRefs, record,
  sameScope, scopeFile, serializeSettledFile, similar,
  type EntryInput, type SettledBlock, type SettledFile, type SettledSource,
} from "../shared/core/settled.js";
import type { Parsed } from "../shared/core/protocol.js";
import { ConfigWriter, type ConfigWriterDeps, type WriteResult } from "./hives/writes.js";
import type { GhComment, GhIssue } from "./github.js";
import type { Decision } from "./store.js";
import { isoToEpoch } from "./parse.js";

/** a row this old with its commit still not done is a FIRE (the plan's 15 minutes) */
export const FIRE_AFTER_MS = 15 * 60_000;
export const FLUSH_EVERY_MS = 60_000;

export interface RecorderDeps {
  /** the hub database's connection (HubDb.raw): the outbox table lives in db.ts */
  db: Database.Database;
  /** the site hive's config repo, `owner/name` */
  hive: string;
  gh: ConfigWriterDeps["gh"];
  membership: ConfigWriterDeps["membership"];
  /** the login of the hub's GitHub token (`GET /user`): for callers that need it (the token route's `settled/info`, backfill). The recorder never uses it to decide what to skip. */
  hubLogin?: () => Promise<Parsed<string>>;
  /** the project's issues, read now from GitHub (the panel's cache may hold an older block) */
  github: { issue(repo: string, n: number): Promise<GhIssue | null>; issueComments(repo: string, n: number): Promise<GhComment[]> };
  /** a project tab's repo as projects.json lists it: the scope its entries go to; null when it is no longer listed */
  repoOf(project: string): string | null;
  /** the hive's accounts, lowercased: whose decision blocks count */
  members(): ReadonlySet<string>;
  /** the FIRE for a file the recorder cannot write, and its clearing (the health light) */
  fire: { raise(hive: string, path: string, login: string, error: string): Promise<void>; clear(hive: string, path: string): void };
  /** a commit landed in the config repo (the settled-file cache, TD10) */
  written?(hive: string): void;
  now?: () => Date;
  log?: (line: string) => void;
}

interface Row {
  origin: string;
  projectId: string;
  repo: string;
  n: number;
  login: string;
  verdict: "approve" | "deny";
  reason: string | null;
  isCall: number;
  notesUrl: string | null;
  answeredAt: string;
  phase: "record" | "link";
  newRef: string | null;
  tries: number;
  firstAt: number;
  lastError: string | null;
  dead: number;
  title: string;
  block: string | null;
  links: string;
}

/** what the outbox shows a caller: enough to see what is waiting and why */
export interface PendingRow {
  origin: string;
  phase: "record" | "link";
  tries: number;
  dead: boolean;
  lastError: string | null;
}

/** how one row's attempt ended */
type Step = { kind: "done" } | { kind: "retry"; error: string } | { kind: "blocked"; path: string; error: string } | { kind: "dead"; path: string; error: string };

/** what the change closure learned about the file it was handed (the writer returns only ok or a status) */
type Outcome =
  | { kind: "landed"; ref: string; links: string[] }
  | { kind: "file"; error: string }
  | { kind: "full"; error: string }
  | { kind: "entry"; error: string }
  | { kind: "gone" };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const collapse = oneLine;

/** a question cut at a word to at most `max` characters, ending `…` */
export function clipQuestion(q: string, max = QUESTION_MAX): string {
  if (q.length <= max) return q;
  const cut = q.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > max / 2 ? cut.slice(0, at) : cut).trimEnd()}…`;
}

/** an answer cut so it and the pointer to the issue fit in `max` characters */
export function clipAnswer(a: string, url: string, max = ANSWER_MAX): string {
  if (a.length <= max) return a;
  const tail = `… (full answer on ${url})`;
  return `${a.slice(0, max - tail.length).trimEnd()}${tail}`;
}

export class Recorder {
  private readonly writer: ConfigWriter;
  private current: Promise<void> | null = null;
  private again = false;
  /** the README is looked at once per process, on the first commit: a hive that has a hand-written one keeps it */
  private readmeDone = false;

  constructor(private d: RecorderDeps) {
    this.writer = new ConfigWriter({
      gh: d.gh,
      membership: d.membership,
      // a GitHub blip is retried quietly; the flush raises the FIRE when a row is old (or the file is the problem)
      failed: async (h, path, login, error) => this.log(`${h}: settled write to ${path} as ${login} failed: ${error}`),
      // the FIRE is cleared by `clearIfQuiet`, after the row is gone: the writer's own success cannot know that no dead or overdue row remains
      succeeded: () => {},
      written: (h) => d.written?.(h),
    });
  }

  private now = (): Date => this.d.now?.() ?? new Date();
  private log = (line: string): void => (this.d.log ?? ((l: string) => console.log(`hub: ${l}`)))(`settled: ${line}`);

  // ---- the listener ----

  /** subscribe with `store.onDecision((d) => recorder.onDecision(d))`, before the chat note's listener */
  onDecision(d: Decision): void {
    try {
      if (d.item.kind !== "question") return;
      // an `Approve? ...` ticket binds that one ticket: its answer is not a settled decision
      if (/^\s*Approve\?/.test(d.item.title)) return void this.log(`${d.project}#${d.item.number} is an Approve? ticket; not recorded`);
      const repo = this.d.repoOf(d.project);
      if (!repo) return void this.log(`no listed repo for ${d.project}; #${d.item.number} not recorded`);
      const answeredAt = this.now().toISOString();
      this.d.db
        .prepare(
          `INSERT OR IGNORE INTO settled_outbox (origin, projectId, repo, n, login, verdict, reason, isCall, notesUrl, answeredAt, firstAt, title, block)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `${repo}#${d.item.number}@${answeredAt}`, d.project, repo, d.item.number, d.login, d.verdict, d.reason, d.item.call ? 1 : 0, d.item.call?.notesUrl ?? null,
          answeredAt, this.now().getTime(), d.item.title, d.item.call && d.item.block ? JSON.stringify(d.item.block) : null,
        );
      void this.flush();
    } catch (e) {
      this.log(`could not queue the answer to ${d.project}#${d.item.number}: ${errText(e)}`);
    }
  }

  /** the hub token's login, for callers that need it; the recorder skips nothing by author */
  hubLogin(): Promise<Parsed<string>> {
    return this.d.hubLogin ? this.d.hubLogin() : Promise.resolve({ ok: false, error: "the recorder was given no way to read the hub token's login" });
  }

  /** the token route committed to `file` (`decisions/<scope>.json`): its FIRE ends unless a dead or overdue row still waits on it (W4) */
  settledCommitted(file: string): void {
    try {
      this.clearIfQuiet(file);
    } catch (e) {
      this.log(`could not check the FIRE for ${file}: ${errText(e)}`);
    }
  }

  /** start of the hub: rows a recorder bug marked dead are tried again (a fixed deploy lands them) */
  retryDead(): Promise<void> {
    try {
      this.d.db.prepare("UPDATE settled_outbox SET dead = 0, tries = 0 WHERE dead = 1").run();
    } catch (e) {
      this.log(`could not retry dead rows: ${errText(e)}`);
    }
    return this.flush();
  }

  /** the outbox, oldest first (dead rows too) */
  pending(): PendingRow[] {
    return (this.d.db.prepare("SELECT origin, phase, tries, dead, lastError FROM settled_outbox ORDER BY firstAt, rowid").all() as { origin: string; phase: "record" | "link"; tries: number; dead: number; lastError: string | null }[]).map((r) => ({
      origin: r.origin, phase: r.phase, tries: r.tries, dead: r.dead === 1, lastError: r.lastError,
    }));
  }

  // ---- the flush ----

  /** one flush at a time; a flush asked for while one runs makes it go round again. Never rejects. */
  flush(): Promise<void> {
    if (this.current) {
      this.again = true;
      return this.current;
    }
    this.current = (async () => {
      try {
        do {
          this.again = false;
          await this.drain();
        } while (this.again);
      } catch (e) {
        this.log(`flush failed: ${errText(e)}`);
      } finally {
        this.current = null;
      }
    })();
    return this.current;
  }

  /** resolves when the flush now running (if any) is over, without asking for another round */
  idle(): Promise<void> {
    return this.current ?? Promise.resolve();
  }

  private rows(dead: 0 | 1): Row[] {
    return this.d.db.prepare("SELECT * FROM settled_outbox WHERE dead = ? ORDER BY firstAt, rowid").all(dead) as Row[];
  }

  private async drain(): Promise<void> {
    // a file that cannot take a write holds every row for it; other files go on
    const waiting = new Set<string>();
    for (const row of this.rows(0)) {
      const path = this.pathOf(row);
      if (path && waiting.has(path)) continue;
      let step: Step;
      try {
        step = await this.process(row);
      } catch (e) {
        step = { kind: "retry", error: errText(e) };
      }
      await this.settle(row, step, waiting);
    }
    await this.fireOld();
  }

  private pathOf(row: Row): string | null {
    try {
      return scopeFile(row.repo);
    } catch {
      return null;
    }
  }

  private async settle(row: Row, step: Step, waiting: Set<string>): Promise<void> {
    const db = this.d.db;
    if (step.kind === "done") {
      db.prepare("DELETE FROM settled_outbox WHERE origin = ?").run(row.origin);
      // the row is gone: a FIRE it held (or one raised for the file) ends only if nothing dead or overdue is left behind it
      for (const path of this.filesOf(row)) this.clearIfQuiet(path);
      return;
    }
    db.prepare("UPDATE settled_outbox SET tries = tries + 1, lastError = ? WHERE origin = ?").run(step.error, row.origin);
    this.log(`${row.repo}#${row.n} (${row.login}): ${step.kind}: ${step.error}`);
    if (step.kind === "retry") return;
    if (step.kind === "dead") db.prepare("UPDATE settled_outbox SET dead = 1 WHERE origin = ?").run(row.origin);
    else waiting.add(step.path);
    await this.raise(step.path, row.login, step.error);
  }

  private async raise(path: string, login: string, error: string): Promise<void> {
    await this.d.fire.raise(this.d.hive, path, login, error).catch((e: unknown) => this.log(`could not raise the FIRE for ${path}: ${errText(e)}`));
  }

  /** the oldest live row of each file is 15 minutes old and still not committed: one FIRE for the file */
  private async fireOld(): Promise<void> {
    const seen = new Set<string>();
    for (const row of this.rows(0)) {
      const path = this.pathOf(row);
      if (!path || seen.has(path) || this.now().getTime() - row.firstAt < FIRE_AFTER_MS) continue;
      seen.add(path);
      await this.raise(path, row.login, `${row.repo}#${row.n}'s answer has waited since ${new Date(row.firstAt).toISOString()}: ${row.lastError ?? "not committed yet"}`);
    }
  }

  /** the file a row writes, and the files its second phase marks */
  private filesOf(row: Row): string[] {
    const out = new Set<string>();
    const own = this.pathOf(row);
    if (own) out.add(own);
    for (const ref of JSON.parse(row.links) as string[]) {
      const p = parseRef(ref);
      if (p) out.add(scopeFile(p.scope));
    }
    return [...out];
  }

  /** W4: a file's FIRE ends only when no dead row and no live row 15 minutes old waits on it, so one good commit never clears a FIRE another row still holds */
  private clearIfQuiet(path: string): void {
    const held = [...this.rows(1), ...this.rows(0).filter((r) => this.now().getTime() - r.firstAt >= FIRE_AFTER_MS)].some((r) => this.pathOf(r) === path);
    if (!held) this.d.fire.clear(this.d.hive, path);
  }

  // ---- one row ----

  private async process(row: Row): Promise<Step> {
    let path: string;
    try {
      path = scopeFile(row.repo);
    } catch (e) {
      return { kind: "dead", path: "decisions/", error: errText(e) };
    }
    if (row.phase === "record") {
      const r = await this.recordStep(row, path);
      if (r.step) return r.step;
      this.d.db.prepare("UPDATE settled_outbox SET phase = 'link', newRef = ?, links = ? WHERE origin = ?").run(r.ref, JSON.stringify(r.links), row.origin);
      row = { ...row, phase: "link", newRef: r.ref, links: JSON.stringify(r.links) };
      await this.readme(row.login);
    }
    return this.linkStep(row);
  }

  /** the question, the answer, the commit. `step` is set when the row is not finished. */
  private async recordStep(row: Row, path: string): Promise<{ step: Step } | { step: null; ref: string; links: string[] }> {
    const url = `https://github.com/${row.repo}/issues/${row.n}`;
    // 1. the question
    let block: SettledBlock | null;
    if (row.isCall) block = row.block ? (JSON.parse(row.block) as SettledBlock) : null;
    else {
      let issue: GhIssue | null;
      let comments: GhComment[];
      try {
        [issue, comments] = await Promise.all([this.d.github.issue(row.repo, row.n), this.d.github.issueComments(row.repo, row.n)]);
      } catch (e) {
        return { step: { kind: "retry", error: `could not read ${row.repo}#${row.n} from GitHub: ${errText(e)}` } };
      }
      const sources: SettledSource[] = [
        { text: issue?.body ?? "", at: isoToEpoch(issue?.created_at), by: issue?.user?.login ?? null },
        ...comments.map((c) => ({ text: c.body ?? "", at: isoToEpoch(c.created_at), by: c.user?.login ?? null })),
      ];
      const source = pairSource(sources, this.d.members(), Math.floor(Date.parse(row.answeredAt) / 1000));
      // a block the hub itself raised (the quiet clock, the verifying escalation) is an operational question, whoever posted it
      if (source && isHubRaised(source.text)) {
        this.log(`${row.repo}#${row.n}: the block answered was raised by the hub itself; not recorded`);
        return { step: { kind: "done" } };
      }
      block = source ? blockOf(source.text) : null;
    }
    // 2. the answer
    const read = answerOf({ verdict: row.verdict, reason: row.reason }, block);
    if (!read) return { step: { kind: "dead", path, error: "the answer says nothing to record" } };
    let answer = read.answer;
    let confirmed = true;
    const tags = [...read.tags];
    const supersedes: string[] = [];
    const related: string[] = [];
    // a member who clicked one of the block's own options did not type it: whatever it says, it is agent-written (B2)
    const pickedOption = !!block?.options.some((o) => collapse(scrub(o).text) === collapse(read.answer));
    const sameAs = pickedOption ? null : read.sameAs;
    if (sameAs) {
      const p = parseRef(sameAs)!;
      const f = await this.readFile(scopeFile(p.scope));
      if (!f.ok) return { step: { kind: "retry", error: f.error } };
      const it = f.value ? allEntries([f.value]).find((i) => i.entry.id === p.id) : undefined;
      if (!it) this.log(`${row.repo}#${row.n}: "Same as ${sameAs}" names no entry; the answer is recorded as written`);
      else {
        answer = it.entry.answer;
        if (it.status !== "current") {
          // a stale page: the old answer is recorded, but never as a standing answer that outranks a newer one (F2), in any scope
          related.push(sameAs);
          tags.push("same-as-not-current");
          confirmed = false;
          this.log(`${row.repo}#${row.n}: "Same as ${sameAs}" is not current; recorded unconfirmed`);
        } else if (sameScope(p.scope, row.repo)) supersedes.push(sameAs);
        else {
          related.push(sameAs);
          this.log(`${row.repo}#${row.n}: ${sameAs} is in another scope; recorded as related, it stays current`);
        }
      }
    }
    // 3. clip, never fail
    const question = clipQuestion(scrub(oneLine(block?.question ?? row.title)).text || `${row.repo}#${row.n}`);
    answer = clipAnswer(scrub(answer).text, url);
    const agent = [...new Set([...priorRefs(block?.context ?? ""), ...(pickedOption ? priorRefs(read.answer) : [])])].filter((r) => r !== sameAs);
    const input: EntryInput = {
      decidedOn: row.answeredAt.slice(0, 10), question, answer, decidedBy: [row.login], via: row.isCall ? "call" : "hub",
      sources: row.isCall && row.notesUrl ? [url, row.notesUrl] : [url], recordedBy: row.login, confirmedBy: confirmed ? row.login : null,
      ...(tags.length ? { tags } : {}), origin: row.origin,
    };
    // 4. commit, as the member
    let outcome: Outcome | null = null;
    const change = (cur: unknown): WriteResult<unknown> => {
      let file: SettledFile;
      if (cur === undefined) file = { version: 1, scope: row.repo, entries: [] };
      else {
        const parsed = parseSettledFile(JSON.stringify(cur), row.repo);
        if (!parsed.ok) {
          outcome = { kind: "file", error: `${path} is not a valid settled file: ${parsed.error}` };
          return { ok: false, status: 409, error: outcome.error };
        }
        file = parsed.value;
      }
      // an agent's `Prior decision:` retires an entry only when it is current, in this scope, and about the same question
      const items = allEntries([file]);
      const sup = [...supersedes];
      const rel = [...related];
      for (const ref of agent) {
        const p = parseRef(ref);
        const it = p && sameScope(p.scope, row.repo) ? items.find((i) => i.entry.id === p.id) : undefined;
        if (it && it.status === "current" && similar(question, [it], "strict").length) sup.push(ref);
        else {
          rel.push(ref);
          this.log(`${row.repo}#${row.n}: cited ${ref} is not current, in this scope and about the same question; recorded as related`);
        }
      }
      let res;
      try {
        res = record(file, { ...input, ...(sup.length ? { supersedes: sup } : {}), ...(rel.length ? { related: rel.filter((r) => !sup.includes(r)) } : {}) }, this.now());
      } catch (e) {
        outcome = { kind: "entry", error: errText(e) };
        return { ok: false, status: 400, error: outcome.error };
      }
      if (res.dropped.length) this.log(`${row.repo}#${row.n}: dropped refs that name no entry: ${res.dropped.join(", ")}`);
      const added = res.file.entries.find((e) => e.id === parseRef(res.ref)!.id)!;
      const landed: Outcome = { kind: "landed", ref: res.ref, links: added.supersedes.filter((r) => !sameScope(parseRef(r)!.scope, row.repo)) };
      if (!res.added) {
        outcome = landed;
        return { ok: true, value: cur };
      }
      if (!fitsSettledSize(res.file)) {
        outcome = { kind: "full", error: `${path} would pass the size limit; split the file` };
        return { ok: false, status: 409, error: outcome.error };
      }
      outcome = landed;
      return { ok: true, value: JSON.parse(serializeSettledFile(res.file)) };
    };
    const validate = (v: unknown): Parsed<unknown> => {
      const p = parseSettledFile(JSON.stringify(v));
      return p.ok ? { ok: true, value: v } : p;
    };
    const r = await this.writer.edit(this.d.hive, row.login, path, change, validate, `recorded the answer to ${row.repo}#${row.n}`);
    const o = outcome as Outcome | null;
    if (o?.kind === "landed" && r.ok) return { step: null, ref: o.ref, links: o.links };
    if (o?.kind === "file" || o?.kind === "full") return { step: { kind: "blocked", path, error: o.error } };
    if (o?.kind === "entry") return { step: { kind: "dead", path, error: o.error } };
    // a 409 the change never saw is a file the writer could not even parse (a bad hand edit), or one that kept changing
    if (!r.ok && r.status === 409) {
      const f = await this.readFile(path);
      if (!f.ok) return { step: { kind: "blocked", path, error: f.error } };
    }
    return { step: { kind: "retry", error: r.ok ? "the commit did not land" : r.error } };
  }

  /** the entries this answer replaced in other files get `supersededBy`; each edit is idempotent, so a half-done row just runs again */
  private async linkStep(row: Row): Promise<Step> {
    const newRef = row.newRef!;
    for (const ref of JSON.parse(row.links) as string[]) {
      const p = parseRef(ref);
      if (!p) continue;
      const path = scopeFile(p.scope);
      let outcome: Outcome | null = null;
      const change = (cur: unknown): WriteResult<unknown> => {
        if (cur === undefined) {
          outcome = { kind: "gone" };
          return { ok: false, status: 400, error: `${path} does not exist` };
        }
        const parsed = parseSettledFile(JSON.stringify(cur));
        if (!parsed.ok) {
          outcome = { kind: "file", error: `${path} is not a valid settled file: ${parsed.error}` };
          return { ok: false, status: 409, error: outcome.error };
        }
        const old = parsed.value.entries.find((e) => e.id === p.id);
        if (!old) {
          outcome = { kind: "gone" };
          return { ok: false, status: 400, error: `${ref} names no entry` };
        }
        if (old.supersededBy !== null) return { ok: true, value: cur };
        const next: SettledFile = { ...parsed.value, entries: parsed.value.entries.map((e) => (e.id === p.id ? { ...e, supersededBy: newRef } : e)) };
        return { ok: true, value: JSON.parse(serializeSettledFile(next)) };
      };
      const validate = (v: unknown): Parsed<unknown> => {
        const q = parseSettledFile(JSON.stringify(v));
        return q.ok ? { ok: true, value: v } : q;
      };
      const r = await this.writer.edit(this.d.hive, row.login, path, change, validate, `marked ${ref} superseded by ${newRef}`);
      const o = outcome as Outcome | null;
      if (r.ok) continue;
      if (o?.kind === "gone") {
        this.log(`${ref} is gone; nothing to mark superseded by ${newRef}`);
        continue;
      }
      if (o?.kind === "file") return { kind: "blocked", path, error: o.error };
      return { kind: "retry", error: r.error };
    }
    return { kind: "done" };
  }

  private async readFile(path: string): Promise<{ ok: true; value: SettledFile | null } | { ok: false; error: string }> {
    const f = await this.d.gh.fileWithSha(this.d.hive, path);
    if (!f.ok) return f;
    if (!f.value) return { ok: true, value: null };
    const p = parseSettledFile(f.value.text);
    return p.ok ? { ok: true, value: p.value } : { ok: false, error: `${path} is not a valid settled file: ${p.error}` };
  }

  /** TD9: the first commit to the hive replaces `decisions/README.md` only when its text is exactly the old seed. Logged on failure, never a FIRE. */
  private async readme(login: string): Promise<void> {
    if (this.readmeDone) return;
    const path = "decisions/README.md";
    try {
      const f = await this.d.gh.fileWithSha(this.d.hive, path);
      if (!f.ok) return void this.log(`could not read ${path}: ${f.error}`);
      this.readmeDone = true;
      if (!f.value || f.value.text !== SETTLED_README_OLD) return;
      const id = await this.d.gh.userId(login);
      if (!id.ok) return void this.log(`could not replace ${path}: ${id.error}`);
      const put = await this.d.gh.putFile(this.d.hive, path, SETTLED_README_TEXT, f.value.sha, `hub: ${login} updated ${path} for the settled log`, { name: login, email: `${id.value}+${login}@users.noreply.github.com` });
      if (!put.ok) this.log(`could not replace ${path}: ${put.error}`);
      else if (put.value === "conflict") this.log(`${path} changed while the hub replaced it; left as it is`);
      else this.d.written?.(this.d.hive);
    } catch (e) {
      this.log(`could not replace ${path}: ${errText(e)}`);
    }
  }
}
