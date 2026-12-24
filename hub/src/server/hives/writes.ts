// The hub's writes to a hive's config repo (spec section 4, issue #327). People's decisions live in git (ADR 0002) and
// the core never pushes there: every change goes through here, as a commit authored by the signed-in member. Each write
// reads the file and its blob sha, applies one change, validates the result by the core's rules and commits over that
// sha, retrying once from a fresh read if someone committed in between. A bad request is a 400 and changes nothing. A
// write GitHub refuses or cannot take is a 502 or 409 and a FIRE, which clears on the next good write of that file.
import { EFFORTS, MAX_ABSENT_HOURS, MAX_OVERLOAD_HOURS, MODEL_JOBS, MODEL_RE, PLANS, ROLLOUT_RANGE, costTrackerUrlProblem, fileSetting, type Effort, type ModelJob, type ReleaseTrial, type Rollout } from "../../shared/core/config.js";
import type { Parsed } from "../../shared/core/protocol.js";
import { PROJECT_RE, RELEASE_RE, json, parseAccount, parseHive, parseProjects } from "./decisions.js";
import type { HiveGitHub } from "./github.js";
import { LOGIN_RE } from "./github.js";

export type WriteResult<T = void> = { ok: true; value: T } | { ok: false; status: 400 | 409 | 502; error: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (error: string): WriteResult<never> => ({ ok: false, status: 400, error });
const stale = (error: string): WriteResult<never> => ({ ok: false, status: 409, error });
const lc = (s: string) => s.toLowerCase();

/** ntfy topics: letters, digits, _ and -, at most 64 (ntfy's own rule) */
export const NTFY_TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface ConfigWriterDeps {
  gh: Pick<HiveGitHub, "fileWithSha" | "putFile" | "userId" | "repoVisible" | "dir">;
  membership: { isMember(hive: string, login: string): Promise<Parsed<boolean>> };
  /** a write failed: raise the FIRE for this file */
  failed(hive: string, path: string, login: string, error: string): Promise<void>;
  /** a write landed: clear this file's FIRE */
  succeeded(hive: string, path: string): void;
  /** the file holds what was saved (a commit landed, or it already did): re-read the decisions, re-elect, tell the machines */
  written(hive: string): void;
}

// ---- the changes, pure: the file's current JSON (undefined when it does not exist) in, the new JSON out ----

export interface ProjectUpdate {
  paused?: boolean;
  ticketMaker?: "full" | "suggestions" | "off";
}

export interface AccountUpdate {
  succession?: number | null;
  paused?: boolean;
  maxWorkers?: number | null;
  limits?: Record<string, number>;
}

export interface SettingsUpdate {
  release?: string;
  autoUpgrade?: boolean;
  /** build tickets with Atlas (#550); only for a hive whose accounts get Atlas through Jahnel Group */
  atlas?: boolean;
  ntfyTopic?: string | null;
  drill?: boolean;
  /** hours with no machine report after which an account is absent and the triagemaster takes its tickets (#458) */
  absentHours?: number;
  /** hours a machine stays overloaded before it is a FIRE (#605) */
  overloadHours?: number;
  /** the release one machine is trying (#593): written by the hub's own rollout, never by a member; null ends it */
  trial?: ReleaseTrial | null;
  /** how releases roll out (#593): the numbers to change; the others the file names are kept */
  rollout?: Partial<Rollout>;
  /** the jobs to change (#428): each job's model, effort or both; the other jobs the file names are kept as they are */
  models?: Partial<Record<ModelJob, JobChange>>;
  /** where the cost tracker is (#607), an https:// address; empty removes it. Private (see HiveSettings) */
  costTrackerUrl?: string;
}

/** one job's change (#428): its model, its effort, or both */
export interface JobChange {
  model?: string;
  effort?: Effort;
}

const projectList = (cur: unknown): WriteResult<Obj[]> =>
  cur === undefined ? { ok: true, value: [] } : Array.isArray(cur) && cur.every(isObj) ? { ok: true, value: cur as Obj[] } : stale("projects.json is not a list of projects; fix it in git first");

const find = (list: Obj[], repo: string) => list.findIndex((p) => typeof p.repo === "string" && lc(p.repo) === lc(repo));

export function addProject(cur: unknown, repo: string): WriteResult<unknown> {
  if (!PROJECT_RE.test(repo)) return bad("repo must be owner/name");
  const list = projectList(cur);
  if (!list.ok) return list;
  if (find(list.value, repo) >= 0) return bad(`${repo} is already a project of this hive`);
  return { ok: true, value: [...list.value, { repo, paused: false, ticketMaker: "suggestions", rules: {} }] };
}

export function removeProject(cur: unknown, repo: string): WriteResult<unknown> {
  const list = projectList(cur);
  if (!list.ok) return list;
  const i = find(list.value, repo);
  if (i < 0) return bad(`${repo} is not a project of this hive`);
  return { ok: true, value: list.value.filter((_, k) => k !== i) };
}

/** `repos` is the whole list in its new order; anything else means the list changed since the page loaded */
export function orderProjects(cur: unknown, repos: unknown): WriteResult<unknown> {
  if (!Array.isArray(repos) || !repos.every((r) => typeof r === "string")) return bad("order must be a list of owner/name");
  const list = projectList(cur);
  if (!list.ok) return list;
  const out: Obj[] = [];
  for (const r of repos as string[]) {
    const i = find(list.value, r);
    if (i < 0 || out.includes(list.value[i]!)) return stale("the project list changed since you loaded it; reload and try again");
    out.push(list.value[i]!);
  }
  if (out.length !== list.value.length) return stale("the project list changed since you loaded it; reload and try again");
  return { ok: true, value: out };
}

export function updateProject(cur: unknown, repo: string, update: unknown): WriteResult<unknown> {
  if (!isObj(update)) return bad("the change must be {paused?, ticketMaker?}");
  const keys = Object.keys(update).filter((k) => k !== "repo");
  if (!keys.length) return bad("nothing to change: send paused or ticketMaker");
  for (const k of keys) if (k !== "paused" && k !== "ticketMaker") return bad(`unknown project setting ${k}`);
  if (update.paused !== undefined && typeof update.paused !== "boolean") return bad("paused must be true or false");
  if (update.ticketMaker !== undefined && update.ticketMaker !== "full" && update.ticketMaker !== "suggestions" && update.ticketMaker !== "off") return bad('ticketMaker must be "full", "suggestions" or "off"');
  const list = projectList(cur);
  if (!list.ok) return list;
  const i = find(list.value, repo);
  if (i < 0) return bad(`${repo} is not a project of this hive`);
  const next = list.value.slice();
  next[i] = { ...next[i], ...(update.paused !== undefined ? { paused: update.paused } : {}), ...(update.ticketMaker !== undefined ? { ticketMaker: update.ticketMaker } : {}) };
  return { ok: true, value: next };
}

const numOrNull = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);

export function updateAccount(cur: unknown, update: unknown): WriteResult<unknown> {
  if (!isObj(update)) return bad("the change must be {succession?, paused?, maxWorkers?, limits?, plan?}");
  const keys = Object.keys(update);
  if (!keys.length) return bad("nothing to change");
  for (const k of keys) if (!["succession", "paused", "maxWorkers", "limits", "plan"].includes(k)) return bad(`unknown account setting ${k}`);
  if (update.succession !== undefined && !numOrNull(update.succession)) return bad("succession must be a number ≥ 0 or null");
  if (update.maxWorkers !== undefined && !numOrNull(update.maxWorkers)) return bad("maxWorkers must be a number ≥ 0 or null");
  if (update.paused !== undefined && typeof update.paused !== "boolean") return bad("paused must be true or false");
  if (update.plan !== undefined && !(PLANS as readonly unknown[]).includes(update.plan)) return bad(`plan must be one of ${PLANS.join(", ")}`);
  if (update.limits !== undefined && (!isObj(update.limits) || !Object.values(update.limits).every((v) => typeof v === "number" && Number.isFinite(v))))
    return bad("limits must be an object of numbers");
  if (cur !== undefined && !isObj(cur)) return stale("the account file is not a JSON object; fix it in git first");
  const base: Obj = cur === undefined ? { succession: null, paused: false, maxWorkers: null, limits: {} } : cur;
  const next: Obj = { ...base, ...update };
  return { ok: true, value: next };
}

/** one job's change: only model and effort, at least one, each a value hive.json accepts (#428) */
const jobChangeOk = (c: unknown): boolean =>
  isObj(c) &&
  Object.keys(c).length > 0 &&
  Object.keys(c).every((k) => k === "model" || k === "effort") &&
  (c.model === undefined || (typeof c.model === "string" && MODEL_RE.test(c.model))) &&
  (c.effort === undefined || (EFFORTS as readonly unknown[]).includes(c.effort));

/** the models change (#428): an object of known jobs (at least one), each with a change to its model, its effort or both */
export const modelsChangeOk = (v: unknown): boolean =>
  isObj(v) && Object.keys(v).length > 0 && Object.entries(v).every(([job, change]) => (MODEL_JOBS as readonly string[]).includes(job) && jobChangeOk(change));

export function updateSettings(cur: unknown, update: unknown): WriteResult<unknown> {
  if (!isObj(update)) return bad("the change must be {release?, autoUpgrade?, atlas?, ntfyTopic?, drill?, absentHours?, overloadHours?, models?, rollout?, costTrackerUrl?}");
  const keys = Object.keys(update);
  if (!keys.length) return bad("nothing to change");
  for (const k of keys) if (!["release", "autoUpgrade", "atlas", "ntfyTopic", "drill", "absentHours", "overloadHours", "models", "trial", "rollout", "costTrackerUrl"].includes(k)) return bad(`${k} cannot be changed from the hub`);
  if (update.models !== undefined && !modelsChangeOk(update.models))
    return bad(`models must name jobs (${MODEL_JOBS.join(", ")}), each with a model (haiku, sonnet, opus or a claude-* id), an effort (${EFFORTS.join(", ")}) or both`);
  if (update.release !== undefined && (typeof update.release !== "string" || !RELEASE_RE.test(update.release))) return bad("release must be a release tag like v2.0.0");
  if (update.autoUpgrade !== undefined && typeof update.autoUpgrade !== "boolean") return bad("autoUpgrade must be true or false");
  if (update.drill !== undefined && typeof update.drill !== "boolean") return bad("drill must be true or false");
  if (update.atlas !== undefined && typeof update.atlas !== "boolean") return bad("atlas must be true or false");
  if (update.absentHours !== undefined && (typeof update.absentHours !== "number" || !Number.isInteger(update.absentHours) || update.absentHours < 1 || update.absentHours > MAX_ABSENT_HOURS))
    return bad(`absentHours must be a whole number of hours from 1 to ${MAX_ABSENT_HOURS}`);
  if (update.overloadHours !== undefined && (typeof update.overloadHours !== "number" || !Number.isInteger(update.overloadHours) || update.overloadHours < 1 || update.overloadHours > MAX_OVERLOAD_HOURS))
    return bad(`overloadHours must be a whole number of hours from 1 to ${MAX_OVERLOAD_HOURS}`);
  if (update.rollout !== undefined) {
    if (!isObj(update.rollout) || !Object.keys(update.rollout).length) return bad(`rollout must name ${Object.keys(ROLLOUT_RANGE).join(", ")}`);
    for (const [k, v] of Object.entries(update.rollout)) {
      const range = Object.hasOwn(ROLLOUT_RANGE, k) ? ROLLOUT_RANGE[k as keyof Rollout] : null;
      if (!range) return bad(`rollout.${k} is not a setting`);
      if (typeof v !== "number" || !Number.isInteger(v) || v < range[0] || v > range[1]) return bad(`rollout.${k} must be a whole number from ${range[0]} to ${range[1]}`);
    }
  }
  if (update.ntfyTopic !== undefined && update.ntfyTopic !== null && (typeof update.ntfyTopic !== "string" || !NTFY_TOPIC_RE.test(update.ntfyTopic)))
    return bad("ntfyTopic must be letters, digits, _ or - (at most 64), or null to turn it off");
  let costTrackerUrl: string | undefined;
  if (update.costTrackerUrl !== undefined) {
    costTrackerUrl = typeof update.costTrackerUrl === "string" ? update.costTrackerUrl.trim() : undefined;
    if (costTrackerUrl !== "") {
      const problem = costTrackerUrlProblem(costTrackerUrl);
      if (problem) return bad(problem);
    }
  }
  if (cur === undefined) return stale("hive.json does not exist in the config repo");
  if (!isObj(cur)) return stale("hive.json is not a JSON object; fix it in git first");
  const next: Obj = { ...cur, ...update };
  if (next.trial === null) delete next.trial;
  if (costTrackerUrl === "") delete next.costTrackerUrl;
  else if (costTrackerUrl !== undefined) next.costTrackerUrl = costTrackerUrl;
  if (isObj(update.rollout)) next.rollout = { ...(isObj(cur.rollout) ? cur.rollout : {}), ...update.rollout };
  // a models change lands job by job: each named job takes its change on what the file has for it; the other jobs stay as they are
  if (isObj(update.models)) {
    const models: Obj = { ...(isObj(cur.models) ? cur.models : {}) };
    for (const [job, change] of Object.entries(update.models) as [ModelJob, JobChange][]) {
      const was = fileSetting(job, models[job]);
      models[job] = { model: change.model ?? was.model, effort: change.effort ?? was.effort };
    }
    next.models = models;
  }
  return { ok: true, value: next };
}

/**
 * a settings change in words, for the commit message and the hub's announcement: each value as `show` writes it, except
 * the cost tracker address, which is private (#607) and only said to be set or removed
 */
export function describeSettings(update: Record<string, unknown>, show: (v: unknown) => string = (v) => JSON.stringify(v)): string {
  const values = Object.entries(update)
    .filter(([k]) => k !== "costTrackerUrl")
    .map(([k, v]) => `${k}=${show(v)}`);
  const set = values.length ? `set ${values.join(" ")}` : "";
  const url = update.costTrackerUrl;
  if (url === undefined) return set;
  const tracker = typeof url === "string" && !url.trim() ? "removed the cost tracker address" : "set the cost tracker address";
  return set ? `${tracker}, ${set}` : tracker;
}

// ---- the writer ----

export class ConfigWriter {
  /** login -> GitHub user id, for the noreply author address */
  private ids = new Map<string, number>();

  constructor(private d: ConfigWriterDeps) {}

  private async author(login: string): Promise<Parsed<{ name: string; email: string }>> {
    let id = this.ids.get(lc(login));
    if (id === undefined) {
      const r = await this.d.gh.userId(login);
      if (!r.ok) return r;
      id = r.value;
      this.ids.set(lc(login), id);
    }
    return { ok: true, value: { name: login, email: `${id}+${login}@users.noreply.github.com` } };
  }

  /**
   * read `path`, apply `change`, validate with `validate`, commit as `login`. A request the change refuses is returned as
   * it is and touches nothing; everything that goes wrong talking to GitHub is a FIRE.
   */
  edit(hive: string, login: string, path: string, change: (cur: unknown) => WriteResult<unknown>, validate: (v: unknown) => Parsed<unknown>, what: string): Promise<WriteResult> {
    return this.editText(hive, login, path, (raw) => {
      let cur: unknown = undefined;
      if (raw !== undefined) {
        const parsed = json(path, raw);
        if (!parsed.ok) return stale(`${parsed.error}; fix it in git first`);
        cur = parsed.value;
      }
      const next = change(cur);
      if (!next.ok) return next;
      const valid = validate(next.value);
      if (!valid.ok) return stale(`the change would leave ${path} invalid: ${valid.error}`);
      return { ok: true, value: `${JSON.stringify(next.value, null, 2)}\n` };
    }, what);
  }

  /**
   * `edit` for any text file: `change` gets the file's text (undefined when it does not exist) and answers the new one.
   * `what` ends the commit message; as a function it is read after the change that is being committed.
   */
  async editText(hive: string, login: string, path: string, change: (cur: string | undefined) => WriteResult<string>, what: string | (() => string)): Promise<WriteResult> {
    const fail = async (status: 409 | 502, error: string): Promise<WriteResult> => {
      await this.d.failed(hive, path, login, error);
      return { ok: false, status, error };
    };
    const author = await this.author(login);
    if (!author.ok) return fail(502, author.error);
    for (let attempt = 0; attempt < 2; attempt++) {
      const f = await this.d.gh.fileWithSha(hive, path);
      if (!f.ok) return fail(502, f.error);
      const next = change(f.value?.text);
      if (!next.ok) return next;
      if (f.value && next.value === f.value.text) {
        this.d.succeeded(hive, path);
        // the hub's cached read may predate what the file holds (a commit whose answer was lost, one made in git)
        this.d.written(hive);
        return { ok: true, value: undefined };
      }
      const message = `hub: ${login} ${typeof what === "string" ? what : what()}`;
      const put = await this.d.gh.putFile(hive, path, next.value, f.value?.sha ?? null, message, author.value);
      if (!put.ok) return fail(502, put.error);
      if (put.value === "conflict") continue;
      this.d.succeeded(hive, path);
      this.d.written(hive);
      return { ok: true, value: undefined };
    }
    return fail(409, `${path} kept changing while the hub wrote it; try again`);
  }

  addProject(hive: string, login: string, repo: unknown): Promise<WriteResult> {
    return this.projects(hive, login, `added project ${String(repo)}`, async () => {
      if (typeof repo !== "string" || !PROJECT_RE.test(repo)) return bad("repo must be owner/name");
      const seen = await this.d.gh.repoVisible(repo);
      if (!seen.ok) return { ok: false, status: 502, error: seen.error };
      if (!seen.value) return bad(`the hub cannot see ${repo}: check the name, and that the hub's GitHub token can read it`);
      return { ok: true, value: (cur: unknown) => addProject(cur, repo) };
    });
  }

  removeProject(hive: string, login: string, repo: unknown): Promise<WriteResult> {
    return this.projects(hive, login, `removed project ${String(repo)}`, async () =>
      typeof repo === "string" ? { ok: true, value: (cur: unknown) => removeProject(cur, repo) } : bad("repo must be owner/name"),
    );
  }

  orderProjects(hive: string, login: string, repos: unknown): Promise<WriteResult> {
    return this.projects(hive, login, "reordered projects", async () => ({ ok: true, value: (cur: unknown) => orderProjects(cur, repos) }));
  }

  updateProject(hive: string, login: string, repo: unknown, update: unknown): Promise<WriteResult> {
    const what = isObj(update) ? Object.entries(update).filter(([k]) => k !== "repo").map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ") : "";
    return this.projects(hive, login, `set ${String(repo)} ${what}`, async () =>
      typeof repo === "string" ? { ok: true, value: (cur: unknown) => updateProject(cur, repo, update) } : bad("repo must be owner/name"),
    );
  }

  private async projects(hive: string, login: string, what: string, prepare: () => Promise<WriteResult<(cur: unknown) => WriteResult<unknown>>>): Promise<WriteResult> {
    const p = await prepare();
    if (!p.ok) return p;
    return this.edit(hive, login, "projects.json", p.value, parseProjects, what);
  }

  async updateAccount(hive: string, login: string, account: string, update: unknown): Promise<WriteResult> {
    if (!LOGIN_RE.test(account)) return bad(`${account} is not a GitHub login`);
    const m = await this.d.membership.isMember(hive, account);
    if (!m.ok) return { ok: false, status: 502, error: m.error };
    if (!m.value) return bad(`${account} is not a member of this hive (a collaborator on its config repo)`);
    // keep the spelling of an existing file, so two files never differ only in case
    const names = await this.d.gh.dir(hive, "accounts");
    if (!names.ok) return { ok: false, status: 502, error: names.error };
    const existing = (names.value ?? []).find((n) => lc(n) === `${lc(account)}.json`);
    const file = existing ?? `${account}.json`;
    const fileLogin = file.slice(0, -5);
    const what = isObj(update) ? `set ${account} ${Object.entries(update).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ")}` : `set ${account}`;
    return this.edit(hive, login, `accounts/${file}`, (cur) => updateAccount(cur, update), (v) => parseAccount(fileLogin, v), what);
  }

  /** `read`: what the caller decided from; when hive.json says otherwise by now, nothing is written (#593) */
  updateSettings(hive: string, login: string, update: unknown, read?: { release: string; autoUpgrade: boolean }): Promise<WriteResult> {
    const what = isObj(update) ? describeSettings(update) : "changed settings";
    return this.edit(hive, login, "hive.json", (cur) => {
      if (read && isObj(cur) && (cur.release !== read.release || (cur.autoUpgrade ?? false) !== read.autoUpgrade)) return stale("the release or auto-upgrade changed meanwhile");
      return updateSettings(cur, update);
    }, parseHive, what);
  }
}
