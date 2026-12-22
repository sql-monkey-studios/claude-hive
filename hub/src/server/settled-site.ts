// The site's side of the settled decisions log (#565, docs/plans/565-decisions-log.md TD10): the hive's `decisions/*.json` read
// and cached for the Settled view and the Decisions panel's prior-decision guard, `GET /api/settled` answered through core's
// search, and the three corrections a member makes there (change, retract, confirm), each one commit as that member through the
// same ConfigWriter edit the studio controls use (sha retry, FIRE on a failed write). The recorder (settled.ts) writes what members
// answer; this file reads and corrects. Pure rules live in core/src/shared/settled.ts, which the hub, the CLI and the site share.
import { readFileSync } from "node:fs";
import { scrub } from "./scrub.js";
import { isHiveRepo } from "./store.js";
import type { Parsed } from "../shared/core/protocol.js";
import {
  ANSWER_MAX, allEntries, browse, chainIds, fitsSettledSize, isSettledScope, parseRef, parseSettledFile, record, refOf, sameScope, scopeFile, search, serializeSettledFile,
  type SettledFile, type SettledItem,
} from "../shared/core/settled.js";
import { QUESTION_CHARS_MAX, type SettledEntryView, type SettledReply } from "../shared/types.js";
import { ConfigWriter, type ConfigWriterDeps, type WriteResult } from "./hives/writes.js";
import type { HiveGitHub } from "./hives/github.js";

/** how long a read of the hive's decisions folder is served before the next request reads it again (every commit of the hub's drops it sooner) */
export const SETTLED_CACHE_MS = 60_000;
/** the most entries one answer carries; `total` says how many matched */
export const SETTLED_SHOWN = 200;

export interface SettledSkip {
  file: string;
  error: string;
}

/** what one read of the folder found: the files that parsed and, by name, the ones that did not */
export interface SettledSnapshot {
  files: SettledFile[];
  items: SettledItem[];
  skipped: SettledSkip[];
}

export interface SettledReaderDeps {
  gh: Pick<HiveGitHub, "dir" | "file">;
  /** the site hive's config repo, `owner/name` */
  hive: string;
  /** dev only (HUB_SETTLED_FIXTURE): a JSON file holding a list of settled files, served instead of GitHub */
  fixture?: string | null;
  /** epoch ms */
  now?: () => number;
  log?: (line: string) => void;
  /** a read found something different from the one before it: the dashboards derive again */
  changed?: () => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** `decisions/*.json` of the site's hive, parsed, cached for SETTLED_CACHE_MS and dropped by `invalidate` */
export class SettledReader {
  private snap: SettledSnapshot | null = null;
  private at = 0;
  private gen = 0;
  /** the generation the cached snapshot was read in; behind `gen`: someone committed since */
  private readGen = -1;
  private inflight: Promise<Parsed<SettledSnapshot>> | null = null;
  /** the generation the read in flight started in: behind `gen`, it may miss a commit and is not the answer to a request */
  private inflightGen = -1;
  /** the last read that failed, and the generation it started in: no new read goes to GitHub for SETTLED_CACHE_MS unless a commit dropped the cache */
  private failed: { error: string; at: number; gen: number } | null = null;
  private wasJson = "";

  constructor(private d: SettledReaderDeps) {}

  private now = (): number => this.d.now?.() ?? Date.now();
  private log = (line: string): void => (this.d.log ?? ((l: string) => console.log(`hub: ${l}`)))(`settled: ${line}`);

  get readOnly(): boolean {
    return !!this.d.fixture;
  }

  /** a commit to the hive's config repo landed: the next read goes to GitHub, and one starts now so the Decisions panel's hints catch up */
  invalidate(): void {
    this.gen++;
    if (this.snap) this.refresh();
  }

  private stale = (): boolean => !this.snap || this.readGen !== this.gen || this.now() - this.at >= SETTLED_CACHE_MS;
  private backedOff = (): boolean => !!this.failed && this.failed.gen === this.gen && this.now() - this.failed.at < SETTLED_CACHE_MS;
  private refresh(): void {
    void this.load().catch((e: unknown) => this.log(`read failed: ${errText(e)}`));
  }

  /** the folder as read within the last minute and since the last commit; a failed read keeps serving the last good one */
  load(): Promise<Parsed<SettledSnapshot>> {
    if (!this.stale()) return Promise.resolve({ ok: true, value: this.snap! });
    // a read that failed is not repeated at every request: until the minute is out, the last good snapshot or the error
    if (this.backedOff()) return Promise.resolve(this.snap ? { ok: true, value: this.snap } : { ok: false, error: this.failed!.error });
    // a read that began before the last commit may have missed it: it is not the answer, a new one is
    if (this.inflight && this.inflightGen === this.gen) return this.inflight;
    const gen = this.gen;
    const p: Promise<Parsed<SettledSnapshot>> = this.read()
      .then((r): Parsed<SettledSnapshot> => {
        if (r.ok) {
          // a slower read of an older generation must not replace what a newer one found
          if (gen >= this.readGen) {
            this.snap = r.value;
            this.at = this.now();
            this.readGen = gen;
            this.failed = null;
            const json = JSON.stringify(r.value.files);
            if (json !== this.wasJson) {
              this.wasJson = json;
              this.d.changed?.();
            }
          }
          return r;
        }
        this.log(`could not read ${this.d.hive}/decisions: ${r.error}`);
        this.failed = { error: r.error, at: this.now(), gen };
        return this.snap ? { ok: true, value: this.snap } : r;
      })
      .finally(() => {
        if (this.inflight === p) this.inflight = null;
      });
    this.inflight = p;
    this.inflightGen = gen;
    return p;
  }

  /**
   * every entry as last read, now, and none while the last read is older than the last commit (a hint offered from an entry that was
   * just retracted or replaced would be wrong): the read that catches up is already running. Starts one when the last one is old
   * (the panel's state is derived synchronously).
   */
  peek(): SettledItem[] {
    if (this.stale() && !this.backedOff() && !(this.inflight && this.inflightGen === this.gen)) this.refresh();
    return this.snap && this.readGen === this.gen ? this.snap.items : [];
  }

  private async read(): Promise<Parsed<SettledSnapshot>> {
    const named: { name: string; text: string }[] = [];
    const skipped: SettledSkip[] = [];
    if (this.d.fixture) {
      try {
        const list = JSON.parse(readFileSync(this.d.fixture, "utf8")) as unknown;
        if (!Array.isArray(list)) return { ok: false, error: `${this.d.fixture} must hold a list of settled files` };
        list.forEach((f, i) => named.push({ name: `fixture[${i}]`, text: JSON.stringify(f) }));
      } catch (e) {
        return { ok: false, error: `could not read the fixture ${this.d.fixture}: ${errText(e)}` };
      }
    } else {
      const dir = await this.d.gh.dir(this.d.hive, "decisions");
      if (!dir.ok) return dir;
      const names = (dir.value ?? []).filter((n) => /\.json$/i.test(n)).sort();
      const texts = await Promise.all(names.map((n) => this.d.gh.file(this.d.hive, `decisions/${n}`)));
      names.forEach((n, i) => {
        const t = texts[i]!;
        if (!t.ok) skipped.push({ file: `decisions/${n}`, error: t.error });
        else if (t.value === null) skipped.push({ file: `decisions/${n}`, error: "the file is gone" });
        else named.push({ name: `decisions/${n}`, text: t.value });
      });
    }
    const files: SettledFile[] = [];
    for (const f of named) {
      const parsed = parseSettledFile(f.text);
      if (!parsed.ok) {
        skipped.push({ file: f.name, error: parsed.error });
        continue;
      }
      // a file holds the scope its name says: a copied file would otherwise answer for another project
      if (!this.d.fixture && scopeFile(parsed.value.scope) !== f.name) {
        skipped.push({ file: f.name, error: `the file holds scope ${parsed.value.scope}, which belongs in ${scopeFile(parsed.value.scope)}` });
        continue;
      }
      files.push(parsed.value);
    }
    for (const s of skipped) this.log(`skipped ${s.file}: ${s.error}`);
    return { ok: true, value: { files, items: allEntries(files), skipped } };
  }
}

export interface SettledSiteDeps extends SettledReaderDeps {
  gh: ConfigWriterDeps["gh"] & Pick<HiveGitHub, "file">;
  /**
   * Required by ConfigWriter's type and not asked on a correction: who may call is decided by the `/api/*` middleware (the site
   * cookie of a member of the hive, app.ts) before `change`, `retract` or `confirm` runs.
   */
  membership: ConfigWriterDeps["membership"];
  /** the FIRE for a file the hub could not write, and its clearing (the health light) */
  fire: { raise(hive: string, path: string, login: string, error: string): Promise<void>; clear(hive: string, path: string): void };
  /** a commit to `path` (`decisions/<scope>.json`) landed or needed none: the recorder ends the file's FIRE unless a dead or overdue answer still waits on it (W4) */
  committed?: (path: string) => void;
  /** the repos of the hive's projects: one of them also lists the hive-wide decisions (hiveWideHome) */
  projects?: () => string[];
}

/** the project whose page also lists the hive-wide decisions: the studio project, else the hive's own repo, else the first one */
export const hiveWideHome = (repos: string[]): string | null => repos.find((r) => /\/studio$/i.test(r)) ?? repos.find(isHiveRepo) ?? repos[0] ?? null;

/** the status and JSON body a route sends */
export type SiteReply<B = Record<string, unknown>> = { status: 200 | 400 | 404 | 409 | 502; body: B | { error: string } };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** what a correction decided for one file: the new file, or why not */
type Plan = { ok: true; file: SettledFile; refs: string[]; ref?: string } | { ok: false; status: 400 | 404 | 409; error: string };

export class SettledSite {
  readonly reader: SettledReader;
  private readonly writer: ConfigWriter;

  constructor(private d: SettledSiteDeps) {
    this.reader = new SettledReader(d);
    this.writer = new ConfigWriter({
      gh: d.gh,
      membership: d.membership,
      failed: async (h, path, login, error) => {
        this.log(`write to ${path} as ${login} failed: ${error}`);
        await d.fire.raise(h, path, login, error).catch((e: unknown) => this.log(`could not raise the FIRE for ${path}: ${errText(e)}`));
      },
      succeeded: (_h, path) => d.committed?.(path),
      written: () => this.reader.invalidate(),
    });
  }

  private now = (): Date => new Date(this.d.now?.() ?? Date.now());
  private log = (line: string): void => (this.d.log ?? ((l: string) => console.log(`hub: ${l}`)))(`settled: ${line}`);

  /** a commit landed in the config repo that the writer did not make (the recorder, the token route, a README replacement) */
  invalidate(): void {
    this.reader.invalidate();
  }

  peek = (): SettledItem[] => this.reader.peek();

  // ---- GET /api/settled ----

  /**
   * `project` is `all` (the default), `hive` or `owner/repo` (the studio project's brings the hive-wide entries too, see hiveWideHome); `q` the words to search (none: every entry of the view); `history`
   * adds replaced and retracted entries; `unconfirmed` keeps entries nobody confirmed. Answers through core's search and browse.
   */
  async query(p: { project?: string | null; q?: string | null; history?: boolean; unconfirmed?: boolean }): Promise<SiteReply<SettledReply>> {
    const project = (p.project ?? "").trim() || "all";
    if (project !== "all" && !isSettledScope(project)) return { status: 400, body: { error: "project must be all, hive or owner/repo" } };
    const loaded = await this.reader.load();
    if (!loaded.ok) return { status: 502, body: { error: loaded.error } };
    const snap = loaded.value;
    const home = hiveWideHome(this.d.projects?.() ?? []);
    const withHive = home !== null && sameScope(project, home);
    const pool = snap.items.filter((i) => (project === "all" || sameScope(i.scope, project) || (withHive && i.scope === "hive")) && (!p.unconfirmed || i.entry.confirmedBy === null));
    const words = (p.q ?? "").slice(0, QUESTION_CHARS_MAX).split(/\s+/).filter(Boolean);
    const opts = { history: !!p.history };
    const found = words.length ? search(pool, words, opts) : browse(pool, opts);
    return {
      status: 200,
      body: {
        entries: found.hits.slice(0, SETTLED_SHOWN).map(view),
        groups: found.groups,
        partial: found.partial,
        total: found.hits.length,
        scopes: snap.files.map((f) => f.scope),
        skipped: snap.skipped,
        readOnly: this.reader.readOnly,
      },
    };
  }

  // ---- the corrections ----

  /** `POST /api/settled/change {ref, answer}`: a confirmed entry by `login` that replaces `ref` (via hub, sources [ref], the question copied) */
  async change(login: string, body: unknown): Promise<SiteReply> {
    const ref = refField(body);
    if (typeof ref !== "string") return { status: 400, body: { error: ref.error } };
    const raw = (body as Record<string, unknown>).answer;
    if (typeof raw !== "string" || !raw.trim()) return { status: 400, body: { error: "answer must be the new answer, as text" } };
    const answer = scrub(raw.replace(/\r\n?/g, "\n").trim()).text;
    if (answer.length > ANSWER_MAX) return { status: 400, body: { error: `answer is limited to ${ANSWER_MAX} characters` } };
    return this.single(login, ref, `changed ${ref} on the site`, (file, old) => {
      let res;
      try {
        res = record(
          file,
          {
            decidedOn: this.now().toISOString().slice(0, 10), question: old.entry.question, answer, decidedBy: [login], via: "hub", sources: [old.ref], recordedBy: login,
            confirmedBy: login, supersedes: [old.ref],
          },
          this.now(),
        );
      } catch (e) {
        return { ok: false, status: 400, error: errText(e) };
      }
      return { ok: true, file: res.file, refs: [res.ref], ref: res.ref };
    });
  }

  /** `POST /api/settled/retract {ref, why}`: sets `retracted` on a current entry and on every older answer it replaced, so none of them comes back; the reason is scrubbed and clipped */
  async retract(login: string, body: unknown): Promise<SiteReply> {
    const ref = refField(body);
    if (typeof ref !== "string") return { status: 400, body: { error: ref.error } };
    const raw = (body as Record<string, unknown>).why;
    if (typeof raw !== "string" || !raw.trim()) return { status: 400, body: { error: "why must say why the entry is retracted" } };
    const why = scrub(raw.trim()).text.slice(0, ANSWER_MAX).trim();
    return this.single(login, ref, `retracted ${ref} on the site`, (file, old) => {
      const ids = chainIds(file, old.entry.id);
      const retracted = { by: login, at: this.now().toISOString(), why };
      return { ok: true, file: { ...file, entries: file.entries.map((e) => (ids.has(e.id) && !e.retracted ? { ...e, retracted } : e)) }, refs: [old.ref], ref: old.ref };
    });
  }

  /** `POST /api/settled/confirm {ref}` or `{batch}`: `confirmedBy` on one current unconfirmed entry, or on every current unconfirmed entry of one import */
  async confirm(login: string, body: unknown): Promise<SiteReply> {
    if (!isObj(body)) return { status: 400, body: { error: "body must be {ref} or {batch}" } };
    const hasRef = body.ref !== undefined;
    const hasBatch = body.batch !== undefined;
    if (hasRef === hasBatch) return { status: 400, body: { error: "send either ref or batch" } };
    if (hasRef) {
      const ref = refField(body);
      if (typeof ref !== "string") return { status: 400, body: { error: ref.error } };
      const r = await this.single(login, ref, `confirmed ${ref} on the site`, (file, old) => {
        if (old.entry.confirmedBy) return { ok: false, status: 400, error: `${old.ref} is already confirmed by ${old.entry.confirmedBy}` };
        return { ok: true, file: { ...file, entries: file.entries.map((e) => (e.id === old.entry.id ? { ...e, confirmedBy: login } : e)) }, refs: [old.ref], ref: old.ref };
      });
      return r.status === 200 ? { status: 200, body: { refs: [(r.body as { ref: string }).ref] } } : r;
    }
    const batch = body.batch;
    if (typeof batch !== "string" || !batch.trim() || batch.length > 200) return { status: 400, body: { error: "batch must be the import's id" } };
    if (this.reader.readOnly) return readOnly();
    const loaded = await this.reader.load();
    if (!loaded.ok) return { status: 502, body: { error: loaded.error } };
    const holding = loaded.value.files.filter((f) => f.entries.some((e) => e.batch === batch));
    if (!holding.length) return { status: 404, body: { error: `no entry came with the import ${batch}` } };
    const confirmed: string[] = [];
    for (const f of holding) {
      const others = loaded.value.files.filter((o) => o !== f);
      let landed: string[] = [];
      const r = await this.editFile(login, f.scope, `confirmed the entries of import ${batch} on the site`, (file) => {
        const items = allEntries([...others, file]);
        const todo = items.filter((i) => i.scope === file.scope && i.entry.batch === batch && i.status === "current" && i.entry.confirmedBy === null);
        landed = todo.map((i) => i.ref);
        if (!todo.length) return { ok: true, file, refs: [] };
        const ids = new Set(todo.map((i) => i.entry.id));
        return { ok: true, file: { ...file, entries: file.entries.map((e) => (ids.has(e.id) ? { ...e, confirmedBy: login } : e)) }, refs: landed };
      });
      if (r.status !== 200) return { status: r.status, body: { ...(r.body as Record<string, unknown>), confirmed } };
      confirmed.push(...landed);
    }
    if (!confirmed.length) return { status: 400, body: { error: `every current entry of the import ${batch} is already confirmed` } };
    return { status: 200, body: { refs: confirmed } };
  }

  // ---- one commit ----

  /** one entry of one file: read, check it is there and current, let `apply` change the file, commit as `login` */
  private async single(login: string, ref: string, what: string, apply: (file: SettledFile, old: SettledItem) => Plan): Promise<SiteReply> {
    if (this.reader.readOnly) return readOnly();
    const p = parseRef(ref)!;
    // the other files, as last read: a replacement an entry of another file names counts (the second commit of a cross-file supersession may still be coming)
    const loaded = await this.reader.load();
    const others = loaded.ok ? loaded.value.files.filter((f) => !sameScope(f.scope, p.scope)) : [];
    if (!loaded.ok) this.log(`correcting ${ref} without the other files: ${loaded.error}`);
    const r = await this.editFile(login, p.scope, what, (file) => {
      const entry = file.entries.find((e) => e.id === p.id);
      if (!entry) return { ok: false, status: 404, error: `${ref} names no entry` };
      const items = allEntries([...others, file]);
      const old = items.find((i) => i.scope === file.scope && i.entry.id === p.id)!;
      if (old.status !== "current") {
        const why = old.status === "retracted" ? "it was retracted" : `it was replaced by ${old.replacedBy}`;
        return { ok: false, status: 400, error: `${old.ref} is not current: ${why}` };
      }
      return apply(file, old);
    });
    if (r.status !== 200) return r;
    return { status: 200, body: { ref: (r.body as { ref: string }).ref } };
  }

  /** the ConfigWriter edit of one scope's file; `plan` runs on the file as freshly read (and again after a sha conflict) */
  private async editFile(login: string, scope: string, what: string, plan: (file: SettledFile) => Plan): Promise<SiteReply> {
    let path: string;
    try {
      path = scopeFile(scope);
    } catch (e) {
      return { status: 400, body: { error: errText(e) } };
    }
    let outcome: Plan | null = null;
    const change = (cur: unknown): WriteResult<unknown> => {
      const fail = (status: 400 | 404 | 409, error: string): WriteResult<never> => {
        outcome = { ok: false, status, error };
        return { ok: false, status: status === 404 ? 400 : status, error };
      };
      if (cur === undefined) return fail(404, `${path} does not exist`);
      const parsed = parseSettledFile(JSON.stringify(cur));
      if (!parsed.ok) return fail(409, `${path} is not a valid settled file: ${parsed.error}`);
      const next = plan(parsed.value);
      if (!next.ok) return fail(next.status, next.error);
      if (!fitsSettledSize(next.file)) return fail(409, `${path} would pass the size limit; split the file`);
      outcome = next;
      return { ok: true, value: JSON.parse(serializeSettledFile(next.file)) };
    };
    const validate = (v: unknown): Parsed<unknown> => {
      const p = parseSettledFile(JSON.stringify(v));
      return p.ok ? { ok: true, value: v } : p;
    };
    const r = await this.writer.edit(this.d.hive, login, path, change, validate, what);
    const o = outcome as Plan | null;
    if (o && !o.ok) {
      // a file too large is the file's problem for everyone: its FIRE is raised here (the 409 gets none from the writer)
      if (o.status === 409 && /size limit/.test(o.error)) await this.d.fire.raise(this.d.hive, path, login, o.error).catch(() => {});
      return { status: o.status, body: { error: o.error } };
    }
    if (!r.ok) return { status: r.status, body: { error: r.error } };
    return { status: 200, body: { ref: o && o.ok ? o.ref ?? o.refs[0] ?? "" : "" } };
  }
}

const readOnly = (): SiteReply => ({ status: 409, body: { error: "the dev fixture is read-only: nothing is written to GitHub" } });

/** the body's `ref`, validated, or the problem */
function refField(body: unknown): string | { error: string } {
  if (!isObj(body)) return { error: "body must be an object with a ref" };
  const ref = body.ref;
  if (typeof ref !== "string" || !parseRef(ref)) return { error: "ref must be an entry ref like acme/game:D3 or hive:D1" };
  try {
    scopeFile(parseRef(ref)!.scope);
  } catch {
    return { error: "ref must be an entry ref like acme/game:D3 or hive:D1" };
  }
  return ref;
}

/** an entry as the site's list shows it */
function view(i: SettledItem): SettledEntryView {
  const e = i.entry;
  return {
    ref: i.ref, scope: i.scope, question: e.question, answer: e.answer, decidedOn: e.decidedOn, recordedAt: e.recordedAt, decidedBy: e.decidedBy, via: e.via, sources: e.sources,
    recordedBy: e.recordedBy, confirmedBy: e.confirmedBy, supersedes: e.supersedes, supersededBy: e.supersededBy, related: e.related, retracted: e.retracted, tags: e.tags ?? [],
    batch: e.batch ?? null, status: i.status, replacedBy: i.replacedBy,
  };
}
