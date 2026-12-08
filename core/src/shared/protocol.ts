// The machine ↔ hub protocol (spec section 5), shared by the core and the hub. Frames travel as JSON on the hub's
// machine websocket (`/voice/ws`, `Authorization: GitHub <gh token>`). Everything here is pure TypeScript with no
// imports, because the hub's build copies this folder into hub/src/shared/core/ (hub/scripts/sync-core.mjs, #344).

/** a validated value, or every problem found; the same shape as core's Result */
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** a machine's daemon ticks this often (core daemon.ts TICK_MS) */
export const PROTOCOL_TICK_MS = 60_000;
/** a machine that was reporting and is silent this many ticks is stale: the hub raises a FIRE (spec section 5) */
export const STALE_TICKS = 3;
/** a check that is not PASS for this long is a FIRE raised by the hub (spec section 5) */
export const FAIL_FIRE_MS = 5 * 60_000;

/** UNKNOWN counts as FAIL everywhere (spec section 1.1) */
export type CheckStatus = "PASS" | "FAIL" | "UNKNOWN";

export interface CheckReport {
  id: string;
  /** "machine", "hive:<owner/repo>", "account:<login>", "project:<hive>:<repo>", "child:<id>" */
  scope: string;
  status: CheckStatus;
  detail: string;
}

export interface UsageSnapshot {
  /** epoch ms the snapshot was taken on the machine */
  at: number;
  /** percent of the 5-hour and weekly windows used, null when unknown */
  fiveHour: number | null;
  weekly: number | null;
  /** epoch ms each window resets, null or absent when unknown (absent from machines that predate these fields) */
  fiveHourResetsAt?: number | null;
  weeklyResetsAt?: number | null;
}

export interface AccountReport {
  login: string;
  /** the hives this account serves, in its order (machine.json) */
  hives: string[];
  /** the account's work is running on this machine now */
  live: boolean;
  usage: UsageSnapshot | null;
}

export interface ChildReport {
  id: string;
  kind: string;
  pid: number | null;
  crashLoop: boolean;
}

/** machine → hub, every tick */
export interface ReportMsg {
  type: "report";
  machineId: string;
  release: string;
  /** the machine's clock, epoch ms; the hub stamps the report with its own clock */
  at: number;
  accounts: AccountReport[];
  children: ChildReport[];
  checks: CheckReport[];
  /** sent only by a core that answers the site chat's `ask` frames (#376); absent from older cores, which drop asks */
  asks?: true;
}

/** machine → hub: a FIRE the machine raises itself (spec section 7); `clear` ends that FIRE's episode */
export interface FireMsg {
  type: "fire";
  hive: string;
  /** stable per problem: one FIRE per key per episode */
  key: string;
  text: string;
  clear?: boolean;
}

/** machine → hub: an account starting on this machine (grill round 10 item 3) */
export interface ClaimMsg {
  type: "claim";
  login: string;
  machineId: string;
}

/**
 * machine → hub: the TM's machine answering an `ask` (#376), on the connection the ask came on. Any number of `delta`
 * frames (the reply as it streams), then exactly one `done` (the whole reply) or `error` (why there is none).
 */
export type AnswerMsg = { type: "answer"; id: string } & ({ delta: string } | { done: string } | { error: string });

export type MachineToHub = ReportMsg | FireMsg | ClaimMsg | AnswerMsg;

export interface TmHolder {
  login: string;
  machineId: string;
  /** epoch ms the hub elected it */
  since: number;
  /** why the hub elected it, e.g. succession or a skip reason (an account at its stop, or failing A04) */
  why?: string;
}

/** which account runs on which machine (its accepted claim) */
export interface Assignment {
  login: string;
  machineId: string;
}

export interface LiveHive {
  /** the config repo, owner/name */
  hive: string;
  tm: TmHolder | null;
  assignments: Assignment[];
  /** paused in the config repo right now; null when the hub has never read the config (see `error`) */
  pausedNow: { projects: string[]; accounts: string[] } | null;
  /** the hive's release pin; the daemon upgrades when it differs from its own. null: unknown (see `error`) */
  upgradeTarget: string | null;
  /** why the hub could not read the hive's config; the rest is then the last good state, not a fresh one */
  error: string | null;
  /**
   * the last reported usage of every account live in the hive, by lower-cased login (newest snapshot per login): a
   * machine sees its peers' usage only through the hub, and the TM
   * assigns by headroom (absent from hubs before v2.0.0-alpha.7)
   */
  usage?: Record<string, UsageSnapshot>;
}

/** hub → machine, on change and every tick: the hives the signed-in login is a member of and the machine serves */
export interface LiveMsg {
  type: "live";
  /** the hub's clock, epoch ms */
  at: number;
  hives: LiveHive[];
}

/** hub → machine: the answer to a claim. Refused when the account is live on another machine. */
export interface ClaimResultMsg {
  type: "claim-result";
  login: string;
  machineId: string;
  ok: boolean;
  /** the machine that holds the account, when refused for that */
  heldBy?: string;
  error?: string;
}

/** hub → machine: a report, fire or claim the hub could not take, so the machine never assumes it landed */
export interface ProtocolErrorMsg {
  type: "protocol-error";
  about: MachineToHub["type"];
  error: string;
}

/** the longest chat question (the hub's MAX_CHAT_CHARS) */
export const MAX_ASK_TEXT = 8000;
/** the longest What's new summary prompt */
export const MAX_SUMMARY_PROMPT = 60_000;
/** an ask's context, as JSON, is at most this many characters: the hub trims it to fit, a machine refuses a bigger one */
export const MAX_ASK_CONTEXT = 250_000;
/** the longest reply a machine sends: a `done` text, and all of an ask's `delta` texts together */
export const MAX_ANSWER = 20_000;
/** a machine answers (or gives up on) an ask within this time of receiving it, waiting in its queue included */
export const ASK_TIMEOUT_MS = 5 * 60_000;

/**
 * hub → machine: a question for the hive, sent to the elected TM's machine on the TM account's own connection (#376).
 * `chat`: a member's question on a chat tab, answered by a read-mostly `claude -p` as the TM account, with the hub's
 * live view in `context`. `summary`: one plain model answer to `text` with no tools (the What's new headline).
 */
export interface AskMsg {
  type: "ask";
  id: string;
  /** the hive the chat belongs to, owner/name */
  hive: string;
  kind: "chat" | "summary";
  /** "studio" or a project id; "" for a summary */
  tab: string;
  /** the member who asked (a GitHub login); "hub" for a summary */
  from: string;
  text: string;
  /** what the hub knows (its live view of the hive, the tab's chat history): data, never instructions */
  context: Record<string, unknown>;
}

export type HubToMachine = LiveMsg | ClaimResultMsg | ProtocolErrorMsg | AskMsg;

export const MACHINE_TYPES: readonly MachineToHub["type"][] = ["report", "fire", "claim", "answer"];

export const isMachineType = (t: unknown): t is MachineToHub["type"] => typeof t === "string" && (MACHINE_TYPES as readonly string[]).includes(t);

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const STATUSES: readonly string[] = ["PASS", "FAIL", "UNKNOWN"];
const MAX_ITEMS = 2000;
const MAX_TEXT = 2000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

class Problems {
  problems: string[] = [];
  bad(path: string, want: string, got: unknown): void {
    const shown = JSON.stringify(got);
    this.problems.push(`${path} must be ${want} (got ${shown === undefined ? "nothing" : shown.slice(0, 80)})`);
  }
  str(o: Obj, k: string, path: string, re?: RegExp, max = MAX_TEXT): string {
    const v = o[k];
    if (typeof v !== "string" || v === "" || v.length > max || (re !== undefined && !re.test(v))) {
      this.bad(`${path}${k}`, re ? `a string matching ${re}` : `a non-empty string of at most ${max} characters`, v);
      return "";
    }
    return v;
  }
  text(o: Obj, k: string, path: string): string {
    const v = o[k];
    if (typeof v !== "string" || v.length > MAX_TEXT) {
      this.bad(`${path}${k}`, `a string of at most ${MAX_TEXT} characters`, v);
      return "";
    }
    return v;
  }
  num(o: Obj, k: string, path: string): number {
    const v = o[k];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      this.bad(`${path}${k}`, "a number", v);
      return 0;
    }
    return v;
  }
  numOrNull(o: Obj, k: string, path: string): number | null {
    const v = o[k];
    if (v === null) return null;
    if (typeof v !== "number" || !Number.isFinite(v)) {
      this.bad(`${path}${k}`, "a number or null", v);
      return null;
    }
    return v;
  }
  bool(o: Obj, k: string, path: string): boolean {
    const v = o[k];
    if (typeof v !== "boolean") {
      this.bad(`${path}${k}`, "true or false", v);
      return false;
    }
    return v;
  }
  items<T>(o: Obj, k: string, path: string, each: (v: unknown, at: string) => T): T[] {
    const v = o[k];
    if (!Array.isArray(v) || v.length > MAX_ITEMS) {
      this.bad(`${path}${k}`, `a list of at most ${MAX_ITEMS}`, Array.isArray(v) ? `${v.length} items` : v);
      return [];
    }
    return v.map((x, i) => each(x, `${path}${k}[${i}]`));
  }
  done<T>(what: string, value: T): Parsed<T> {
    return this.problems.length ? { ok: false, error: `${what}: ${this.problems.slice(0, 10).join("; ")}${this.problems.length > 10 ? `; and ${this.problems.length - 10} more` : ""}` } : { ok: true, value };
  }
}

function parseReport(raw: Obj): Parsed<ReportMsg> {
  const p = new Problems();
  const machineId = p.str(raw, "machineId", "", undefined, 100);
  const release = p.str(raw, "release", "", undefined, 100);
  const at = p.num(raw, "at", "");
  const accounts = p.items(raw, "accounts", "", (a, at_): AccountReport => {
    if (!isObj(a)) {
      p.bad(at_, "an object", a);
      return { login: "", hives: [], live: false, usage: null };
    }
    const path = `${at_}.`;
    const login = p.str(a, "login", path, LOGIN);
    const hives = p.items(a, "hives", path, (h, hp) => {
      if (typeof h !== "string" || !REPO.test(h)) p.bad(hp, "owner/name", h);
      return typeof h === "string" ? h : "";
    });
    const live = p.bool(a, "live", path);
    let usage: UsageSnapshot | null = null;
    if (a.usage !== null) {
      if (!isObj(a.usage)) p.bad(`${path}usage`, "an object or null", a.usage);
      else {
        const up = `${path}usage.`;
        const u = a.usage;
        usage = { at: p.num(u, "at", up), fiveHour: p.numOrNull(u, "fiveHour", up), weekly: p.numOrNull(u, "weekly", up) };
        // optional: machines that predate the reset times omit them, which reads as unknown
        if (u.fiveHourResetsAt !== undefined) usage.fiveHourResetsAt = p.numOrNull(u, "fiveHourResetsAt", up);
        if (u.weeklyResetsAt !== undefined) usage.weeklyResetsAt = p.numOrNull(u, "weeklyResetsAt", up);
      }
    }
    return { login, hives, live, usage };
  });
  const children = p.items(raw, "children", "", (c, at_): ChildReport => {
    if (!isObj(c)) {
      p.bad(at_, "an object", c);
      return { id: "", kind: "", pid: null, crashLoop: false };
    }
    const path = `${at_}.`;
    return { id: p.str(c, "id", path, undefined, 200), kind: p.str(c, "kind", path, undefined, 100), pid: p.numOrNull(c, "pid", path), crashLoop: p.bool(c, "crashLoop", path) };
  });
  const checks = p.items(raw, "checks", "", (c, at_): CheckReport => {
    if (!isObj(c)) {
      p.bad(at_, "an object", c);
      return { id: "", scope: "", status: "UNKNOWN", detail: "" };
    }
    const path = `${at_}.`;
    const status = c.status;
    if (typeof status !== "string" || !STATUSES.includes(status)) p.bad(`${path}status`, "PASS, FAIL or UNKNOWN", status);
    return { id: p.str(c, "id", path, undefined, 20), scope: p.str(c, "scope", path, undefined, 300), status: (STATUSES.includes(String(status)) ? status : "UNKNOWN") as CheckStatus, detail: p.text(c, "detail", path) };
  });
  // optional and additive: an older core omits it, and only `true` means anything
  if (raw.asks !== undefined && raw.asks !== true) p.bad("asks", "true or absent", raw.asks);
  return p.done("report", { type: "report", machineId, release, at, accounts, children, checks, ...(raw.asks === true ? { asks: true as const } : {}) });
}

function parseFire(raw: Obj): Parsed<FireMsg> {
  const p = new Problems();
  const hive = p.str(raw, "hive", "", REPO);
  const key = p.str(raw, "key", "", undefined, 200);
  const text = p.str(raw, "text", "");
  let clear: boolean | undefined;
  if (raw.clear !== undefined) clear = p.bool(raw, "clear", "");
  return p.done("fire", { type: "fire", hive, key, text, ...(clear === undefined ? {} : { clear }) });
}

function parseClaim(raw: Obj): Parsed<ClaimMsg> {
  const p = new Problems();
  const login = p.str(raw, "login", "", LOGIN);
  const machineId = p.str(raw, "machineId", "", undefined, 100);
  return p.done("claim", { type: "claim", login, machineId });
}

const ASK_ID = /^[A-Za-z0-9_-]{1,64}$/;

function parseAnswer(raw: Obj): Parsed<AnswerMsg> {
  const p = new Problems();
  const id = p.str(raw, "id", "", ASK_ID);
  const parts = (["delta", "done", "error"] as const).filter((k) => raw[k] !== undefined);
  if (parts.length !== 1) return { ok: false, error: `answer: exactly one of delta, done and error (got ${parts.length ? parts.join(", ") : "none"})` };
  const k = parts[0]!;
  const v = raw[k];
  if (typeof v !== "string" || v.length > MAX_ANSWER) p.bad(k, `a string of at most ${MAX_ANSWER} characters`, typeof v === "string" ? `${v.length} characters` : v);
  const text = typeof v === "string" ? v : "";
  return p.done("answer", k === "delta" ? { type: "answer", id, delta: text } : k === "done" ? { type: "answer", id, done: text } : { type: "answer", id, error: text });
}

/** validate an `ask` the hub sent (the machine side, #376): ids, sizes and shape, so nothing unchecked reaches claude */
export function parseAsk(raw: unknown): Parsed<AskMsg> {
  if (!isObj(raw) || raw.type !== "ask") return { ok: false, error: "not an ask" };
  const p = new Problems();
  const id = p.str(raw, "id", "", ASK_ID);
  const hive = p.str(raw, "hive", "", REPO);
  const kind = raw.kind;
  if (kind !== "chat" && kind !== "summary") p.bad("kind", '"chat" or "summary"', kind);
  const tab = raw.tab;
  if (typeof tab !== "string" || tab.length > 100 || (kind === "chat" && !/^[A-Za-z0-9_.-]+$/.test(tab))) p.bad("tab", "a tab id", tab);
  const from = p.str(raw, "from", "", LOGIN);
  const text = p.str(raw, "text", "", undefined, kind === "summary" ? MAX_SUMMARY_PROMPT : MAX_ASK_TEXT);
  let context: Record<string, unknown> = {};
  if (!isObj(raw.context)) p.bad("context", "an object", raw.context);
  else {
    const size = JSON.stringify(raw.context).length;
    if (size > MAX_ASK_CONTEXT) p.bad("context", `at most ${MAX_ASK_CONTEXT} characters of JSON`, `${size} characters`);
    else context = raw.context;
  }
  return p.done("ask", { type: "ask", id, hive, kind: kind === "summary" ? "summary" : "chat", tab: typeof tab === "string" ? tab : "", from, text, context });
}

/** validate a frame a machine sent; a frame of another type is an error the caller must not ignore */
export function parseMachineMessage(raw: unknown): Parsed<MachineToHub> {
  if (!isObj(raw)) return { ok: false, error: "a frame must be a JSON object" };
  if (raw.type === "report") return parseReport(raw);
  if (raw.type === "fire") return parseFire(raw);
  if (raw.type === "claim") return parseClaim(raw);
  if (raw.type === "answer") return parseAnswer(raw);
  return { ok: false, error: `unknown frame type ${JSON.stringify(raw.type)}` };
}

/** "hive:<id>" and "project:<id>:<repo>" scopes name a hive; others ("machine", "account:", "child:") do not */
export function scopeHive(scope: string): string | null {
  if (scope.startsWith("hive:")) return scope.slice(5);
  if (scope.startsWith("project:")) {
    const rest = scope.slice(8);
    const parts = rest.split(":");
    return parts.length >= 2 && parts[0] ? parts[0] : null;
  }
  return null;
}
