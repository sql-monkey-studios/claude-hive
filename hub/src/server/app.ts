// HTTP routes: GitHub login, the JSON API with a live event stream per project, and the built web app.
import type { Health } from "../shared/health.js";
import { createReadStream, existsSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { bodyLimit } from "hono/body-limit";
import { ATTACHMENT_ID, MAX_ATTACHMENT_BYTES, readAttachment, saveAttachment } from "./attachments.js";
import type { Attachment, ChatMessage, DecisionItem, LimitsUpdate, ChatState, EpicDetail, Me, ProjectState, ProjectSummary, StudioState, VoiceStatus } from "../shared/types.js";
import {
  SESSION_COOKIE,
  SESSION_DAYS,
  STATE_COOKIE,
  authorizeUrl,
  loginForCode,
  newState,
  signSession,
  verifySession,
} from "./auth.js";
import { Followups } from "./followups.js";
import { MAX_BODY_BYTES, type Feedback } from "./feedback.js";
import { CALL_ID, MAX_CALL_BODY_BYTES, MAX_OPTOUT_BODY_BYTES, etDate, type CallNotes } from "./calls.js";
import { MAX_GAME_BODY_BYTES, MAX_LIVE_BODY_BYTES, type CallGame } from "./call-game.js";
import { SEGMENT_ID, parseRange, parseTime, renderDeleted, renderManage, type CallScreen } from "./call-screen.js";
import { isLimitPct } from "./parse.js";
import { scrub } from "./scrub.js";
import { DECISION_TEXT_MAX, isMaxWorkers } from "../shared/types.js";
import type { HubConfig, HubEnv } from "./config.js";
import type { HubDb } from "./db.js";
import type { WhatsNew } from "./whatsnew.js";
import { DEFAULT_RANGE, isRange } from "../shared/whatsnew.js";
import { DECISION_NOT_WAITING } from "../shared/core/decisions.js";
import type { Parsed } from "../shared/core/protocol.js";
import type { CallerAuth } from "./hives/caller.js";
import type { AvailableEntry, BoardEntry } from "./work.js";
import type { Recorder } from "./settled.js";
import type { SettledSite } from "./settled-site.js";
import type { TeamMemory } from "./memory.js";
import type { FireEntry } from "./sitehive.js";

const statusOf = (e: unknown): 400 | 403 | 404 | 409 | 502 => {
  const st = (e as { status?: unknown })?.status;
  return st === 400 || st === 403 || st === 404 || st === 409 ? st : 502;
};

export interface StoreView {
  projects(): ProjectSummary[];
  state(id: string): ProjectState | null;
  onChange(id: string, fn: () => void): () => void;
  allowedHandles(): Set<string>;
  studioState(): StudioState;
  /** the health light for a project id or "studio"; null for an unknown tab */
  healthFor(scope: string): Health | null;
  setActive(login: string, handle: string, on: boolean): Promise<void>;
  setStack(login: string, repos: string[]): Promise<void>;
  setHiveSettings(login: string, update: { release?: unknown; autoUpgrade?: unknown; atlas?: unknown; models?: unknown; absentHours?: unknown; overloadHours?: unknown; rollout?: unknown; costTrackerUrl?: unknown }): Promise<void>;
  changeProject(login: string, action: "add" | "remove" | "pause", repo: unknown, paused?: unknown): Promise<void>;
  /** an account's ticket limits; 403 unless the login is a studio member */
  setLimits(login: string, handle: string, update: LimitsUpdate): Promise<void>;
  setPlan(login: string, handle: string, plan: unknown): Promise<void>;
  /** studio-wide settings; 403 unless a studio member, 400 for an unknown key or out-of-range value */
  setTicketMaker(login: string, repo: string, mode: unknown): Promise<void>;
  setOrder(login: string, handles: string[]): Promise<void>;
  epicDetail(id: string, n: number): Promise<EpicDetail | null>;
  /** a member answers something waiting on a human: comments as the member (named in the body) and relabels */
  decide(login: string, id: string, n: number, verdict: "approve" | "deny", text: string | null, option: number | null, expect?: string | null, unprompted?: boolean): Promise<void>;
  /** re-read GitHub for every project and the studio now */
  refreshAll(): Promise<void>;
  /** the hive's board and available tickets (#493); null when the site shows no hive */
  work(project?: string): { hive: string; board: BoardEntry[]; available: AvailableEntry[]; unread: string[] } | null;
  /** the hive's open FIREs and the ones cleared in the last 24 hours (#599); null when the site shows no hive */
  fires(): { hive: string; fires: FireEntry[] } | null;
  /** a project's Decisions panel items for the terminal (#564); null when the site shows no hive or `project` (owner/name) is not one of its projects */
  decisions(project: string): { hive: string; id: string; repo: string; decisions: DecisionItem[]; unread: boolean } | null;
  /** one item read fresh from GitHub (#564); null when it is no longer waiting for a decision */
  decisionNow(project: string, n: number): Promise<DecisionItem | null>;
}

/** what the chat routes need from the voice (voice.ts's VoiceHub) */
export interface VoiceView {
  chatState(n?: number): ChatState;
  submit(author: string, text: string, tab: string, attachment?: Attachment): { message: ChatMessage; reply: ChatMessage };
  /** add a chat message outside an ask (a hive reply, or a member's command line) and tell the browsers */
  post(fields: Omit<ChatMessage, "id" | "time">): ChatMessage;
  on(event: "message", fn: (m: ChatMessage) => void): unknown;
  on(event: "delta", fn: (d: { id: string; text: string }) => void): unknown;
  on(event: "voice", fn: (v: VoiceStatus) => void): unknown;
  off(event: "message" | "delta" | "voice", fn: (...args: never[]) => void): unknown;
  /** replies waiting for a host (the ask queue's length) */
  queuedCount?(): number;
}

/** a request body's bytes, or null when it is longer than `max` (the rest is not read) */
async function readUpTo(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  return Buffer.concat(parts, size);
}

export const MAX_CHAT_CHARS = 8000;
/**
 * every chat question runs a `claude -p` on the TM's machine (#376), so a member may ask at most ASKS_PER_WINDOW in
 * ASK_WINDOW_MS, and nobody may ask while MAX_QUEUED replies already wait: a runaway script or a stuck queue costs nothing more
 */
export const ASKS_PER_WINDOW = 20;
export const ASK_WINDOW_MS = 10 * 60_000;
export const MAX_QUEUED = 30;
/** the terminal's fresh single-item read (#564) costs two GitHub calls on the hub's token: at most this many per login per minute */
export const DECISION_FRESH_PER_WINDOW = 30;
export const DECISION_FRESH_WINDOW_MS = 60_000;
/** a decision answer is at most DECISION_TEXT_MAX characters of text, so a few KB; the token route's body limit */
export const MAX_DECIDE_BODY_BYTES = 16 * 1024;
export const MAX_MEMORY_BODY_BYTES = 16 * 1024;
/** the settled-log import's body limit (TD5): 200 entries of a few KB each */
export const MAX_SETTLED_BODY_BYTES = 256 * 1024;

/**
 * the body of a member's answer, {verdict, text?, option?, expect?}: one check for the tab's route and the terminal's, so
 * the two cannot drift. A refusal carries the status and message both routes answer with.
 */
function parseDecideBody(body: unknown):
  | { ok: true; verdict: "approve" | "deny"; text: string | null; option: number | null; expect: string | null; unprompted: boolean }
  | { ok: false; status: 400 | 413; error: string } {
  const b = (body && typeof body === "object" ? body : null) as { verdict?: unknown; text?: unknown; option?: unknown; expect?: unknown; unprompted?: unknown } | null;
  const verdict = b?.verdict;
  if (verdict !== "approve" && verdict !== "deny") return { ok: false, status: 400, error: "verdict must be approve or deny" };
  if (b?.text !== undefined && b.text !== null && typeof b.text !== "string") return { ok: false, status: 400, error: "text must be a string" };
  const text = typeof b?.text === "string" ? b.text : null;
  if (text && text.trim().length > DECISION_TEXT_MAX) return { ok: false, status: 413, error: `text is limited to ${DECISION_TEXT_MAX} characters` };
  const option = typeof b?.option === "number" ? b.option : null;
  if (b?.option !== undefined && b.option !== null && (option === null || !Number.isInteger(option) || option < 0 || option > 99)) return { ok: false, status: 400, error: "option must be the index of an option" };
  if (b?.expect !== undefined && b.expect !== null && typeof b.expect !== "string") return { ok: false, status: 400, error: "expect must be a string" };
  // the terminal's mark that no prompt was shown (#642); the tab's route does not read it
  return { ok: true, verdict, text, option, expect: typeof b?.expect === "string" ? b.expect : null, unprompted: b?.unprompted === true };
}

/** change-event id for studio state (same as store.STUDIO) */
const STUDIO = "_studio";

export interface AppDeps {
  config: HubConfig;
  env: HubEnv;
  store: StoreView;
  voice: VoiceView;
  /** the `/follow`, `/followups` and `/unfollow` chat commands (followups.ts) */
  followups?: { command(login: string, msg: ChatMessage): Promise<string> };
  loginForCode?: typeof loginForCode;
  /** the chat transcript file (chat.ts), served to members at /api/chat/transcript; null or missing: 404 */
  transcript?: string | null;
  /** the What's new panel's data (whatsnew.ts); missing: its routes answer 404 */
  whatsnew?: WhatsNew;
  /** where chat attachments live and how a stored message's attachment is found by id (chat.ts); missing: uploads answer 404 */
  attachments?: { dir: string; find(id: string): Attachment | null };
  /** a member's own settings (db.ts, #642): `/api/me/decide-bypass` and `GET /hives/:o/:r/decide-bypass`; missing: they answer 404 */
  memberSettings?: Pick<HubDb, "decideBypass" | "setDecideBypass">;
  /** the site's hive's config-repo membership (hives/github.ts, cached there); missing: the site shows no hive */
  hives?: { membership: { isMember(hive: string, login: string): Promise<Parsed<boolean>> }; log?: (line: string) => void };
  /**
   * the hive the site at / shows (config.ts siteHive): a collaborator on its config repo may use / and /api/*, checked
   * through `hives.membership` (cached there). The old roster still lets its handles in during the move.
   */
  siteHive?: string | null;
  /** who is calling /hives/:owner/:repo/*: a member's own GitHub token, the same caller check as every hive route (hives/caller.ts); missing: those routes answer 404 */
  hiveCaller?: Pick<CallerAuth, "authenticate">;
  /** the settled decisions log (#565): `POST /hives/:o/:r/settled` and `GET .../settled/info`; missing: those routes answer 404 */
  settled?: Pick<Recorder, "importEntries" | "hubLogin">;
  /** team memory (#596): `POST /hives/:o/:r/memory`; missing: it answers 404 */
  memory?: Pick<TeamMemory, "write">;
  /** the Settled view (#565 TD10): `GET /api/settled` and `POST /api/settled/{change,retract,confirm}`, site cookie, members only; missing: those routes answer 404 */
  settledSite?: Pick<SettledSite, "query" | "change" | "retract" | "confirm">;
  /** tester feedback (feedback.ts): POST /feedback/:project; missing: the route answers 404 */
  feedback?: Pick<Feedback, "submit">;
  /** recorded Discord calls (calls.ts): POST /calls and /calls/optouts, signed in with a member's GitHub token; missing or not enabled: 404 */
  calls?: Pick<CallNotes, "enabled" | "authenticate" | "submit" | "optouts" | "setOptout" | "botFor">;
  /** game state beside a call (call-game.ts, #536): POST /calls/live, /calls/live/:id/close (the recorder) and the public POST /calls/game/:code; needs `calls` enabled */
  callGame?: Pick<CallGame, "open" | "close" | "ingest">;
  /** the tester's recorded game screen beside a call (call-screen.ts, #536 part II): the public POST /calls/screen/:code; needs `calls` enabled */
  callScreen?: Pick<CallScreen, "begin" | "finish" | "abort" | "find" | "file" | "manage" | "remove">;
}

type Vars = { Variables: { login: string; hive: string } };

export function createApp(deps: AppDeps): Hono<Vars> {
  const { config, env, store, voice } = deps;
  const exchange = deps.loginForCode ?? loginForCode;
  const redirectUri = `${env.baseUrl}/auth/callback`;
  const secure = env.baseUrl.startsWith("https://");
  const app = new Hono<Vars>();
  /** lowercased login -> the epoch ms of its asks in the current window */
  const asked = new Map<string, number[]>();
  /** why this login may not ask now, or null (and the ask is counted) */
  const askRefused = (login: string): string | null => {
    const now = Date.now();
    const key = login.toLowerCase();
    const recent = (asked.get(key) ?? []).filter((t) => now - t < ASK_WINDOW_MS);
    if (recent.length >= ASKS_PER_WINDOW) {
      asked.set(key, recent);
      return `you asked ${recent.length} questions in the last ${ASK_WINDOW_MS / 60_000} minutes; wait a few minutes before the next`;
    }
    if ((voice.queuedCount?.() ?? 0) >= MAX_QUEUED) return `${MAX_QUEUED} questions are already waiting for the hive; try again when it has answered some`;
    recent.push(now);
    asked.set(key, recent);
    return null;
  };

  const site = deps.hives && deps.siteHive ? { hive: deps.siteHive, membership: deps.hives.membership } : null;
  /** a member of the site's hive: true, false, or the check failed (never a yes) */
  const siteMember = async (login: string): Promise<boolean | "error"> => {
    if (!site) return false;
    const m = await site.membership.isMember(site.hive, login);
    if (!m.ok) {
      deps.hives?.log?.(`site: membership check for ${login} on ${site.hive} failed: ${m.error}`);
      return "error";
    }
    return m.value;
  };

  /**
   * the signed-in login when it may use the site: a collaborator on the site's hive config repo (cached 5 minutes by
   * the membership check), else a handle on the old roster. Access is re-checked on every request, so someone removed
   * loses it within the cache time.
   */
  const sessionLogin = async (c: Context): Promise<string | null | "error"> => {
    if (env.devUser) return env.devUser;
    const login = verifySession(getCookie(c, SESSION_COOKIE), env.sessionSecret);
    if (!login) return null;
    if (store.allowedHandles().has(login.toLowerCase())) return login;
    const m = await siteMember(login);
    return m === true ? login : m === "error" ? "error" : null;
  };

  app.get("/healthz", (c) => c.text("ok"));

  // tester feedback (match3#204): public, so no login; a web build's fetch is cross-origin, hence CORS on the preflight and
  // the POST (nothing here is cookie-authenticated, so "*" lets no one act as a member)
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400" };
  app.options("/feedback/:project", (c) => c.body(null, 204, cors));
  app.post(
    "/feedback/:project",
    bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "the report is too large" }, 413, cors) }),
    async (c) => {
      if (!deps.feedback) return c.json({ error: "not found" }, 404, cors);
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "the body must be JSON" }, 400, cors);
      }
      // Fly sets fly-client-ip itself; without it (not behind Fly) every sender shares one bucket
      const client = c.req.header("fly-client-ip") ?? "unknown";
      const r = await deps.feedback.submit(c.req.param("project"), body, client);
      return c.json(r.body, r.status as 200, { ...cors, ...("retryAfter" in r && r.retryAfter ? { "Retry-After": String(r.retryAfter) } : {}) });
    },
  );

  // recorded Discord calls (#483, calls.ts): a member's recorder signs in with their own GitHub token (no session cookie),
  // checked before any body is read
  const recorder = async (c: Context<Vars>, next: () => Promise<void>) => {
    if (!deps.calls?.enabled) return c.json({ error: "not found" }, 404);
    const a = await deps.calls.authenticate(c.req.header("authorization"));
    if (!a.ok) return c.json({ error: a.error }, a.status);
    c.set("login", a.login);
    await next();
  };
  /** the JSON body, or a 400; a body cut off by bodyLimit (sent without Content-Length) rethrows, so it answers its 413 */
  const jsonBody = async (c: Context<Vars>): Promise<{ ok: true; body: unknown } | { ok: false }> => {
    try {
      return { ok: true, body: await c.req.json() };
    } catch (e) {
      if (e instanceof Error && e.name === "BodyLimitError") throw e;
      return { ok: false };
    }
  };
  app.post("/calls", recorder, bodyLimit({ maxSize: MAX_CALL_BODY_BYTES, onError: (c) => c.json({ error: "the call is too large" }, 413) }), async (c) => {
    const b = await jsonBody(c);
    if (!b.ok) return c.json({ error: "the body must be JSON" }, 400);
    const r = await deps.calls!.submit(b.body, c.get("login"));
    return c.json(r.body, r.status as 200);
  });
  // game state beside the call (#536): the recorder registers the call it is recording and gets a code to show testers...
  app.post("/calls/live", recorder, bodyLimit({ maxSize: MAX_LIVE_BODY_BYTES, onError: (c) => c.json({ error: "too large" }, 413) }), async (c) => {
    if (!deps.callGame) return c.json({ error: "not found" }, 404);
    const b = await jsonBody(c);
    if (!b.ok) return c.json({ error: "the body must be JSON" }, 400);
    const r = deps.callGame.open(b.body, c.get("login"));
    return c.json(r.body, r.status as 200);
  });
  app.post("/calls/live/:id/close", recorder, (c) => {
    if (!deps.callGame) return c.json({ error: "not found" }, 404);
    const r = deps.callGame.close(c.req.param("id"), c.get("login"));
    return c.json(r.body, r.status as 200);
  });
  // ...and a tester's game posts its state to that code: public like /feedback (the code is the only gate), so CORS, and
  // Retry-After exposed so a web build's fetch can read it on a 429
  const gameCors = { ...cors, "Access-Control-Expose-Headers": "Retry-After" };
  app.options("/calls/game/:code", (c) => c.body(null, 204, gameCors));
  app.post(
    "/calls/game/:code",
    bodyLimit({ maxSize: MAX_GAME_BODY_BYTES, onError: (c) => c.json({ error: "the batch is too large" }, 413, gameCors) }),
    async (c) => {
      if (!deps.callGame || !deps.calls?.enabled) return c.json({ error: "not found" }, 404, gameCors);
      // a body that is not JSON reaches ingest() as undefined; ingest() checks the code before it looks at the body
      const b = await jsonBody(c);
      // Fly sets fly-client-ip itself; without it (not behind Fly) every sender shares one bucket
      const r = deps.callGame.ingest(c.req.param("code"), b.ok ? b.body : undefined, c.req.header("fly-client-ip") ?? "unknown");
      return c.json(r.body, r.status as 200, { ...gameCors, ...(r.retryAfter ? { "Retry-After": String(r.retryAfter) } : {}) });
    },
  );
  // ...and so does its recorded screen, a minute of video at a time. Everything that can be refused is refused before the body
  // is read (CallScreen.begin), and the body is then read only up to the Content-Length it declared, so an upload costs at most
  // 6 MB of memory and a made-up code or a full store costs none
  app.options("/calls/screen/:code", (c) => c.body(null, 204, gameCors));
  app.post("/calls/screen/:code", async (c) => {
    if (!deps.callScreen || !deps.calls?.enabled) return c.json({ error: "not found" }, 404, gameCors);
    const screen = deps.callScreen;
    const answer = (r: { status: number; body: Record<string, unknown>; retryAfter?: number }) =>
      c.json(r.body, r.status as 200, { ...gameCors, ...(r.retryAfter ? { "Retry-After": String(r.retryAfter) } : {}) });
    const begun = screen.begin({ code: c.req.param("code"), query: c.req.query(), contentLength: c.req.header("content-length"), client: c.req.header("fly-client-ip") ?? "unknown" });
    if (!begun.ok) return answer(begun.result);
    const { ticket } = begun;
    let bytes: Uint8Array | null = null;
    try {
      bytes = await readUpTo(c.req.raw.body, ticket.declared);
    } catch {
      screen.abort(ticket);
      return answer({ status: 400, body: { error: "the upload was cut off" } });
    }
    if (!bytes) {
      screen.abort(ticket);
      return answer({ status: 413, body: { error: "the body is longer than its Content-Length" } });
    }
    return answer(screen.finish(ticket, bytes));
  });
  app.get("/calls/optouts", recorder, (c) => c.json({ users: deps.calls!.optouts() }));
  // the bot's token for a member's recorder (it logs the bot in for the call); kept in memory there, never cached here
  app.get("/calls/bot", recorder, (c) => {
    const b = deps.calls!.botFor(c.get("login"));
    if (!b) return c.json({ error: "the hub has no Discord bot token" }, 503, { "Cache-Control": "no-store" });
    return c.json(b, 200, { "Cache-Control": "no-store" });
  });
  app.post("/calls/optouts", recorder, bodyLimit({ maxSize: MAX_OPTOUT_BODY_BYTES, onError: (c) => c.json({ error: "too large" }, 413) }), async (c) => {
    const b = await jsonBody(c);
    if (!b.ok) return c.json({ error: "the body must be JSON" }, 400);
    const r = deps.calls!.setOptout(b.body, c.get("login"));
    return c.json(r.body, r.status);
  });

  // the board and the available tickets of a hive (#493), read by the `hive` CLI with the member's own GitHub token (no
  // session cookie). :owner/:repo is the hive's config repo; only the hive the site shows is served.
  const hiveRoute = async (c: Context<Vars>, next: () => Promise<void>) => {
    if (!deps.hiveCaller) return c.json({ error: "not found" }, 404);
    const a = await deps.hiveCaller.authenticate(c.req.header("authorization"));
    if (!a.ok) return c.json({ error: a.error }, a.status);
    c.set("login", a.login);
    const hive = `${c.req.param("owner")}/${c.req.param("repo")}`;
    if (!deps.siteHive || hive.toLowerCase() !== deps.siteHive.toLowerCase()) return c.json({ error: "not found" }, 404);
    await next();
  };
  app.get("/hives/:owner/:repo/board", hiveRoute, (c) => {
    const w = store.work();
    return w ? c.json({ hive: w.hive, board: w.board, unread: w.unread }) : c.json({ error: "not found" }, 404);
  });
  app.get("/hives/:owner/:repo/available", hiveRoute, (c) => {
    const project = c.req.query("project");
    const w = store.work(project || undefined);
    return w ? c.json({ hive: w.hive, available: w.available, unread: w.unread }) : c.json({ error: "not found" }, 404);
  });

  // the FIREs the site shows (#599), so a member's session can say what is burning
  app.get("/hives/:owner/:repo/fires", hiveRoute, (c) => {
    const f = store.fires();
    return f ? c.json(f) : c.json({ error: "not found" }, 404);
  });

  // the Decisions panel for the terminal (#564): the same items, and the same store.decide, as the tab, signed in like
  // board/available. ?project=<owner/name> is the repo as the hive lists it (any case).
  /** the project named in ?project= with its panel, or the response to send */
  const decisionProject = (c: Context<Vars>): { ok: true; found: NonNullable<ReturnType<StoreView["decisions"]>>; repo: string; id: string } | { ok: false; res: Response } => {
    const project = c.req.query("project");
    if (!project) return { ok: false, res: c.json({ error: "project is required: ?project=<owner/name>" }, 400) };
    const found = store.decisions(project);
    return found ? { ok: true, found, repo: found.repo, id: found.id } : { ok: false, res: c.json({ error: `no project ${project} in this hive` }, 404) };
  };
  const decisionNumber = (c: Context<Vars>): number | null => (/^\d{1,9}$/.test(c.req.param("n") ?? "") && Number(c.req.param("n")) > 0 ? Number(c.req.param("n")) : null);
  /** lowercased login -> the epoch ms of its fresh single-item reads in the current window */
  const freshReads = new Map<string, number[]>();
  const freshRefused = (login: string): boolean => {
    const now = Date.now();
    const key = login.toLowerCase();
    const recent = (freshReads.get(key) ?? []).filter((t) => now - t < DECISION_FRESH_WINDOW_MS);
    const refused = recent.length >= DECISION_FRESH_PER_WINDOW;
    if (!refused) recent.push(now);
    freshReads.set(key, recent);
    return refused;
  };
  app.get("/hives/:owner/:repo/decisions", hiveRoute, (c) => {
    const p = decisionProject(c);
    if (!p.ok) return p.res;
    return c.json({ hive: p.found.hive, project: p.found.repo, decisions: p.found.decisions, unread: p.found.unread });
  });
  app.get("/hives/:owner/:repo/decisions/:n", hiveRoute, async (c) => {
    const n = decisionNumber(c);
    if (n === null) return c.json({ error: "not found" }, 404);
    const p = decisionProject(c);
    if (!p.ok) return p.res;
    if (freshRefused(c.get("login"))) return c.json({ error: `at most ${DECISION_FRESH_PER_WINDOW} fresh reads a minute; wait a moment` }, 429);
    try {
      const item = await store.decisionNow(p.repo, n);
      return item ? c.json({ item }) : c.json({ error: `#${n} ${DECISION_NOT_WAITING}` }, 404);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, statusOf(e));
    }
  });
  app.post("/hives/:owner/:repo/decisions/:n", hiveRoute, bodyLimit({ maxSize: MAX_DECIDE_BODY_BYTES, onError: (c) => c.json({ error: "the answer is too large" }, 413) }), async (c) => {
    const n = decisionNumber(c);
    if (n === null) return c.json({ error: "not found" }, 404);
    const p = decisionProject(c);
    if (!p.ok) return p.res;
    const b = await jsonBody(c);
    const parsed = parseDecideBody(b.ok ? b.body : null);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    // the mark is taken only from a member whose own setting is on now (#642); unreadable counts as off
    if (parsed.unprompted && !deps.memberSettings?.decideBypass(c.get("login")))
      return c.json({ error: "this answer says it was given without a prompt, and answering that way is not turned on for you on this site" }, 403);
    try {
      await store.decide(c.get("login"), p.id, n, parsed.verdict, parsed.text, parsed.option, parsed.expect, ...((parsed.unprompted ? [true] : []) as [unprompted?: boolean]));
      return c.body(null, 204);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, statusOf(e));
    }
  });

  // the member's own setting as their `hive decide` hook reads it (#642): read only, and only their own (the token's login).
  // There is deliberately no write here: a terminal holds this token, and a session must not be able to turn the setting on.
  app.get("/hives/:owner/:repo/decide-bypass", hiveRoute, (c) => (deps.memberSettings ? c.json({ on: deps.memberSettings.decideBypass(c.get("login")) }) : c.json({ error: "not found" }, 404)));

  // the settled decisions log (#565, TD5): entries that did not come through an answer in the hub, always unconfirmed
  app.post("/hives/:owner/:repo/settled", hiveRoute, bodyLimit({ maxSize: MAX_SETTLED_BODY_BYTES, onError: (c) => c.json({ error: "the import is too large (256 KB at most)" }, 413) }), async (c) => {
    if (!deps.settled) return c.json({ error: "not found" }, 404);
    const b = await jsonBody(c);
    if (!b.ok) return c.json({ error: "the body must be JSON: {entries: [...]}" }, 400);
    const r = await deps.settled.importEntries(c.get("login"), b.body, store.projects().map((p) => p.repo));
    return c.json(r.body, r.status);
  });
  app.get("/hives/:owner/:repo/settled/info", hiveRoute, async (c) => {
    if (!deps.settled) return c.json({ error: "not found" }, 404);
    const r = await deps.settled.hubLogin();
    return r.ok ? c.json({ hubLogin: r.value }) : c.json({ error: r.error }, 502);
  });

  // team memory (#596, ADR 0007): one change to the config repo's memory.md, committed as the caller
  app.post("/hives/:owner/:repo/memory", hiveRoute, bodyLimit({ maxSize: MAX_MEMORY_BODY_BYTES, onError: (c) => c.json({ error: "the request is too large (16 KB at most)" }, 413) }), async (c) => {
    if (!deps.memory) return c.json({ error: "not found" }, 404);
    const b = await jsonBody(c);
    if (!b.ok) return c.json({ error: "the body must be JSON: {add?: {text, by, source}, remove?}" }, 400);
    const r = await deps.memory.write(c.get("login"), b.body);
    return c.json(r.body, r.status);
  });

  app.get("/auth/login", (c) => {
    const state = newState();
    setCookie(c, STATE_COOKIE, state, { httpOnly: true, secure, sameSite: "Lax", path: "/auth", maxAge: 600 });
    return c.redirect(authorizeUrl(env.githubClientId, redirectUri, state));
  });

  app.get("/auth/callback", async (c) => {
    const state = getCookie(c, STATE_COOKIE);
    deleteCookie(c, STATE_COOKIE, { path: "/auth" });
    const code = c.req.query("code");
    if (!code || !state || c.req.query("state") !== state) return c.text("Login expired. Go back and try again.", 400);
    let login: string;
    try {
      login = await exchange(code, env.githubClientId, env.githubClientSecret, redirectUri);
    } catch {
      return c.text("GitHub login failed. Go back and try again.", 502);
    }
    // a handle on the old roster, or a member of the site's hive, signs in and lands on the site
    if (!store.allowedHandles().has(login.toLowerCase())) {
      const m = await siteMember(login);
      if (m === "error") return c.text("Could not check your hive membership with GitHub. Go back and try again.", 503);
      if (m !== true) return c.text(`${login} is not a member of this hive (no collaborator access to its config repo).`, 403);
    }
    setCookie(c, SESSION_COOKIE, signSession(login, env.sessionSecret), {
      httpOnly: true,
      secure,
      sameSite: "Lax",
      path: "/",
      maxAge: SESSION_DAYS * 86400,
    });
    return c.redirect("/");
  });

  app.post("/auth/logout", (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.body(null, 204);
  });

  app.use("/api/*", async (c, next) => {
    const login = await sessionLogin(c);
    if (login === "error") return c.json({ error: "cannot check membership right now; try again" }, 503);
    if (!login) return c.json({ error: "login required" }, 401);
    c.set("login", login);
    await next();
  });

  app.get("/api/me", (c) => c.json<Me>({ login: c.get("login"), hiveName: config.hiveName, studioName: config.studioName }));

  // a member's own setting (#642). Only here can it be written: the session cookie of a signed-in browser (the /api/* check
  // above; no GitHub or machine token is read), for that cookie's login. The body names nothing but the value.
  const MINE = "/api/me/decide-bypass";
  app.get(MINE, (c) => (deps.memberSettings ? c.json({ on: deps.memberSettings.decideBypass(c.get("login")) }) : c.json({ error: "not found" }, 404)));
  app.put(MINE, bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: "the request is too large" }, 413) }), async (c) => {
    if (!deps.memberSettings) return c.json({ error: "not found" }, 404);
    const body = (await c.req.json().catch(() => null)) as { on?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).join() !== "on" || typeof body.on !== "boolean")
      return c.json({ error: "body must be {on: boolean}: the setting is always your own" }, 400);
    deps.memberSettings.setDecideBypass(c.get("login"), body.on);
    return c.json({ on: deps.memberSettings.decideBypass(c.get("login")) });
  });

  app.get("/api/projects", (c) => c.json(store.projects()));

  app.get("/api/projects/:id/state", (c) => {
    const s = store.state(c.req.param("id"));
    return s ? c.json(s) : c.json({ error: "no such project" }, 404);
  });

  /** live state over server-sent events: one "state" event now and after every change (bursts coalesced) */
  const live = (c: Context, id: string, read: () => unknown) =>
    streamSSE(c, async (stream) => {
      let pending = false;
      const send = async () => {
        pending = false;
        const s = read();
        if (s) await stream.writeSSE({ event: "state", data: JSON.stringify(s) });
      };
      // coalesce bursts (a backfill can add hundreds of messages) into one push
      const off = store.onChange(id, () => {
        if (!pending) {
          pending = true;
          setTimeout(() => void send(), 250);
        }
      });
      stream.onAbort(off);
      await send();
      while (!stream.aborted) {
        await stream.sleep(25_000);
        if (!stream.aborted) await stream.writeSSE({ event: "ping", data: "" });
      }
      off();
    });

  app.get("/api/projects/:id/events", (c) => {
    const id = c.req.param("id");
    if (!store.state(id)) return c.json({ error: "no such project" }, 404);
    return live(c, id, () => store.state(id));
  });

  /** What's new (#178): a project's merges for ?range= (day, 3days, week, 2weeks, month, quarter, year) with a headline summary */
  app.get("/api/projects/:id/whatsnew", async (c) => {
    if (!deps.whatsnew) return c.json({ error: "not found" }, 404);
    const range = c.req.query("range") ?? DEFAULT_RANGE;
    if (!isRange(range)) return c.json({ error: "unknown range" }, 400);
    try {
      const r = await deps.whatsnew.project(c.req.param("id"), range);
      return r ? c.json(r) : c.json({ error: "no such project" }, 404);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
    }
  });
  app.get("/api/studio/whatsnew", async (c) => {
    if (!deps.whatsnew) return c.json({ error: "not found" }, 404);
    const range = c.req.query("range") ?? DEFAULT_RANGE;
    if (!isRange(range)) return c.json({ error: "unknown range" }, 400);
    return c.json(await deps.whatsnew.studio(range));
  });

  app.get("/api/studio", (c) => c.json(store.studioState()));

  /** one epic's own ticket tree; :id is a project id */
  app.get("/api/epics/:id/:n", async (c) => {
    const n = Number(c.req.param("n"));
    if (!Number.isInteger(n) || n <= 0) return c.json({ error: "not found" }, 404);
    const id = c.req.param("id");
    try {
      const d = await store.epicDetail(id, n);
      return d ? c.json(d) : c.json({ error: `no epic #${n}` }, 404);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
    }
  });
  // the health light (issue #180): a project id or "studio"
  app.get("/api/health/:scope", (c) => {
    const h = store.healthFor(c.req.param("scope"));
    return h ? c.json(h) : c.json({ error: "no such tab" }, 404);
  });
  app.get("/api/studio/events", (c) => live(c, STUDIO, () => store.studioState()));

  app.put("/api/studio/accounts/:handle", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { active?: unknown } | null;
    if (typeof body?.active !== "boolean") return c.json({ error: "body must be {active: boolean}" }, 400);
    try {
      await store.setActive(c.get("login"), c.req.param("handle"), body.active);
      return c.json(store.studioState());
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, statusOf(e));
    }
  });

  /**
   * an account's limits: {fiveHour, weekly, maxWorkers?}. fiveHour/weekly: an integer 1-100 or null for core's default;
   * maxWorkers: an integer 1-6 or null for the default; each left out keeps the current value.
   */
  app.put("/api/studio/accounts/:handle/limits", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { fiveHour?: unknown; weekly?: unknown; maxWorkers?: unknown } | null;
    const ok = (v: unknown) => v === null || isLimitPct(v);
    const okWorkers = (v: unknown) => v === undefined || v === null || isMaxWorkers(v);
    if (!body || !ok(body.fiveHour) || !ok(body.weekly) || !okWorkers(body.maxWorkers))
      return c.json({ error: "body must be {fiveHour, weekly, maxWorkers?}: fiveHour and weekly each an integer 1-100 or null, maxWorkers an integer 1-6 or null" }, 400);
    try {
      const update: LimitsUpdate = { fiveHour: body.fiveHour as number | null, weekly: body.weekly as number | null };
      if (body.maxWorkers !== undefined) update.maxWorkers = body.maxWorkers as number | null;
      await store.setLimits(c.get("login"), c.req.param("handle"), update);
      return c.json(store.studioState());
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, statusOf(e));
    }
  });

  /** an account's Claude plan (#470): {plan: pro|max5|max20}; any studio member */
  app.put("/api/studio/accounts/:handle/plan", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { plan?: unknown } | null;
    try {
      await store.setPlan(c.get("login"), c.req.param("handle"), body?.plan);
      return c.json(store.studioState());
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, statusOf(e));
    }
  });

  /** a game's ticket-maker: {repo, mode: full|suggestions|off}; any studio member */
  app.put("/api/studio/ticket-maker", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { repo?: unknown; mode?: unknown } | null;
    if (typeof body?.repo !== "string") return c.json({ error: "body must be {repo, mode}" }, 400);
    try {
      await store.setTicketMaker(c.get("login"), body.repo, body.mode);
      return c.json(store.studioState());
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, statusOf(e));
    }
  });

  /** the triagemaster queue: {handles} is the roster in its new order; the highest account that is in holds the role */
  app.put("/api/studio/order", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { handles?: unknown } | null;
    const handles = body?.handles;
    if (!Array.isArray(handles) || !handles.every((h) => typeof h === "string")) return c.json({ error: "body must be {handles: string[]}" }, 400);
    try {
      await store.setOrder(c.get("login"), handles);
      return c.json(store.studioState());
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, statusOf(e));
    }
  });

  /** the site's hive's settings (#379): {release?, autoUpgrade?, models?, costTrackerUrl?} (models #428: the jobs to change); any member */
  app.put("/api/studio/hive", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { release?: unknown; autoUpgrade?: unknown; atlas?: unknown; models?: unknown; absentHours?: unknown; overloadHours?: unknown; rollout?: unknown; costTrackerUrl?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "body must be {release?, autoUpgrade?, atlas?, absentHours?, overloadHours?, rollout?, models?, costTrackerUrl?}" }, 400);
    try {
      await store.setHiveSettings(c.get("login"), body);
      return c.json(store.studioState());
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, statusOf(e));
    }
  });

  /** the site's hive's projects (#379): POST {repo} adds, DELETE {repo} removes, PATCH {repo, paused} pauses or unpauses */
  const project = (action: "add" | "remove" | "pause") => async (c: Context<Vars>) => {
    const body = (await c.req.json().catch(() => null)) as { repo?: unknown; paused?: unknown } | null;
    if (typeof body?.repo !== "string") return c.json({ error: "body must be {repo}" }, 400);
    if (action === "pause" && typeof body.paused !== "boolean") return c.json({ error: "body must be {repo, paused: boolean}" }, 400);
    try {
      await store.changeProject(c.get("login"), action, body.repo, body.paused);
      return c.json(store.studioState());
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, statusOf(e));
    }
  };
  app.post("/api/studio/projects", project("add"));
  app.delete("/api/studio/projects", project("remove"));
  app.patch("/api/studio/projects", project("pause"));

  app.put("/api/studio/stack", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { repos?: unknown } | null;
    const repos = body?.repos;
    if (!Array.isArray(repos) || !repos.every((r) => typeof r === "string")) return c.json({ error: "body must be {repos: string[]}" }, 400);
    try {
      await store.setStack(c.get("login"), repos);
      return c.json(store.studioState());
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, statusOf(e));
    }
  });

  /**
   * a member's answer to an item in the Decisions panel: {verdict: "approve" | "deny", text?, option?}. A question with a
   * decision block: approve alone accepts its recommendation ("Yes"), option: <index> picks one of its options, and text is
   * the member's own answer. The hub reads the block itself; the text never comes from the client, but `expect` (the option text, or for Yes the
   * recommendation, as the client showed it) must match the fresh block or the answer is refused with 409.
   */
  app.post("/api/projects/:id/decisions/:n", async (c) => {
    const n = Number(c.req.param("n"));
    if (!/^\d{1,9}$/.test(c.req.param("n")) || n <= 0) return c.json({ error: "not found" }, 404);
    const parsed = parseDecideBody(await c.req.json().catch(() => null));
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const { verdict, text, option, expect } = parsed;
    try {
      await store.decide(c.get("login"), c.req.param("id"), n, verdict, text, option, expect);
      return c.body(null, 204);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, statusOf(e));
    }
  });

  // the Settled view (#565 TD10): the hive's settled log, read through core's search, and a member's three corrections, each one
  // commit as that member. The /api/* check above is the whole sign-in: the site cookie of a member of the hive.
  app.get("/api/settled", async (c) => {
    if (!deps.settledSite) return c.json({ error: "not found" }, 404);
    const q = c.req.query();
    const r = await deps.settledSite.query({ project: q.project, q: q.q, history: q.history === "1", unconfirmed: q.unconfirmed === "1" });
    return c.json(r.body, r.status as 200);
  });
  const correction = (what: "change" | "retract" | "confirm") =>
    app.post(`/api/settled/${what}`, bodyLimit({ maxSize: MAX_DECIDE_BODY_BYTES, onError: (c) => c.json({ error: "the request is too large" }, 413) }), async (c) => {
      if (!deps.settledSite) return c.json({ error: "not found" }, 404);
      const body = await jsonBody(c);
      if (!body.ok) return c.json({ error: "the body must be JSON" }, 400);
      const r = await deps.settledSite[what](c.get("login"), body.body);
      return c.json(r.body, r.status as 200);
    });
  correction("change");
  correction("retract");
  correction("confirm");

  /** the shared chat: one "chat" event now, then message / delta / voice as they happen */
  app.get("/api/chat/events", (c) =>
    streamSSE(c, async (stream) => {
      // keep the events in order: each write waits for the one before
      let chain = Promise.resolve();
      const push = (event: string, data: unknown) => {
        chain = chain.then(() => (stream.aborted ? undefined : stream.writeSSE({ event, data: event === "ping" ? "" : JSON.stringify(data) }))).catch(() => {});
      };
      const onMessage = (m: ChatMessage) => push("message", m);
      const onDelta = (d: { id: string; text: string }) => push("delta", d);
      const onVoice = (v: VoiceStatus) => push("voice", v);
      push("chat", voice.chatState(200));
      voice.on("message", onMessage);
      voice.on("delta", onDelta);
      voice.on("voice", onVoice);
      const off = () => {
        voice.off("message", onMessage);
        voice.off("delta", onDelta);
        voice.off("voice", onVoice);
      };
      stream.onAbort(off);
      while (!stream.aborted) {
        await stream.sleep(25_000);
        if (!stream.aborted) push("ping", "");
      }
      off();
    }),
  );

  app.post("/api/refresh", async (c) => {
    await store.refreshAll();
    return c.body(null, 204);
  });

  /** the whole chat, every tab, as one append-only text file (for recovery and audit) */
  app.get("/api/chat/transcript", (c) => {
    const path = deps.transcript;
    if (!path || !existsSync(path)) return c.json({ error: "no transcript yet" }, 404);
    const body = Readable.toWeb(createReadStream(path)) as ReadableStream;
    return c.body(body, 200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(statSync(path).size),
      "Content-Disposition": 'attachment; filename="hive-chat-transcript.txt"',
      "Cache-Control": "no-store",
    });
  });

  /**
   * a chat message with an image: multipart fields `file`, `tab` and an optional `text`. The size cap is enforced on the
   * stream (413) and again on the bytes; the type comes from the file's magic bytes, not its name.
   */
  app.post(
    "/api/chat/attachments",
    bodyLimit({
      maxSize: MAX_ATTACHMENT_BYTES + 64 * 1024,
      onError: (c) => c.json({ error: `the file is too large: ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB at most` }, 413),
    }),
    async (c) => {
      const files = deps.attachments;
      if (!files) return c.json({ error: "attachments are off" }, 404);
      const form = await c.req.formData().catch(() => null);
      if (!form) return c.json({ error: "body must be multipart form data" }, 400);
      const tab = form.get("tab");
      if (typeof tab !== "string" || (tab !== "studio" && !store.projects().some((p) => p.id === tab)))
        return c.json({ error: 'tab must be "studio" or a project id' }, 400);
      const file = form.get("file");
      if (!(file instanceof File)) return c.json({ error: "a file is required" }, 400);
      const rawText = form.get("text");
      const text = typeof rawText === "string" ? rawText.trim() : "";
      if (text.length > MAX_CHAT_CHARS) return c.json({ error: `text must be at most ${MAX_CHAT_CHARS} characters` }, 400);
      const refused = askRefused(c.get("login"));
      if (refused) return c.json({ error: refused }, 429);
      const saved = saveAttachment(files.dir, new Uint8Array(await file.arrayBuffer()), file.name);
      if (!saved.ok) return c.json({ error: saved.error }, saved.status);
      return c.json(voice.submit(c.get("login"), text || `Attached ${saved.attachment.name}`, tab, saved.attachment));
    },
  );

  /** an attachment's bytes: the same member login as the chat history, and only for a file a stored message refers to */
  app.get("/api/chat/attachments/:id", (c) => {
    const id = c.req.param("id");
    const a = deps.attachments && ATTACHMENT_ID.test(id) ? deps.attachments.find(id) : null;
    const bytes = a && deps.attachments ? readAttachment(deps.attachments.dir, a) : null;
    if (!a || !bytes) return c.json({ error: "no such attachment" }, 404);
    return c.body(bytes, 200, {
      "Content-Type": a.type,
      "Content-Length": String(bytes.length),
      "Content-Disposition": "inline",
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
    });
  });

  // ---- the tester's recorded game screen (#536 part II): members only, under /api/* so the session check above covers them ----
  const screenHeaders = { "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'" };
  /** one segment's bytes, with Range so a browser can seek; `Content-Security-Policy: sandbox` keeps a hostile file from running anything */
  app.get("/api/calls/screen/:id", (c) => {
    const f = deps.callScreen && deps.calls?.enabled && SEGMENT_ID.test(c.req.param("id")) ? deps.callScreen.file(c.req.param("id")) : null;
    if (!f) return c.json({ error: "no such recording" }, 404);
    const size = f.bytes.length;
    const base = { "Content-Type": f.type, "Content-Security-Policy": "sandbox", "X-Content-Type-Options": "nosniff", "Cache-Control": "private", "Accept-Ranges": "bytes" };
    const range = parseRange(c.req.header("range"), size);
    if (range === "unsatisfiable") return c.body(null, 416, { ...base, "Content-Range": `bytes */${size}` });
    if (!range) return c.body(f.bytes, 200, { ...base, "Content-Length": String(size) });
    const part = f.bytes.subarray(range.start, range.end + 1);
    return c.body(part, 206, { ...base, "Content-Range": `bytes ${range.start}-${range.end}/${size}`, "Content-Length": String(part.length) });
  });
  /** a transcript time to the recording at that moment: 302 to the segment with `#t=<seconds into it>` */
  app.get("/api/calls/:callId/screen", (c) => {
    if (!deps.callScreen || !deps.calls?.enabled) return c.json({ error: "not found" }, 404);
    const session = c.req.query("session") ?? "";
    const t = parseTime(c.req.query("t") ?? "");
    if (!SEGMENT_ID.test(session)) return c.json({ error: "session must be 32 hex characters" }, 400);
    if (t === null) return c.json({ error: "t must be h:mm:ss, mm:ss or seconds" }, 400);
    const callId = c.req.param("callId");
    const hit = CALL_ID.test(callId) ? deps.callScreen.find(callId, session, t) : null;
    if (!hit) return c.json({ error: "no recording at that time" }, 404);
    return c.redirect(`/api/calls/screen/${hit.id}#t=${hit.offsetMs / 1000}`, 302);
  });
  app.get("/api/calls/:callId/screen/manage", (c) => {
    const callId = c.req.param("callId");
    const v = deps.callScreen && deps.calls?.enabled && CALL_ID.test(callId) ? deps.callScreen.manage(callId) : null;
    if (!v) return c.json({ error: "no recordings for that call" }, 404);
    return c.html(renderManage(callId, v, etDate(v.keptUntil)), 200, screenHeaders);
  });
  /** deletes one session's footage ({session}) or the whole call's (no session), at once: a tester who withdraws, or room in the store */
  app.post("/api/calls/:callId/screen/delete", async (c) => {
    if (!deps.callScreen || !deps.calls?.enabled) return c.json({ error: "not found" }, 404);
    const callId = c.req.param("callId");
    if (!CALL_ID.test(callId)) return c.json({ error: "not found" }, 404);
    const form = (c.req.header("content-type") ?? "").includes("application/x-www-form-urlencoded");
    const body = (form ? await c.req.parseBody().catch(() => null) : await c.req.json().catch(() => null)) as { session?: unknown; all?: unknown } | null;
    // one session, or the whole call only when the caller says so: a body that cannot be read never deletes everything
    const session = body && typeof body.session === "string" && body.session !== "" ? body.session : null;
    const all = body !== null && (body.all === true || body.all === "1");
    if (session === null && !all) return c.json({ error: 'send {"session": <32 hex>} or {"all": true}' }, 400);
    if (session !== null && (!SEGMENT_ID.test(session) || all)) return c.json({ error: "session must be 32 hex characters, and not combined with all" }, 400);
    const n = deps.callScreen.remove(callId, session, c.get("login"));
    if (n === 0) return c.json({ error: "no recordings to delete" }, 404);
    return form ? c.html(renderDeleted(callId, n), 200, screenHeaders) : c.json({ ok: true, deleted: n });
  });

  app.post("/api/chat", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { text?: unknown; tab?: unknown } | null;
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (text.length < 1 || text.length > MAX_CHAT_CHARS) return c.json({ error: `text must be 1 to ${MAX_CHAT_CHARS} characters` }, 400);
    const tab = body?.tab;
    if (typeof tab !== "string" || (tab !== "studio" && !store.projects().some((p) => p.id === tab)))
      return c.json({ error: 'tab must be "studio" or a project id' }, 400);
    // a follow-up command is answered by the hub itself, not the voice
    if (deps.followups && Followups.isCommand(text)) {
      const login = c.get("login");
      const message = voice.post({ author: login, text: scrub(text).text, tab, status: "done", replyTo: null, host: null, redacted: false });
      const note = await deps.followups.command(login, message);
      const reply = voice.post({ author: "hive", text: note, tab, status: "done", replyTo: message.id, host: null, redacted: false });
      return c.json({ message, reply });
    }
    const refused = askRefused(c.get("login"));
    if (refused) return c.json({ error: refused }, 429);
    return c.json(voice.submit(c.get("login"), text, tab));
  });

  return app;
}
