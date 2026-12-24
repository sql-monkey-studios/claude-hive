// Game state beside the call transcript (issue #536, docs/plans/536-call-telemetry.md). A member's call recorder registers
// the call it is recording (POST /calls/live) and gets a short call code. A tester who types the code into the game joins
// that call: the game then POSTs its state (scene, run progress, gold, ...) to the public POST /calls/game/:code. The hub
// keeps those events in its own database until the recorder's finished call arrives (POST /calls), then joins them to the
// transcript on the call's clock as "[mm:ss] [game] <player>: <state>" lines in the same private call-notes issue.
// What is stored is game state, a typed player name and times: no free text, no IP address (an address only drives the in-memory
// rate limits). The route is public like /feedback, so everything here is bounded: per client, per call, and in how much
// game text may reach the transcript and the triagemaster's summary asks (G_MAX per started 10 minutes, thinned evenly).
// A game line is data like speech: it is printed on one line, scrubbed, and cannot close the code block it sits in.
import { randomInt } from "node:crypto";
import type Database from "better-sqlite3";
import { CALL_ID, MAX_CALL_MS, MAX_NAME, cleanName, cleanText, stamp } from "./calls.js";

/** no 0/O or 1/I/L: 31 characters, so 6 of them are about 887 million codes */
export const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const CODE_LENGTH = 6;
/** the largest request body the game route reads */
export const MAX_GAME_BODY_BYTES = 16 * 1024;
export const MAX_BATCH_EVENTS = 50;
/** the largest request body POST /calls/live reads: {id, clientNow} */
export const MAX_LIVE_BODY_BYTES = 1024;
/** an event may be this much older than its batch's sentAt, never newer */
export const EVENT_WINDOW_MS = 10 * 60_000;
/** a game's clock may differ from the hub's by this much, or the batch is refused */
export const MAX_CLOCK_OFF_MS = 12 * 60 * 60_000;
export const MAX_PLAYERS = 10;
export const MAX_EVENTS = 3_000;
/** one name may fill this many of a call's MAX_EVENTS, so a flood by one name cannot starve the other testers */
export const MAX_PLAYER_EVENTS = 1_000;
export const MAX_STATE_KEYS = 16;
export const MAX_STATE_STRING = 80;
export const MAX_STATE_LIST = 10;
export const MAX_VERSION = 40;
/** game rows for a call that never arrives, and a closed code's row, are kept this long (a pending call is resent days later) */
export const RETAIN_MS = 7 * 24 * 60 * 60_000;
/** game text characters per started 10 minutes of a call, counting whole printed lines */
export const G_MAX = 6_000;
export const BUDGET_WINDOW_MS = 10 * 60_000;
/** a line's `kind key=value ...` text is cut to this */
export const LINE_MAX = 200;
/** room kept for the final "(N game lines left out ...)" line */
const LEFT_OUT_RESERVE = 80;
/** a game line may be this long after the call's end (the game's clock and the recorder's differ a little) */
const AFTER_END_MS = 5_000;
/** per client IP: a burst of this many batches, then one every REFILL_MS */
const BURST = 5;
const REFILL_MS = 2_000;
/** the screen route's own bucket per client: a segment is a minute of video, so one every 20 s with a burst of 4 */
const SCREEN_BURST = 4;
const SCREEN_REFILL_MS = 20_000;
/** after a code closes, a batch or a segment that STARTED before the close is still taken for this long (the game's last minute) */
export const GRACE_MS = 3 * 60_000;
/** this many wrong codes inside MISS_WINDOW_MS block the client for MISS_BLOCK_MS */
const MISS_LIMIT = 20;
const MISS_WINDOW_MS = 10 * 60_000;
const MISS_BLOCK_MS = 10 * 60_000;
/** client addresses remembered at once; past this the one untouched longest is forgotten */
const MAX_TRACKED_CLIENTS = 10_000;

/** current() gives this many events of each player besides their newest, and their newest snapshot when it is older */
export const NOW_RECENT = 10;

const CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);
const KIND_RE = /^[a-z_]{1,24}$/;
const KEY_RE = /^[a-z][a-z0-9_]{0,23}$/;

type Val = number | boolean | string | string[];
type State = Record<string, Val>;

/** one game line of a call: `start` is ms into the call; `player` is "" only for the closing "left out" note */
export interface GameLine {
  player: string;
  start: number;
  text: string;
  /** "screen" for a "[screen]" line (a recording started or stopped); absent for a "[game]" line */
  tag?: "screen";
}

/** what a public route may do for a call code: the call it names, and when it closed (null: it is open) */
export type Admission = { ok: true; callId: string; closedAt: number | null } | { ok: false; result: GameResult };

/** the screen recording module (call-screen.ts) as the join and the sweep use it */
export interface ScreenJoiner {
  /** the call's segments on the call's clock (`base` is the hub time of the call's start): out-of-call ones deleted, the rest kept 30 days */
  join(callId: string, base: number, lengthMs: number): { player: string; start: number; kind: "recording" | "stopped" }[];
  /** the call's sessions for the notes issue, once joined */
  summary(callId: string): ScreenSummary | null;
  sweep(): void;
}
export interface ScreenSummary {
  sessions: { player: string; session: string; start: number; end: number }[];
  /** epoch ms: when the footage is deleted */
  keptUntil: number;
}

export type GameResult = { status: number; body: Record<string, unknown>; retryAfter?: number };
const fail = (status: number, error: string, retryAfter?: number): GameResult => ({ status, body: { error }, ...(retryAfter ? { retryAfter } : {}) });

export interface CallGameOptions {
  db: Database.Database;
  /** the site hive's project ids: a batch's `game` must be one of them (it is only a label) */
  projects: () => { id: string }[];
  now?: () => number;
  /** an integer in [0, max): tests make codes predictable; default crypto.randomInt */
  random?: (max: number) => number;
  log: (line: string) => void;
  /** how many client addresses the rate limits remember (default 10,000); tests lower it */
  maxClients?: number;
}

interface LiveRow {
  call_id: string;
  code: string;
  login: string;
  skew_ms: number;
  opened: number;
  closed: number | null;
}

interface Client {
  tokens: number;
  /** the screen route's bucket (see SCREEN_BURST) */
  screenTokens: number;
  at: number;
  misses: number[];
  blockedUntil: number;
}

// ---- state values and lines ------------------------------------------------------------------------------------------

const canon = (s: State) => JSON.stringify(Object.keys(s).sort().map((k) => [k, s[k]]));

/** the state's keys that pass, in key order: at most 16, each value a finite number, a boolean, a short string or a short list of them */
function cleanState(raw: unknown): State | null {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const out: State = {};
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o).sort()) {
    if (Object.keys(out).length >= MAX_STATE_KEYS) break;
    if (!KEY_RE.test(k)) continue;
    const v = o[k];
    const str = (s: unknown) => (typeof s === "string" && s.length <= MAX_STATE_STRING ? cleanText(s).slice(0, MAX_STATE_STRING) : null);
    if (typeof v === "number") {
      if (Number.isFinite(v)) out[k] = v;
    } else if (typeof v === "boolean") out[k] = v;
    else if (typeof v === "string") {
      const s = str(v);
      if (s !== null) out[k] = s;
    } else if (Array.isArray(v) && v.length <= MAX_STATE_LIST) {
      const list = v.map(str);
      if (list.every((s): s is string => s !== null)) out[k] = list;
    }
  }
  return out;
}

const word = (s: string) => (s && /^[^\s"=,[\]]+$/.test(s) ? s : JSON.stringify(s));
const valueText = (v: Val) => (Array.isArray(v) ? `[${v.map(word).join(",")}]` : typeof v === "string" ? word(v) : String(v));
const pairs = (s: State, keys: string[]) => keys.map((k) => `${k}=${valueText(s[k]!)}`);
const lineText = (kind: string, p: string[]) => [kind, ...p].join(" ").slice(0, LINE_MAX);
const prefix = (player: string, start: number, tag: "game" | "screen" = "game") => `${stamp(start)} [${tag}] ${player}: `;

interface Cand {
  player: string;
  /** ms into the call */
  start: number;
  kind: string;
  state: State;
  tag?: "screen";
  tier: 1 | 2 | 3;
  /** characters the line prints at full state, with its newline */
  cost: number;
}

const tierOf = (kind: string): 1 | 2 | 3 => (["join", "leave", "scene", "round_end", "boss"].includes(kind) ? 1 : ["round_start", "buy"].includes(kind) ? 2 : 3);

/** `k` lines of `list` (in time order), one nearest the middle of each of `k` equal slices of its time span */
function spread(list: Cand[], k: number): Cand[] {
  const t0 = list[0]!.start;
  const span = list[list.length - 1]!.start - t0;
  // one instant has no slices to spread over: keep the first k lines
  if (span === 0) return list.slice(0, k);
  const best: (Cand | undefined)[] = new Array(k).fill(undefined);
  const dist: number[] = new Array(k).fill(Infinity);
  for (const c of list) {
    const s = Math.min(k - 1, Math.floor(((c.start - t0) / span) * k));
    const d = Math.abs(c.start - (t0 + ((s + 0.5) * span) / k));
    if (d < dist[s]!) {
      dist[s] = d;
      best[s] = c;
    }
  }
  return best.filter((c): c is Cand => c !== undefined);
}

/** the most lines of `list` spread evenly over its time that cost at most `budget` */
function thinEvenly(list: Cand[], budget: number): Cand[] {
  const cheapest = Math.min(...list.map((c) => c.cost));
  for (let k = Math.min(list.length, Math.floor(budget / cheapest)); k >= 1; k--) {
    const pick = spread(list, k);
    if (pick.reduce((n, c) => n + c.cost, 0) <= budget) return pick;
  }
  return [];
}

/** which candidates are kept in `budget` characters: tiers in order, a tier whole when it fits, else thinned evenly per player */
function select(cands: Cand[], budget: number): Set<Cand> {
  const kept = new Set<Cand>();
  let left = budget;
  for (const tier of [1, 2, 3] as const) {
    const mine = cands.filter((c) => c.tier === tier);
    if (!mine.length) continue;
    const total = mine.reduce((n, c) => n + c.cost, 0);
    if (total <= left) {
      for (const c of mine) kept.add(c);
      left -= total;
      continue;
    }
    // the remaining budget is split equally between players; a player who needs less leaves the rest for the others
    const byPlayer = new Map<string, Cand[]>();
    for (const c of mine) byPlayer.set(c.player, [...(byPlayer.get(c.player) ?? []), c]);
    const groups = [...byPlayer.values()].map((list) => ({ list, total: list.reduce((n, c) => n + c.cost, 0) })).sort((a, b) => a.total - b.total);
    for (const [i, g] of groups.entries()) {
      const share = Math.min(g.total, Math.floor(left / (groups.length - i)));
      const pick = share >= g.total ? g.list : thinEvenly(g.list, share);
      for (const c of pick) kept.add(c);
      // only what the group used is spent: the rest passes to the groups after it
      left -= pick.reduce((n, c) => n + c.cost, 0);
    }
    break;
  }
  return kept;
}

/** the call's game events (time in ms into the call) as the lines the transcript prints */
function renderGame(events: { player: string; start: number; kind: string; state: State; tag?: "screen" }[], lengthMs: number): GameLine[] {
  const prev = new Map<string, State>();
  const cands: Cand[] = [];
  for (const e of events) {
    const before = prev.get(e.player);
    prev.set(e.player, e.state);
    if (e.kind === "snapshot" && before && canon(before) === canon(e.state)) continue;
    const full = lineText(e.kind, pairs(e.state, Object.keys(e.state)));
    // a "[screen]" line is the hub's own (a recording began or stopped): tier 1, whatever a game names its events
    cands.push({ ...e, tier: e.tag ? 1 : tierOf(e.kind), cost: prefix(e.player, e.start, e.tag).length + full.length + 1 });
  }
  const budget = Math.max(1, Math.ceil(lengthMs / BUDGET_WINDOW_MS)) * G_MAX;
  let kept = select(cands, budget);
  if (kept.size < cands.length) kept = select(cands, budget - LEFT_OUT_RESERVE);
  // a delta is against the same player's previous KEPT line, so a reader never sees a change against a line they can't see
  const last = new Map<string, State>();
  const lines: GameLine[] = [];
  for (const c of cands.filter((x) => kept.has(x))) {
    const was = last.get(c.player);
    const keys = !was || c.kind === "round_start" ? Object.keys(c.state) : Object.keys(c.state).filter((k) => JSON.stringify(was[k]) !== JSON.stringify(c.state[k]));
    last.set(c.player, c.state);
    lines.push({ player: c.player, start: c.start, text: lineText(c.kind, pairs(c.state, keys)), ...(c.tag ? { tag: c.tag } : {}) });
  }
  const out = cands.length - kept.size;
  if (out > 0) lines.push({ player: "", start: lengthMs + AFTER_END_MS, text: `(${out} game lines left out to keep the notes short)` });
  return lines;
}

// ---- the service -----------------------------------------------------------------------------------------------------

interface GameEvent {
  at: number;
  kind: string;
  state: State;
}

interface Playing {
  game: string;
  newest: GameEvent;
  snapshot: GameEvent | null;
}

export class CallGame {
  private clients = new Map<string, Client>();
  /**
   * call id -> player -> the project id their game named, their newest event and newest snapshot, also past the caps on what is
   * stored; only for `current()`, so a hub restart may forget it
   */
  private playing = new Map<string, Map<string, Playing>>();
  private refused = new Map<string, number>();
  private screen: ScreenJoiner | null = null;

  constructor(private o: CallGameOptions) {
    // a call's code (open from its registration until its call arrives, it is closed, or 4 hours pass), and the game events sent to it
    o.db.exec(`CREATE TABLE IF NOT EXISTS call_live (call_id TEXT PRIMARY KEY, code TEXT NOT NULL, login TEXT NOT NULL, skew_ms INTEGER NOT NULL,
      opened INTEGER NOT NULL, closed INTEGER);
    CREATE INDEX IF NOT EXISTS call_live_code ON call_live (code);
    CREATE TABLE IF NOT EXISTS call_game_events (id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT NOT NULL, player TEXT NOT NULL,
      hub_time INTEGER NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS call_game_events_call ON call_game_events (call_id, hub_time);`);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** the screen recording module: its segments join the call at takeFor, and its sweep runs with this one */
  attachScreen(screen: ScreenJoiner): void {
    this.screen = screen;
  }

  /** a code left open past the hub's call cap is closed (the hub's call cap is also how long a code works) */
  private expire(): void {
    this.o.db.prepare("UPDATE call_live SET closed = opened + ? WHERE closed IS NULL AND opened <= ?").run(MAX_CALL_MS, this.now() - MAX_CALL_MS);
  }

  private newCode(): string | null {
    const pick = this.o.random ?? ((max: number) => randomInt(max));
    for (let tries = 0; tries < 50; tries++) {
      let code = "";
      for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[pick(CODE_ALPHABET.length)];
      if (!this.o.db.prepare("SELECT 1 FROM call_live WHERE code = ? AND closed IS NULL").get(code)) return code;
    }
    return null;
  }

  /** the recorder's call is starting: a code for it (the same one on a retry by the same login) */
  open(body: unknown, login: string): GameResult {
    const b = (typeof body === "object" && body !== null && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    if (typeof b.id !== "string" || !CALL_ID.test(b.id)) return fail(400, "id must be 1-64 letters, digits, _ or -");
    if (typeof b.clientNow !== "number" || !Number.isFinite(b.clientNow)) return fail(400, "clientNow must be the recorder's Date.now()");
    const now = this.now();
    this.expire();
    const have = this.o.db.prepare("SELECT * FROM call_live WHERE call_id = ?").get(b.id) as LiveRow | undefined;
    if (have) {
      if (have.login !== login) return fail(409, "this call is registered by another member");
      if (have.closed !== null) return fail(409, "this call's code is closed");
      return { status: 200, body: { code: have.code, expiresAt: have.opened + MAX_CALL_MS } };
    }
    const code = this.newCode();
    if (!code) return fail(503, "no call code is free; try again");
    this.o.db.prepare("INSERT INTO call_live (call_id, code, login, skew_ms, opened, closed) VALUES (?, ?, ?, ?, ?, NULL)").run(b.id, code, login, Math.round(now - b.clientNow), now);
    this.o.log(`calls: opened a game code for call ${b.id} (${login})`);
    return { status: 200, body: { code, expiresAt: now + MAX_CALL_MS } };
  }

  /** the recorder will not post this call (nothing transcribed, refused, or saved to disk): stop taking game state for it */
  close(callId: string, login: string): GameResult {
    const row = this.o.db.prepare("SELECT * FROM call_live WHERE call_id = ?").get(callId) as LiveRow | undefined;
    if (!row) return fail(404, "no such call");
    if (row.login !== login) return fail(403, "this call is registered by another member");
    if (row.closed === null) {
      this.o.db.prepare("UPDATE call_live SET closed = ? WHERE call_id = ?").run(this.now(), callId);
      this.o.log(`calls: closed the game code for call ${callId} (${login})`);
    }
    return { status: 200, body: { ok: true } };
  }

  /** the row a code names: the open one if there is one (a code is unique only among open calls), else the latest closed one */
  private lookup(code: string): { row: LiveRow; open: boolean } | null {
    if (!CODE_RE.test(code)) return null;
    const now = this.now();
    const rows = (this.o.db.prepare("SELECT * FROM call_live WHERE code = ? AND opened > ? ORDER BY opened DESC").all(code, now - RETAIN_MS) as LiveRow[]);
    // a public request never writes: a row left open past the call cap counts as closed here, and open()/sweep() record it
    const open = rows.find((r) => r.closed === null && r.opened > now - MAX_CALL_MS);
    if (open) return { row: open, open: true };
    return rows[0] ? { row: rows[0], open: false } : null;
  }

  /**
   * the state of the games joined to a call that is being recorded, for the recorder that asks (#635: the bot answers from it):
   * each player's newest event, and up to NOW_RECENT + 1 older ones of each, oldest first. `ago` is ms before now
   */
  current(callId: string, login: string): GameResult {
    const row = this.o.db.prepare("SELECT * FROM call_live WHERE call_id = ?").get(callId) as LiveRow | undefined;
    if (!row) return fail(404, "no such call");
    if (row.login !== login) return fail(403, "this call is registered by another member");
    const now = this.now();
    const games = this.playing.get(callId);
    const events = (this.o.db.prepare("SELECT player, hub_time, kind, state FROM call_game_events WHERE call_id = ? ORDER BY hub_time DESC, id DESC").all(callId) as { player: string; hub_time: number; kind: string; state: string }[])
      .map((e) => ({ player: e.player, at: e.hub_time, kind: e.kind, state: JSON.parse(e.state) as State }));
    for (const [player, p] of games ?? []) {
      for (const e of [p.newest, p.snapshot]) if (e && !events.some((o) => o.player === player && o.at === e.at && o.kind === e.kind)) events.push({ player, ...e });
    }
    events.sort((a, b) => b.at - a.at); // stable: of two at the same moment, the later stored stays first
    const show = (e: (typeof events)[number]) => ({ player: e.player, game: games?.get(e.player)?.game ?? null, kind: e.kind, ago: Math.max(0, now - e.at), state: e.state });
    const players: typeof events = [];
    const recent: typeof events = [];
    for (const player of new Set(events.map((e) => e.player))) {
      const [newest, ...older] = events.filter((e) => e.player === player);
      players.push(newest!);
      const some = older.slice(0, NOW_RECENT);
      // a `buy` or `join` says little: the whole state is in the snapshot
      const snapshot = [newest!, ...some].some((e) => e.kind === "snapshot") ? undefined : older.find((e) => e.kind === "snapshot");
      recent.push(...some, ...(snapshot ? [snapshot] : []));
    }
    return { status: 200, body: { players: players.map(show), recent: recent.sort((a, b) => a.at - b.at).map(show) } };
  }

  private remember(callId: string, player: string, game: string, events: GameEvent[]): void {
    if (!events.length) return;
    const players = this.playing.get(callId) ?? new Map<string, Playing>();
    const before = players.get(player);
    if (!before && players.size >= MAX_PLAYERS) return;
    const latest = (list: (GameEvent | null | undefined)[]) => list.reduce<GameEvent | null>((a, e) => (e && (!a || e.at >= a.at) ? e : a), null);
    players.set(player, { game, newest: latest([before?.newest, ...events])!, snapshot: latest([before?.snapshot, ...events.filter((e) => e.kind === "snapshot")]) });
    this.playing.set(callId, players);
  }

  private refuse(reason: string, r: GameResult): GameResult {
    this.refused.set(reason, (this.refused.get(reason) ?? 0) + 1);
    return r;
  }

  /** the key a client's limits are kept under: an IPv4 address or anything else as given, an IPv6 address by its /64 (one household is one client) */
  private clientKey(ip: string): string {
    if (!ip.includes(":") || ip.includes(".")) return ip;
    const [head = "", tail] = ip.toLowerCase().split("::") as [string, string?];
    const parts = (x: string) => (x ? x.split(":") : []);
    const h = parts(head);
    const t = tail === undefined ? [] : parts(tail);
    const groups = tail === undefined ? h : [...h, ...new Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
    return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
  }

  /** the client's limits, moved to the newest place in the map; a new client over the cap forgets the one untouched longest */
  private client(ip: string): Client {
    const key = this.clientKey(ip);
    const now = this.now();
    let c = this.clients.get(key);
    if (c) this.clients.delete(key);
    else {
      if (this.clients.size >= (this.o.maxClients ?? MAX_TRACKED_CLIENTS)) this.clients.delete(this.clients.keys().next().value!);
      c = { tokens: BURST, screenTokens: SCREEN_BURST, at: now, misses: [], blockedUntil: 0 };
    }
    this.clients.set(key, c);
    c.tokens = Math.min(BURST, c.tokens + (now - c.at) / REFILL_MS);
    c.screenTokens = Math.min(SCREEN_BURST, c.screenTokens + (now - c.at) / SCREEN_REFILL_MS);
    c.at = now;
    return c;
  }

  private pruneClients(): void {
    const now = this.now();
    for (const [k, c] of this.clients) {
      const tokens = Math.min(BURST, c.tokens + (now - c.at) / REFILL_MS);
      const screenTokens = Math.min(SCREEN_BURST, c.screenTokens + (now - c.at) / SCREEN_REFILL_MS);
      if (tokens >= BURST && screenTokens >= SCREEN_BURST && c.blockedUntil <= now && !c.misses.some((t) => now - t < MISS_WINDOW_MS)) this.clients.delete(k);
    }
  }

  /**
   * the gate every public route passes before it reads a body (the game's batch, a screen segment): the client's bucket, then
   * the code. A wrong code counts as a miss. A closed code is 410, except that a request that STARTED before the close is still
   * taken for GRACE_MS: then `closedAt` says when it closed and the caller drops what started after it. A code that ran out at
   * the 4-hour cap gets no grace, and a public request never writes
   */
  admit(code: string, client: string, bucket: "game" | "screen"): Admission {
    const now = this.now();
    const c = this.client(client);
    if (c.blockedUntil > now) return { ok: false, result: this.refuse("blocked", fail(429, "too many wrong codes; try again later", Math.ceil((c.blockedUntil - now) / 1000))) };
    const tokens = bucket === "game" ? c.tokens : c.screenTokens;
    if (tokens < 1) {
      const wait = Math.max(1, Math.ceil(((1 - tokens) * (bucket === "game" ? REFILL_MS : SCREEN_REFILL_MS)) / 1000));
      return { ok: false, result: this.refuse("rate", fail(429, "slow down", wait)) };
    }
    if (bucket === "game") c.tokens -= 1;
    else c.screenTokens -= 1;
    const live = this.lookup(code.toUpperCase());
    if (!live) {
      c.misses = [...c.misses.filter((t) => now - t < MISS_WINDOW_MS), now];
      if (c.misses.length >= MISS_LIMIT) {
        c.blockedUntil = now + MISS_BLOCK_MS;
        c.misses = [];
      }
      return { ok: false, result: this.refuse("unknown code", fail(404, "call code not found")) };
    }
    if (live.open) return { ok: true, callId: live.row.call_id, closedAt: null };
    const closedAt = live.row.closed;
    if (closedAt === null || closedAt >= live.row.opened + MAX_CALL_MS || now - closedAt > GRACE_MS)
      return { ok: false, result: this.refuse("closed code", fail(410, "this call has ended")) };
    return { ok: true, callId: live.row.call_id, closedAt };
  }

  /**
   * a batch of game events for `code` from `client` (its network address, only for the limits and never kept). `body` is the
   * parsed JSON, or undefined when the request body was not JSON; the code is checked first so a wrong code never learns more
   */
  ingest(code: string, body: unknown, client: string): GameResult {
    const now = this.now();
    const a = this.admit(code, client, "game");
    if (!a.ok) return a.result;
    const parsed = this.parse(body, now);
    if (typeof parsed === "string") return this.refuse("bad batch", fail(400, parsed));
    // within the grace after a close, only what started before the close is taken; a batch with nothing like that is told the call ended
    const events = a.closedAt === null ? parsed.events : parsed.events.filter((e) => e.at < a.closedAt!);
    if (a.closedAt !== null && !events.length) return this.refuse("closed code", fail(410, "this call has ended"));
    const accepted = this.store(a.callId, parsed.player, events);
    this.remember(a.callId, parsed.player, parsed.game, events);
    return { status: 200, body: { ok: true, accepted } };
  }

  private parse(body: unknown, now: number): string | { game: string; player: string; events: { at: number; kind: string; state: State }[] } {
    if (typeof body !== "object" || body === null || Array.isArray(body)) return "the body must be a JSON object";
    const b = body as Record<string, unknown>;
    if (typeof b.game !== "string" || !this.o.projects().some((p) => p.id === b.game)) return "game must be one of the hive's projects";
    if (b.version !== undefined && (typeof b.version !== "string" || b.version.length > MAX_VERSION)) return `version must be at most ${MAX_VERSION} characters`;
    if (typeof b.sentAt !== "number" || !Number.isFinite(b.sentAt)) return "sentAt must be the game's Date.now() in ms";
    if (Math.abs(now - b.sentAt) > MAX_CLOCK_OFF_MS) return "the game's clock is more than 12 hours off";
    if (!Array.isArray(b.events) || b.events.length > MAX_BATCH_EVENTS) return `events must be a list of at most ${MAX_BATCH_EVENTS}`;
    const player = typeof b.player === "string" && /[\p{L}\p{N}]/u.test(b.player) ? cleanName(b.player, MAX_NAME) : "player";
    const shift = now - b.sentAt;
    const events: { at: number; kind: string; state: State }[] = [];
    for (const raw of b.events) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      const e = raw as Record<string, unknown>;
      if (typeof e.at !== "number" || !Number.isFinite(e.at) || e.at > b.sentAt || e.at < b.sentAt - EVENT_WINDOW_MS) continue;
      if (typeof e.kind !== "string" || !KIND_RE.test(e.kind)) continue;
      const state = cleanState(e.state);
      if (!state) continue;
      events.push({ at: Math.round(e.at + shift), kind: e.kind, state });
    }
    return { game: b.game, player, events };
  }

  /** one transaction: the batch's events (the same state twice in a row stored once), up to the call's player and event caps and the player's own */
  private store(callId: string, player: string, events: { at: number; kind: string; state: State }[]): number {
    const db = this.o.db;
    return db.transaction(() => {
      const players = (db.prepare("SELECT DISTINCT player FROM call_game_events WHERE call_id = ?").all(callId) as { player: string }[]).map((r) => r.player);
      if (!players.includes(player) && players.length >= MAX_PLAYERS) return 0;
      const count = (sql: string, ...args: string[]) => (db.prepare(sql).get(...args) as { n: number }).n;
      let room = Math.min(
        MAX_EVENTS - count("SELECT COUNT(*) AS n FROM call_game_events WHERE call_id = ?", callId),
        MAX_PLAYER_EVENTS - count("SELECT COUNT(*) AS n FROM call_game_events WHERE call_id = ? AND player = ?", callId, player),
      );
      const lastRow = db.prepare("SELECT kind, state FROM call_game_events WHERE call_id = ? AND player = ? ORDER BY id DESC LIMIT 1").get(callId, player) as { kind: string; state: string } | undefined;
      let last = lastRow ? `${lastRow.kind}|${lastRow.state}` : null;
      const insert = db.prepare("INSERT INTO call_game_events (call_id, player, hub_time, kind, state) VALUES (?, ?, ?, ?, ?)");
      let accepted = 0;
      for (const e of events) {
        const state = JSON.stringify(e.state);
        const same = last === `${e.kind}|${state}`;
        if (!same && room <= 0) break;
        if (!same) {
          insert.run(callId, player, e.at, e.kind, state);
          room -= 1;
          last = `${e.kind}|${state}`;
        }
        accepted += 1;
      }
      return accepted;
    })();
  }

  /**
   * the game lines for a call arriving from `login`'s recorder, on the call's clock, and the call's code closed. Nothing
   * for a call with no code, another login's code, or a code older than the retention. Does not delete: release() does that
   * once the notes issue exists, so a retry after a failure still finds them
   */
  takeFor(callId: string, login: string, startedAt: number, endedAt: number): GameLine[] {
    const now = this.now();
    const row = this.o.db.prepare("SELECT * FROM call_live WHERE call_id = ?").get(callId) as LiveRow | undefined;
    if (!row || row.login !== login || now - row.opened >= RETAIN_MS) return [];
    if (row.closed === null) this.o.db.prepare("UPDATE call_live SET closed = ? WHERE call_id = ?").run(now, callId);
    const length = endedAt - startedAt;
    const base = startedAt + row.skew_ms;
    // the call's screen recordings join on the same clock: a "[screen] ... recording / stopped" line where each starts and stops
    const screen = (this.screen?.join(callId, base, length) ?? []).map((e) => ({ player: e.player, start: e.start, kind: e.kind, state: {} as State, tag: "screen" as const }));
    const events = (this.o.db.prepare("SELECT player, hub_time, kind, state FROM call_game_events WHERE call_id = ? ORDER BY hub_time, id").all(callId) as { player: string; hub_time: number; kind: string; state: string }[])
      .map((e) => ({ player: e.player, start: e.hub_time - base, kind: e.kind, state: JSON.parse(e.state) as State }))
      .filter((e) => e.start >= 0 && e.start <= length + AFTER_END_MS);
    return renderGame([...events, ...screen].sort((a, b) => a.start - b.start), length);
  }

  /** the screen recordings that joined this call (after takeFor), for the notes issue; null for another login's code, or none */
  screenFor(callId: string, login: string): ScreenSummary | null {
    const row = this.o.db.prepare("SELECT login, opened FROM call_live WHERE call_id = ?").get(callId) as { login: string; opened: number } | undefined;
    if (!row || row.login !== login || this.now() - row.opened >= RETAIN_MS) return null;
    return this.screen?.summary(callId) ?? null;
  }

  /** the call's notes issue exists: its game events are no longer needed (only the login that holds the code can release them) */
  release(callId: string, login: string): void {
    this.o.db.prepare("DELETE FROM call_game_events WHERE call_id = ? AND call_id IN (SELECT call_id FROM call_live WHERE call_id = ? AND login = ?)").run(callId, callId, login);
  }

  /** a timer runs this: close codes past 4 hours, delete what is past its retention, forget idle clients, log what was refused */
  sweep(): void {
    const now = this.now();
    this.expire();
    const db = this.o.db;
    // before the code rows go: the screen sweep reads when each call's code opened
    try {
      this.screen?.sweep();
    } catch (e) {
      this.o.log(`calls: sweeping the screen recordings failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const old = (db.prepare("SELECT call_id FROM call_live WHERE opened <= ?").all(now - RETAIN_MS) as { call_id: string }[]).map((r) => r.call_id);
    for (const id of old) {
      db.prepare("DELETE FROM call_game_events WHERE call_id = ?").run(id);
      db.prepare("DELETE FROM call_live WHERE call_id = ?").run(id);
    }
    if (old.length) this.o.log(`calls: swept the game state of ${old.length} call${old.length === 1 ? "" : "s"} that never arrived`);
    for (const id of this.playing.keys()) if (!db.prepare("SELECT 1 FROM call_live WHERE call_id = ? AND closed IS NULL").get(id)) this.playing.delete(id);
    this.pruneClients();
    if (this.refused.size) {
      this.o.log(`calls: refused game batches: ${[...this.refused].map(([r, n]) => `${r} ${n}`).join(", ")}`);
      this.refused.clear();
    }
  }
}
