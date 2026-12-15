// Screen recording beside the call transcript (issue #536, docs/plans/536-call-telemetry.md, Part II). A tester who ticks the
// box beside the call code lets their game record its own canvas (no audio, nothing else on their screen) in one-minute
// segments and POST each to the public POST /calls/screen/:code. The hub keeps the files on its own volume (never in git or
// on a public repo), joins them to the transcript's clock when the recorder's call arrives (call-game.ts takeFor), and serves
// them only to signed-in members, with Range so a browser can seek, for 30 days after the notes are filed.
// The route is public like /calls/game/:code (the code is the only gate), so everything that can be refused is refused BEFORE
// the body is read (begin): Content-Length required and at most 6 MB, the client's bucket, the code, the session, call and
// store quotas with this segment's size reserved in one SQLite transaction, and a 1 GB free-space floor. Only then does the
// route read the body (at most what it declared), and finish() types it from its bytes and stores it under a random name:
// nothing from the request ever becomes part of a path.
import { mkdirSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { MAX_NAME, cleanName } from "./calls.js";
import type { CallGame, GameResult, ScreenJoiner, ScreenSummary } from "./call-game.js";
import { GRACE_MS } from "./call-game.js";

export { GRACE_MS };
/** the largest segment: 60 s at 500 kbit/s is about 3.75 MB */
export const MAX_SEGMENT_BYTES = 6 * 1024 * 1024;
export const MAX_ACTIVE_SESSIONS = 4;
export const MAX_SESSIONS = 12;
/** a session with a segment in this long is active */
export const ACTIVE_MS = 3 * 60_000;
export const MAX_SESSION_SEGMENTS = 1_000;
export const MAX_CALL_BYTES = 2 * 1024 ** 3;
export const MAX_STORE_BYTES = 8 * 1024 ** 3;
/** the volume must keep this much free after a segment, whatever the sum says: the database and its WAL live there too */
export const MIN_FREE_BYTES = 1024 ** 3;
export const MAX_SEGMENT_MS = 180_000;
/** footage is deleted this long after the call's notes are filed */
export const KEEP_MS = 30 * 24 * 60 * 60_000;
/** footage of a call that never arrived is deleted this long after its code opened (as the game state is) */
export const RETAIN_MS = 7 * 24 * 60 * 60_000;
/** a half-written upload or a file with no row is deleted when it is this old */
export const PENDING_MS = 60 * 60_000;
/** a segment may start this much before its batch's sentAt, never after */
const WINDOW_MS = 10 * 60_000;
const MAX_CLOCK_OFF_MS = 12 * 60 * 60_000;
/** a segment may start this long after the call's end (the game's clock and the recorder's differ a little) */
const AFTER_END_MS = 5_000;
/** a gap longer than this between a session's segments ends one recording and starts the next in the transcript */
export const GAP_MS = 90_000;

const SESSION_RE = /^[0-9a-f]{32}$/;
const ID_RE = /^[0-9a-f]{32}$/;
const FILE_RE = /^([0-9a-f]{32})\.(webm|mp4)$/;
export const SEGMENT_ID = ID_RE;
type Type = "video/webm" | "video/mp4";
const EXT: Record<Type, string> = { "video/webm": "webm", "video/mp4": "mp4" };

/** WebM (EBML header) or MP4 (`ftyp` at byte 4) by the file's own bytes, never by what the client called it */
export function sniffVideo(b: Uint8Array): Type | null {
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "video/webm";
  if (b.length >= 8 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return "video/mp4";
  return null;
}

export interface Limits {
  callBytes: number;
  storeBytes: number;
  minFree: number;
  /** segments per session */
  perSession: number;
}

export interface CallScreenOptions {
  db: Database.Database;
  /** where the segment files live (`/data/screen`): created when first needed */
  dir: string;
  /** the call codes and the per-client limits (call-game.ts) */
  game: Pick<CallGame, "admit">;
  now?: () => number;
  log: (line: string) => void;
  /** bytes free on the volume (default: statfs of `dir`); tests set it */
  free?: () => number;
  /** the limits above; tests lower them */
  limits?: Partial<Limits>;
}

export interface BeginRequest {
  code: string;
  /** the query string's values */
  query: Record<string, string | undefined>;
  /** the Content-Length header as sent */
  contentLength: string | undefined;
  /** the client's network address, only for the limits and never kept */
  client: string;
}

/** a reservation: the size declared by the request is counted against the quotas until finish() or abort() */
export interface Ticket {
  id: string;
  callId: string;
  session: string;
  declared: number;
  hubTime: number;
  /** the stored segment this one replaces (same call, session and seq): its row and file go when this one is stored */
  replaces: { id: string; file: string } | null;
}

export type BeginResult = { ok: true; ticket: Ticket } | { ok: false; result: GameResult };

const fail = (status: number, error: string, retryAfter?: number): GameResult => ({ status, body: { error }, ...(retryAfter ? { retryAfter } : {}) });

interface Row {
  id: string;
  call_id: string;
  session: string;
  player: string;
  seq: number;
  hub_time: number;
  call_at: number | null;
  dur: number;
  bytes: number;
  type: string;
  state: "pending" | "stored";
  created: number;
  expires: number | null;
}

const fileOf = (r: { id: string; type: string }) => `${r.id}.${EXT[r.type as Type] ?? "webm"}`;

export class CallScreen implements ScreenJoiner {
  private refused = new Map<string, number>();
  private limits: Limits;

  constructor(private o: CallScreenOptions) {
    this.limits = { callBytes: MAX_CALL_BYTES, storeBytes: MAX_STORE_BYTES, minFree: MIN_FREE_BYTES, perSession: MAX_SESSION_SEGMENTS, ...o.limits };
    // one row per segment, from its reservation (`pending`) until it is deleted. `call_at` (ms into the call) is written at the
    // join, because the call's start is only known when the recorder's call arrives; `expires` too (30 days after it)
    o.db.exec(`CREATE TABLE IF NOT EXISTS call_screen (id TEXT PRIMARY KEY, call_id TEXT NOT NULL, session TEXT NOT NULL, player TEXT NOT NULL,
      seq INTEGER NOT NULL, hub_time INTEGER NOT NULL, call_at INTEGER, dur INTEGER NOT NULL, bytes INTEGER NOT NULL, type TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER);
    CREATE INDEX IF NOT EXISTS call_screen_call ON call_screen (call_id, session, seq);
    CREATE TABLE IF NOT EXISTS call_screen_join (call_id TEXT PRIMARY KEY, base INTEGER NOT NULL, length INTEGER NOT NULL, expires INTEGER NOT NULL);`);
  }

  now(): number {
    return (this.o.now ?? Date.now)();
  }

  private refuse(reason: string, r: GameResult): GameResult {
    this.refused.set(reason, (this.refused.get(reason) ?? 0) + 1);
    return r;
  }

  private free(): number {
    if (this.o.free) return this.o.free();
    try {
      mkdirSync(this.o.dir, { recursive: true });
      const s = statfsSync(this.o.dir);
      return s.bavail * s.bsize;
    } catch {
      return 0;
    }
  }

  /**
   * every refusal that can happen before the body is read, then the reservation. `Content-Length` is required (411) and at
   * most 6 MB (413); then the client's bucket (429), the code (404, 410), the query (400), the quotas (507) and the free space
   * (507). The segment's call time is worked out from the moment the headers arrived (now), so a slow body adds no error
   */
  begin(req: BeginRequest): BeginResult {
    const receivedAt = this.now();
    const bad = (r: GameResult): BeginResult => ({ ok: false, result: r });
    const length = req.contentLength?.trim();
    if (length === undefined || !/^\d{1,12}$/.test(length)) return bad(this.refuse("no length", fail(411, "Content-Length is required")));
    const declared = Number(length);
    if (declared > MAX_SEGMENT_BYTES) return bad(this.refuse("too large", fail(413, `a segment is at most ${MAX_SEGMENT_BYTES / 1024 / 1024} MB`)));
    if (declared === 0) return bad(this.refuse("empty", fail(400, "the segment is empty")));
    const a = this.o.game.admit(req.code, req.client, "screen");
    if (!a.ok) return bad(a.result);
    const q = this.query(req.query, receivedAt);
    if (typeof q === "string") return bad(this.refuse("bad query", fail(400, q)));
    const hubTime = Math.round(q.at + (receivedAt - q.sentAt));
    if (a.closedAt !== null && hubTime >= a.closedAt) return bad(this.refuse("closed code", fail(410, "this call has ended")));
    if (this.free() - declared < this.limits.minFree) return bad(this.refuse("no space", fail(507, "the hub's disk is nearly full: screen recording is off for now")));
    const r = this.reserve(a.callId, q, hubTime, declared, receivedAt);
    if (typeof r === "string") return bad(this.refuse(r, fail(507, `screen recording stopped: ${r}`)));
    return { ok: true, ticket: r };
  }

  private query(raw: BeginRequest["query"], now: number): string | { player: string; session: string; seq: number; at: number; dur: number; sentAt: number } {
    const int = (v: string | undefined) => (v !== undefined && /^-?\d{1,16}$/.test(v) ? Number(v) : NaN);
    const session = raw.session ?? "";
    if (!SESSION_RE.test(session)) return "session must be 32 hex characters";
    const seq = int(raw.seq);
    if (!(seq >= 0 && seq <= 999)) return "seq must be 0 to 999";
    const dur = int(raw.dur);
    if (!(dur >= 1 && dur <= MAX_SEGMENT_MS)) return `dur must be 1 to ${MAX_SEGMENT_MS} ms`;
    const at = int(raw.at);
    const sentAt = int(raw.sentAt);
    if (!Number.isFinite(at) || !Number.isFinite(sentAt)) return "at and sentAt must be the game's Date.now() in ms";
    if (Math.abs(now - sentAt) > MAX_CLOCK_OFF_MS) return "the game's clock is more than 12 hours off";
    if (at > sentAt || at < sentAt - WINDOW_MS) return "at must be within 10 minutes before sentAt";
    const player = typeof raw.player === "string" && /[\p{L}\p{N}]/u.test(raw.player) ? cleanName(raw.player, MAX_NAME) : "player";
    return { player, session, seq, at, dur, sentAt };
  }

  /** the quotas and the reservation, in one transaction: two uploads cannot both pass the last room */
  private reserve(callId: string, q: { player: string; session: string; seq: number; dur: number }, hubTime: number, declared: number, now: number): Ticket | string {
    const db = this.o.db;
    return db.transaction((): Ticket | string => {
      // an upload still in flight for the same key is replaced by this one (its own write will find its row gone)
      db.prepare("DELETE FROM call_screen WHERE call_id = ? AND session = ? AND seq = ? AND state = 'pending'").run(callId, q.session, q.seq);
      const same = db.prepare("SELECT id, type FROM call_screen WHERE call_id = ? AND session = ? AND seq = ?").get(callId, q.session, q.seq) as { id: string; type: string } | undefined;
      const skip = same?.id ?? "";
      const n = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).get(...args) as { n: number }).n;
      const mine = n("SELECT COUNT(*) AS n FROM call_screen WHERE call_id = ? AND session = ?", callId, q.session) > 0;
      if (!mine && n("SELECT COUNT(DISTINCT session) AS n FROM call_screen WHERE call_id = ?", callId) >= MAX_SESSIONS) return `this call has ${MAX_SESSIONS} recordings already`;
      const active = n("SELECT COUNT(DISTINCT session) AS n FROM call_screen WHERE call_id = ? AND session != ? AND created > ?", callId, q.session, now - ACTIVE_MS);
      if (active >= MAX_ACTIVE_SESSIONS) return `this call has ${MAX_ACTIVE_SESSIONS} recordings going already`;
      if (n("SELECT COUNT(*) AS n FROM call_screen WHERE call_id = ? AND session = ? AND id != ?", callId, q.session, skip) >= this.limits.perSession) return "this recording has reached its segment limit";
      if (n("SELECT COALESCE(SUM(bytes), 0) AS n FROM call_screen WHERE call_id = ? AND id != ?", callId, skip) + declared > this.limits.callBytes) return "the call's limit was reached";
      if (n("SELECT COALESCE(SUM(bytes), 0) AS n FROM call_screen WHERE id != ?", skip) + declared > this.limits.storeBytes) return "the hub's screen store is full";
      const id = randomBytes(16).toString("hex");
      db.prepare("INSERT INTO call_screen (id, call_id, session, player, seq, hub_time, call_at, dur, bytes, type, state, created, expires) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, '', 'pending', ?, NULL)").run(
        id, callId, q.session, q.player, q.seq, hubTime, q.dur, declared, now,
      );
      return { id, callId, session: q.session, declared, hubTime, replaces: same ? { id: same.id, file: fileOf(same) } : null };
    })();
  }

  /** the upload failed or was refused after begin: its reservation is released */
  abort(t: Ticket): void {
    this.o.db.prepare("DELETE FROM call_screen WHERE id = ? AND state = 'pending'").run(t.id);
  }

  /** the body is read (at most what begin reserved): type it from its bytes and store it, or refuse and release */
  finish(t: Ticket, bytes: Uint8Array): GameResult {
    const gone = (r: GameResult) => {
      this.abort(t);
      return r;
    };
    if (!bytes.length) return gone(this.refuse("empty", fail(400, "the segment is empty")));
    if (bytes.length > t.declared) return gone(this.refuse("past length", fail(413, "the body is longer than its Content-Length")));
    const type = sniffVideo(bytes);
    if (!type) return gone(this.refuse("bad type", fail(400, "only WebM or MP4 video can be uploaded")));
    const file = `${t.id}.${EXT[type]}`;
    try {
      mkdirSync(this.o.dir, { recursive: true });
      writeFileSync(join(this.o.dir, file), bytes, { flag: "wx" });
    } catch (e) {
      this.o.log(`calls: writing a screen segment failed: ${e instanceof Error ? e.message : String(e)}`);
      return gone(fail(500, "the hub could not store the segment"));
    }
    const db = this.o.db;
    const done = db.transaction((): boolean => {
      const r = db.prepare("UPDATE call_screen SET state = 'stored', bytes = ?, type = ? WHERE id = ? AND state = 'pending'").run(bytes.length, type, t.id);
      if (r.changes !== 1) return false;
      // a call that was joined already (a segment in the grace after the join) gets its place on the call's clock now
      const j = db.prepare("SELECT base, length, expires FROM call_screen_join WHERE call_id = ?").get(t.callId) as { base: number; length: number; expires: number } | undefined;
      if (j) db.prepare("UPDATE call_screen SET call_at = ?, expires = ? WHERE id = ?").run(t.hubTime - j.base, j.expires, t.id);
      return true;
    })();
    if (!done) {
      this.unlink(file);
      return this.refuse("replaced", fail(409, "a newer upload replaced this one"));
    }
    if (t.replaces) {
      this.o.db.prepare("DELETE FROM call_screen WHERE id = ?").run(t.replaces.id);
      this.unlink(t.replaces.file);
    }
    this.o.log(`calls: stored a screen segment of call ${t.callId} (session ${t.session.slice(0, 4)}, ${bytes.length} bytes)`);
    return { status: 200, body: { ok: true } };
  }

  // ---- the join --------------------------------------------------------------------------------------------------------

  /**
   * the call has arrived (call-game.ts takeFor): `base` is the hub time the call began at (its startedAt on the recorder's clock,
   * corrected by the recorder's skew). Each stored segment gets its place on the call's clock and its 30-day expiry (the
   * expiry is fixed by the first join, so a retry changes nothing); one that ends before the call began or starts more than 5 s
   * after it ended is deleted, row and file. Answers the "recording" and "stopped" events the transcript prints, per session
   */
  join(callId: string, base: number, lengthMs: number): { player: string; start: number; kind: "recording" | "stopped" }[] {
    const db = this.o.db;
    const now = this.now();
    const doomed: string[] = [];
    db.transaction(() => {
      const had = db.prepare("SELECT expires FROM call_screen_join WHERE call_id = ?").get(callId) as { expires: number } | undefined;
      const expires = had?.expires ?? now + KEEP_MS;
      db.prepare("INSERT OR REPLACE INTO call_screen_join (call_id, base, length, expires) VALUES (?, ?, ?, ?)").run(callId, base, lengthMs, expires);
      for (const r of db.prepare("SELECT * FROM call_screen WHERE call_id = ? AND state = 'stored'").all(callId) as Row[]) {
        const at = r.hub_time - base;
        if (at + r.dur < 0 || at > lengthMs + AFTER_END_MS) {
          db.prepare("DELETE FROM call_screen WHERE id = ?").run(r.id);
          doomed.push(fileOf(r));
        } else db.prepare("UPDATE call_screen SET call_at = ?, expires = ? WHERE id = ?").run(at, expires, r.id);
      }
    })();
    for (const f of doomed) this.unlink(f);
    if (doomed.length) this.o.log(`calls: deleted ${doomed.length} screen segment${doomed.length === 1 ? "" : "s"} of call ${callId} that were outside the call`);
    const events: { player: string; start: number; kind: "recording" | "stopped" }[] = [];
    const clamp = (ms: number) => Math.min(lengthMs + AFTER_END_MS, Math.max(0, ms));
    for (const s of this.sessions(callId)) {
      let run: { start: number; end: number } | null = null;
      const stop = () => {
        if (run) events.push({ player: s.label, start: clamp(run.end), kind: "stopped" });
      };
      for (const seg of s.segments) {
        if (run && seg.at - run.end <= GAP_MS) run.end = Math.max(run.end, seg.at + seg.dur);
        else {
          stop();
          run = { start: seg.at, end: seg.at + seg.dur };
          events.push({ player: s.label, start: clamp(seg.at), kind: "recording" });
        }
      }
      stop();
    }
    return events;
  }

  /** the call's joined sessions, each with its segments in time order; the label is the name and the session's first 4 characters */
  private sessions(callId: string): { session: string; label: string; segments: { at: number; dur: number }[] }[] {
    const rows = this.o.db.prepare("SELECT session, player, call_at, dur FROM call_screen WHERE call_id = ? AND state = 'stored' AND call_at IS NOT NULL ORDER BY call_at, seq").all(callId) as Pick<Row, "session" | "player" | "call_at" | "dur">[];
    const by = new Map<string, { session: string; label: string; segments: { at: number; dur: number }[] }>();
    for (const r of rows) {
      const s = by.get(r.session) ?? { session: r.session, label: `${r.player}·${r.session.slice(0, 4)}`, segments: [] };
      s.segments.push({ at: r.call_at!, dur: r.dur });
      by.set(r.session, s);
    }
    return [...by.values()];
  }

  /** the call's sessions for the notes issue's Screen recordings section: name, span on the call's clock, and when it is deleted */
  summary(callId: string): ScreenSummary | null {
    const j = this.o.db.prepare("SELECT length, expires FROM call_screen_join WHERE call_id = ?").get(callId) as { length: number; expires: number } | undefined;
    if (!j) return null;
    const sessions = this.sessions(callId).map((s) => ({
      player: s.label,
      session: s.session,
      start: Math.max(0, Math.min(...s.segments.map((x) => x.at))),
      end: Math.min(j.length + AFTER_END_MS, Math.max(...s.segments.map((x) => x.at + x.dur))),
    }));
    return sessions.length ? { sessions: sessions.sort((a, b) => a.start - b.start), keptUntil: j.expires } : null;
  }

  /** (the sweep: written with its tests) */
  sweep(): void {}

  private unlink(file: string): void {
    if (!FILE_RE.test(file)) return;
    try {
      unlinkSync(join(this.o.dir, file));
    } catch {
      // already gone
    }
  }
}
