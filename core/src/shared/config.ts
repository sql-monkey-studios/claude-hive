// Schemas for machine.json and the config repo (spec sections 3 and 4), shared by the core and the hub so both read
// the config repo the same way. Hand-written validators: each returns every problem it finds, with the path to the bad
// field, so a broken file is reported in full in one FAIL (check H03). Pure TypeScript with no imports, like
// protocol.ts: the hub's build copies this folder into hub/src/shared/core/ (hub/scripts/sync-core.mjs, #344).

/** a validated value, or every problem found; the same shape as core's Result */
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const err = <T = never>(error: string): Parsed<T> => ({ ok: false, error });

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LOGIN_RE = /^[A-Za-z0-9-]+$/;

export interface MachineAccount {
  login: string;
  /** the CLAUDE_CONFIG_DIR this account's sessions use; ~ is expanded */
  claudeConfigDir: string;
  /** ordered: the first hive is served first (grill round 8 item 10) */
  hives: string[];
}

export interface MachineConfig {
  version: 1;
  machineId: string;
  accounts: MachineAccount[];
}

export interface HiveSettings {
  name: string;
  hubUrl: string;
  /** a claude-hive release tag */
  release: string;
  autoUpgrade: boolean;
  ntfyTopic: string | null;
  /** the weekly recovery drill (spec module 20); absent = on, false = off */
  drill?: boolean;
  /** the model and effort per job (#428), only the jobs the file names (normalized: a model string gets its job's default effort); the rest run on DEFAULT_MODELS (see settingOf) */
  models?: Partial<HiveModels>;
  /** hours with no fresh machine report after which an account counts as absent and the triagemaster takes its tickets (#458); absent = DEFAULT_ABSENT_HOURS */
  absentHours?: number;
  /**
   * build tickets with Atlas (#550); absent = off. Atlas reaches an account only through Jahnel Group's Claude organization,
   * so a hive outside JG builds with plain Claude Code. On, every account must have Atlas (check A08).
   */
  atlas?: boolean;
}

/** the hive builds with Atlas (#550): only when hive.json says so */
export const atlasOn = (s: Pick<HiveSettings, "atlas"> | null | undefined): boolean => s?.atlas === true;

/** an account with no fresh machine report for this many hours is absent (#458), unless hive.json sets another number */
export const DEFAULT_ABSENT_HOURS = 16;
/** the most hours the site accepts for the absence threshold: a week */
export const MAX_ABSENT_HOURS = 168;

/** the hours without a machine report after which an account counts as absent (#458): the hive's setting, else the default */
export function absentHoursOf(settings: { absentHours?: number }): number {
  return settings.absentHours ?? DEFAULT_ABSENT_HOURS;
}

/** the jobs that run on a model of the hive's choosing (#428): a pass by its start reason, a chat ask, a What's-new summary */
export const MODEL_JOBS = ["devPass", "reviewPass", "reviewRisky", "tmPass", "wake", "chat", "summary"] as const;
export type ModelJob = (typeof MODEL_JOBS)[number];

/** a model the hive passes to `claude --model`: an alias (haiku, sonnet, opus) or a full claude-* model id */
export const MODEL_RE = /^(haiku|sonnet|opus|claude-[a-z0-9.-]+(\[1m\])?)$/;
/** the effort levels `claude --effort` takes (#428) */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/** what a job runs on: the model and effort the hive passes to claude (#428) */
export interface JobModel {
  model: string;
  effort: Effort;
}
/** every job's setting, the hive's choice or the default */
export type HiveModels = Record<ModelJob, JobModel>;

/** the cheapest model and effort that do each job without losing quality (#428); a job the file does not name runs on its default */
export const DEFAULT_MODELS: HiveModels = {
  devPass: { model: "sonnet", effort: "high" },
  reviewPass: { model: "sonnet", effort: "high" },
  reviewRisky: { model: "opus", effort: "high" },
  tmPass: { model: "sonnet", effort: "high" },
  wake: { model: "haiku", effort: "low" },
  chat: { model: "sonnet", effort: "high" },
  summary: { model: "haiku", effort: "medium" },
};

/** a job's value in hive.json: a model string (its effort is the job's default), or {model, effort} */
export type ModelSetting = string | JobModel;

/** the setting a job runs on: the hive.json setting, else the job's default (#428) */
export function settingOf(settings: { models?: Partial<HiveModels> }, job: ModelJob): JobModel {
  return settings.models?.[job] ?? DEFAULT_MODELS[job];
}

/** every job's setting, the hive's choice or the default (#428): what the site's Models rows show */
export function hiveModels(settings: { models?: Partial<HiveModels> }): HiveModels {
  return Object.fromEntries(MODEL_JOBS.map((job) => [job, settingOf(settings, job)])) as HiveModels;
}

/**
 * one job's setting as hive.json holds it, read for a change to merge into (#428): a model string is that model with the
 * job's default effort; an object gives its fields; anything else is the default. Validation is parseHiveSettings' job.
 */
export function fileSetting(job: ModelJob, raw: unknown): JobModel {
  const dflt = DEFAULT_MODELS[job];
  if (typeof raw === "string") return { model: raw, effort: dflt.effort };
  const o: Record<string, unknown> = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    model: typeof o.model === "string" ? o.model : dflt.model,
    effort: typeof o.effort === "string" ? (o.effort as Effort) : dflt.effort,
  };
}

export interface ProjectEntry {
  repo: string;
  paused: boolean;
  /** full: own ideas and bug hunting too; suggestions (the default: every ticket-maker stays on suggestions until a member changes it): members' requests and CI only, the
   * rest waits for a member's approval; off: nothing new is filed */
  ticketMaker: "full" | "suggestions" | "off";
  /** how the merger merges this project's PRs */
  mergeMethod: "merge" | "squash" | "rebase";
  rules: Record<string, string>;
}

/** an account's Claude plan (#470): weights its share of the hive's weekly budget; absent from the file = pro */
export const PLANS = ["pro", "max5", "max20"] as const;
export type Plan = (typeof PLANS)[number];
/** how much weekly usage a plan holds, relative to Pro */
export const PLAN_WEIGHT: Record<Plan, number> = { pro: 1, max5: 5, max20: 20 };

export interface AccountSettings {
  succession: number | null;
  paused: boolean;
  maxWorkers: number | null;
  limits: Record<string, number>;
  plan: Plan;
}

export interface HiveConfig {
  id: string;
  settings: HiveSettings;
  /** in priority order */
  projects: ProjectEntry[];
  accounts: Record<string, AccountSettings>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

class Checker {
  problems: string[] = [];
  constructor(private file: string) {}
  bad(path: string, want: string, got: unknown) {
    this.problems.push(`${this.file}: ${path} must be ${want} (got ${JSON.stringify(got) ?? "nothing"})`);
  }
  str(o: Obj, k: string, path: string, re?: RegExp): string {
    const v = o[k];
    if (typeof v !== "string" || v === "" || (re && !re.test(v))) {
      this.bad(`${path}${k}`, re ? `a string matching ${re}` : "a non-empty string", v);
      return "";
    }
    return v;
  }
  bool(o: Obj, k: string, path: string, dflt: boolean): boolean {
    const v = o[k];
    if (v === undefined) return dflt;
    if (typeof v !== "boolean") {
      this.bad(`${path}${k}`, "true or false", v);
      return dflt;
    }
    return v;
  }
  numOrNull(o: Obj, k: string, path: string): number | null {
    const v = o[k];
    if (v === undefined || v === null) return null;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      this.bad(`${path}${k}`, "a number ≥ 0 or null", v);
      return null;
    }
    return v;
  }
  /** hive.json's `models`: an object of job -> setting; a job this release does not know is ignored (a newer release may add one); a bad setting for a known job is a problem */
  models(o: Obj): Partial<HiveModels> | undefined {
    if (o.models === undefined) return undefined;
    if (!isObj(o.models)) {
      this.bad("models", `an object of ${MODEL_JOBS.join(", ")} (each a model or {model, effort})`, o.models);
      return undefined;
    }
    const out: Partial<HiveModels> = {};
    for (const [job, raw] of Object.entries(o.models)) {
      if (!(MODEL_JOBS as readonly string[]).includes(job)) continue; // a job a newer release added: this one ignores it
      const s = this.jobSetting(job as ModelJob, raw);
      if (s) out[job as ModelJob] = s;
    }
    return out;
  }
  /** one job's value: a model string (its effort is the job's default) or {model, effort}; null when it has a problem */
  private jobSetting(job: ModelJob, raw: unknown): JobModel | null {
    const path = `models.${job}`;
    if (typeof raw === "string") {
      if (MODEL_RE.test(raw)) return { model: raw, effort: DEFAULT_MODELS[job].effort };
      this.bad(path, "haiku, sonnet, opus, a claude-* model id, or {model, effort}", raw);
      return null;
    }
    if (!isObj(raw)) {
      this.bad(path, "haiku, sonnet, opus, a claude-* model id, or {model, effort}", raw);
      return null;
    }
    let valid = true;
    for (const k of Object.keys(raw)) {
      if (k !== "model" && k !== "effort") {
        this.problems.push(`hive.json: ${path}.${k} is not a setting (model, effort)`);
        valid = false;
      }
    }
    if (typeof raw.model !== "string" || !MODEL_RE.test(raw.model)) {
      this.bad(`${path}.model`, "haiku, sonnet, opus or a claude-* model id", raw.model);
      valid = false;
    }
    if (!(EFFORTS as readonly unknown[]).includes(raw.effort)) {
      this.bad(`${path}.effort`, EFFORTS.join(", "), raw.effort);
      valid = false;
    }
    return valid ? { model: raw.model as string, effort: raw.effort as Effort } : null;
  }
  done<T>(value: T): Parsed<T> {
    return this.problems.length ? err(this.problems.join("; ")) : ok(value);
  }
}

export function parseMachine(raw: unknown): Parsed<MachineConfig> {
  const c = new Checker("machine.json");
  if (!isObj(raw)) return err("machine.json: must be a JSON object");
  if (raw.version !== 1) c.bad("version", "1", raw.version);
  const machineId = c.str(raw, "machineId", "");
  const accounts: MachineAccount[] = [];
  if (!Array.isArray(raw.accounts)) c.bad("accounts", "a list", raw.accounts);
  else
    raw.accounts.forEach((a, i) => {
      const p = `accounts[${i}].`;
      if (!isObj(a)) return c.bad(`accounts[${i}]`, "an object", a);
      const login = c.str(a, "login", p, LOGIN_RE);
      const claudeConfigDir = c.str(a, "claudeConfigDir", p);
      const hives: string[] = [];
      if (!Array.isArray(a.hives)) c.bad(`${p}hives`, "a list of owner/name", a.hives);
      else
        a.hives.forEach((h, j) => {
          if (typeof h !== "string" || !REPO_RE.test(h)) c.bad(`${p}hives[${j}]`, "owner/name", h);
          else hives.push(h);
        });
      if (accounts.some((x) => x.login === login)) c.bad(`${p}login`, "unique on this machine", login);
      accounts.push({ login, claudeConfigDir, hives });
    });
  return c.done({ version: 1 as const, machineId, accounts });
}

export function parseHiveSettings(raw: unknown): Parsed<HiveSettings> {
  const c = new Checker("hive.json");
  if (!isObj(raw)) return err("hive.json: must be a JSON object");
  const name = c.str(raw, "name", "");
  const hubUrl = c.str(raw, "hubUrl", "", /^https?:\/\/\S+$/);
  const release = c.str(raw, "release", "", /^v\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/);
  const autoUpgrade = c.bool(raw, "autoUpgrade", "", false);
  let ntfyTopic: string | null = null;
  if (raw.ntfyTopic !== undefined && raw.ntfyTopic !== null) {
    if (typeof raw.ntfyTopic !== "string" || raw.ntfyTopic === "") c.bad("ntfyTopic", "a string or null", raw.ntfyTopic);
    else ntfyTopic = raw.ntfyTopic;
  }
  const drill = c.bool(raw, "drill", "", true);
  const atlas = c.bool(raw, "atlas", "", false);
  const models = c.models(raw);
  let absentHours: number | undefined;
  if (raw.absentHours !== undefined) {
    if (typeof raw.absentHours !== "number" || !Number.isFinite(raw.absentHours) || raw.absentHours < 1 || raw.absentHours > MAX_ABSENT_HOURS) c.bad("absentHours", `a number of hours from 1 to ${MAX_ABSENT_HOURS}`, raw.absentHours);
    else absentHours = raw.absentHours;
  }
  return c.done({ name, hubUrl, release, autoUpgrade, ntfyTopic, ...(raw.drill === undefined ? {} : { drill }), ...(models === undefined ? {} : { models }), ...(absentHours === undefined ? {} : { absentHours }), ...(raw.atlas === undefined ? {} : { atlas }) });
}

export function parseProjects(raw: unknown): Parsed<ProjectEntry[]> {
  const c = new Checker("projects.json");
  if (!Array.isArray(raw)) return err("projects.json: must be a JSON list");
  const list: ProjectEntry[] = [];
  raw.forEach((p, i) => {
    const at = `[${i}].`;
    if (!isObj(p)) return c.bad(`[${i}]`, "an object", p);
    const repo = c.str(p, "repo", at, REPO_RE);
    if (list.some((x) => x.repo.toLowerCase() === repo.toLowerCase())) c.bad(`${at}repo`, "listed once", repo);
    const paused = c.bool(p, "paused", at, false);
    const tm = p.ticketMaker ?? "suggestions";
    if (tm !== "full" && tm !== "suggestions" && tm !== "off") c.bad(`${at}ticketMaker`, '"full", "suggestions" or "off"', tm);
    const mm = p.mergeMethod ?? "merge";
    if (mm !== "merge" && mm !== "squash" && mm !== "rebase") c.bad(`${at}mergeMethod`, '"merge", "squash" or "rebase"', mm);
    const rules: Record<string, string> = {};
    if (p.rules !== undefined) {
      if (!isObj(p.rules)) c.bad(`${at}rules`, "an object of strings", p.rules);
      else
        for (const [k, v] of Object.entries(p.rules)) {
          if (typeof v !== "string") c.bad(`${at}rules.${k}`, "a string", v);
          else rules[k] = v;
        }
    }
    list.push({ repo, paused, ticketMaker: tm as ProjectEntry["ticketMaker"], mergeMethod: mm as ProjectEntry["mergeMethod"], rules });
  });
  return c.done(list);
}

export function parseAccount(login: string, raw: unknown): Parsed<AccountSettings> {
  const c = new Checker(`accounts/${login}.json`);
  if (!isObj(raw)) return err(`accounts/${login}.json: must be a JSON object`);
  const succession = c.numOrNull(raw, "succession", "");
  const paused = c.bool(raw, "paused", "", false);
  const maxWorkers = c.numOrNull(raw, "maxWorkers", "");
  const limits: Record<string, number> = {};
  if (raw.limits !== undefined) {
    if (!isObj(raw.limits)) c.bad("limits", "an object of numbers", raw.limits);
    else
      for (const [k, v] of Object.entries(raw.limits)) {
        if (typeof v !== "number" || !Number.isFinite(v)) c.bad(`limits.${k}`, "a number", v);
        else limits[k] = v;
      }
  }
  let plan: Plan = "pro";
  if (raw.plan !== undefined) {
    if (typeof raw.plan === "string" && (PLANS as readonly string[]).includes(raw.plan)) plan = raw.plan as Plan;
    else c.bad("plan", `one of ${PLANS.join(", ")}`, raw.plan);
  }
  return c.done({ succession, paused, maxWorkers, limits, plan });
}
