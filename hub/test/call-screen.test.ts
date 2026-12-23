import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CallGame } from "../src/server/call-game.js";
import { CallScreen, GRACE_MS, KEEP_MS, MAX_SEGMENT_BYTES, parseTime, type BeginRequest } from "../src/server/call-screen.js";
import { CallNotes } from "../src/server/calls.js";
import { createApp, type StoreView } from "../src/server/app.js";
import { signSession } from "../src/server/auth.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { VoiceHub } from "../src/server/voice.js";

const NOTES = "studio/hive-config";
const T0 = Date.parse("2026-12-11T20:00:00Z");
const MIN = 60_000;
const SEC = 1000;
const MB = 1024 * 1024;
const GB = 1024 * MB;
const TOKENS: Record<string, string> = { gho_a: "austin-gh", gho_b: "bella-gh", gho_out: "stranger" };
const S1 = "a3f9".padEnd(32, "0");
const S2 = "b4e8".padEnd(32, "1");

const config: HubConfig = { hiveName: "h", studioName: "s", projects: [] };
const env: HubEnv = { port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "c", githubClientSecret: "s", sessionSecret: "k", devUser: null, production: true, voiceToken: null, discordToken: null, discordGuildId: null };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** a file that starts like WebM (EBML header) and is `n` bytes long */
const webm = (n = 100, fill = 7) => Uint8Array.from({ length: n }, (_, i) => (i < 4 ? [0x1a, 0x45, 0xdf, 0xa3][i]! : (fill + i) % 256));
/** a file that starts like MP4 (`ftyp` at byte 4) */
const mp4 = (n = 100) => Uint8Array.from({ length: n }, (_, i) => (i === 4 ? 0x66 : i === 5 ? 0x74 : i === 6 ? 0x79 : i === 7 ? 0x70 : i % 256));
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function setup(o: { callsOff?: boolean; free?: () => number; limits?: ConstructorParameters<typeof CallScreen>[0]["limits"] } = {}) {
  const clock = { now: T0 };
  const logs: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "call-screen-"));
  dirs.push(dir);
  const files = join(dir, "screen");
  const db = new HubDb(":memory:").raw;
  const game = new CallGame({ db, projects: () => [{ id: "match3" }], now: () => clock.now, log: (l) => logs.push(l) });
  const screen = new CallScreen({ db, dir: files, game, now: () => clock.now, log: (l) => logs.push(l), ...(o.free ? { free: o.free } : {}), ...(o.limits ? { limits: o.limits } : {}) });
  game.attachScreen(screen);
  const notes = new CallNotes({
    repo: o.callsOff ? null : NOTES,
    tab: "studio",
    verify: async (t) => TOKENS[t] ?? null,
    isMember: async (l) => ({ ok: true, value: l !== "stranger" }),
    projects: () => [],
    github: {} as never,
    summarize: async () => "",
    db,
    game,
    now: () => clock.now,
    log: (l) => logs.push(l),
  });
  const app = createApp({
    config,
    env,
    store: { allowedHandles: () => new Set(["austin-gh"]) } as unknown as StoreView,
    voice: new VoiceHub({ chat: new HubDb(":memory:").chat, token: null, weekly: () => new Map(), context: () => { throw new Error("none"); } }),
    calls: notes,
    callGame: game,
    callScreen: screen,
  });
  const live = (id: string, token = "gho_a") =>
    app.request("/calls/live", { method: "POST", body: JSON.stringify({ id, clientNow: clock.now }), headers: { "Content-Type": "application/json", Authorization: `GitHub ${token}` } });
  const open = async (id = "call-1") => ((await (await live(id)).json()) as { code: string }).code;
  const close = (id: string, token = "gho_a") => app.request(`/calls/live/${id}/close`, { method: "POST", headers: { Authorization: `GitHub ${token}` } });
  /** the query of a one-minute segment that ended just now, on a game clock that agrees with the hub's */
  const query = (extra: Record<string, string> = {}): Record<string, string> => ({ player: "Tester", session: S1, seq: "0", at: String(clock.now - MIN), dur: "60000", sentAt: String(clock.now), ...extra });
  const begin = (code: string, o2: Partial<BeginRequest> = {}) =>
    screen.begin({ code, query: query(), contentLength: String(100), client: "1.1.1.1", ...o2 });
  /** upload through begin and finish; the clock moves 20 s first so the per-IP bucket never gets in the way */
  const put = (code: string, extra: Record<string, string> = {}, bytes: Uint8Array = webm(), client = "1.1.1.1") => {
    clock.now += 20 * SEC;
    const b = screen.begin({ code, query: query({ at: String(clock.now - MIN), sentAt: String(clock.now), ...extra }), contentLength: String(bytes.length), client });
    return b.ok ? screen.finish(b.ticket, bytes) : b.result;
  };
  const upload = (code: string, q: Record<string, string>, body: BodyInit | null, headers: Record<string, string> = {}, ip = "1.1.1.1") => {
    const url = `/calls/screen/${code}?${new URLSearchParams(q)}`;
    const length = body instanceof Uint8Array ? { "Content-Length": String(body.length) } : {};
    return app.request(url, { method: "POST", body, headers: { "fly-client-ip": ip, "Content-Type": "video/webm", ...length, ...headers }, ...(body instanceof ReadableStream ? { duplex: "half" } : {}) } as RequestInit);
  };
  const rows = () => db.prepare("SELECT * FROM call_screen ORDER BY created, seq").all() as { id: string; call_id: string; session: string; player: string; seq: number; hub_time: number; call_at: number | null; dur: number; bytes: number; type: string; state: string; created: number; expires: number | null }[];
  const stored = () => (existsSync(files) ? readdirSync(files).sort() : []);
  const cookie = (login: string) => ({ Cookie: `hub_session=${signSession(login, env.sessionSecret)}` });
  return { clock, logs, db, game, screen, notes, app, live, open, close, query, begin, put, upload, rows, stored, files, cookie };
}

describe("storing a segment (#536, V-S1)", () => {
  it("keeps a WebM segment under a random server-made name and a stored row", async () => {
    const s = setup();
    const code = await s.open();
    const r = s.put(code, { player: "../../etc/passwd" });
    expect(r).toEqual({ status: 200, body: { ok: true } });
    const [row] = s.rows();
    expect(row).toMatchObject({ call_id: "call-1", session: S1, seq: 0, dur: 60_000, bytes: 100, type: "video/webm", state: "stored" });
    expect(s.stored()).toEqual([`${row!.id}.webm`]);
    expect(row!.id).toMatch(/^[0-9a-f]{32}$/);
    expect(readFileSync(join(s.files, `${row!.id}.webm`))).toEqual(Buffer.from(webm()));
  });

  it("types the file from its bytes: WebM or MP4, and a PNG renamed .webm is refused with nothing kept", async () => {
    const s = setup();
    const code = await s.open();
    expect(s.put(code, { seq: "0" }, mp4()).status).toBe(200);
    expect(s.rows()[0]!.type).toBe("video/mp4");
    expect(s.stored()[0]).toMatch(/\.mp4$/);
    expect(s.put(code, { seq: "1" }, PNG).status).toBe(400);
    expect(s.put(code, { seq: "2" }, new Uint8Array(0)).status).toBe(400);
    expect(s.rows().map((r) => r.seq)).toEqual([0]);
    expect(s.stored()).toHaveLength(1);
  });

  it("stores the hub time of the segment's start: at moved by how far the game's clock is off", async () => {
    const s = setup();
    const code = await s.open();
    // the game's clock is 3 hours behind the hub's
    s.clock.now += 20 * SEC;
    const gameNow = s.clock.now - 3 * 60 * MIN;
    const b = s.screen.begin({ code, query: s.query({ at: String(gameNow - 90 * SEC), sentAt: String(gameNow) }), contentLength: "100", client: "1.1.1.1" });
    if (!b.ok) throw new Error(JSON.stringify(b.result));
    s.clock.now += 30 * SEC; // a slow body: the clock moves while it is read
    s.screen.finish(b.ticket, webm());
    expect(s.rows()[0]!.hub_time).toBe(s.clock.now - 30 * SEC - 90 * SEC);
  });

  it("refuses a bad query with 400, after the code is known", async () => {
    const s = setup();
    const code = await s.open();
    const bad = (make: (now: number) => Record<string, string | undefined>) => {
      s.clock.now += 20 * SEC;
      const q = { ...s.query({ at: String(s.clock.now - MIN), sentAt: String(s.clock.now) }), ...make(s.clock.now) } as Record<string, string | undefined>;
      return s.screen.begin({ code, query: q, contentLength: "100", client: "1.1.1.1" });
    };
    const cases: ((now: number) => Record<string, string | undefined>)[] = [
      () => ({ session: "xyz" }),
      () => ({ session: undefined }),
      () => ({ seq: "1000" }),
      () => ({ seq: "-1" }),
      () => ({ seq: "1.5" }),
      () => ({ dur: "0" }),
      () => ({ dur: "180001" }),
      () => ({ at: "soon" }),
      (now) => ({ sentAt: String(now - 13 * 60 * MIN), at: String(now - 13 * 60 * MIN - SEC) }),
      (now) => ({ at: String(now - 11 * MIN) }),
      (now) => ({ at: String(now + 5 * SEC) }),
    ];
    for (const [i, make] of cases.entries()) {
      const r = bad(make);
      expect(r.ok, `case ${i}`).toBe(false);
      if (!r.ok) expect(r.result.status, `case ${i}`).toBe(400);
    }
    expect(s.rows()).toHaveLength(0);
    // a name is only a label: cleaned, and "player" when it has no letter or digit
    expect(s.put(code, { player: "<b>Zed</b>" }).status).toBe(200);
    expect(s.put(code, { seq: "1", player: "???" }).status).toBe(200);
    expect(s.rows().map((r) => r.player)).toEqual(["bZedb", "player"]);
  });
});

describe("quotas are reserved before the body is read (#536, V-S1)", () => {
  it("refuses a 5th active session with 507, but a reload after an idle one is fine", async () => {
    const s = setup();
    const code = await s.open();
    const sessions = ["1", "2", "3", "4", "5"].map((c) => c.repeat(32));
    for (const id of sessions.slice(0, 4)) expect(s.put(code, { session: id }).status).toBe(200);
    expect(s.put(code, { session: sessions[4]! }).status).toBe(507);
    // an active session may go on
    expect(s.put(code, { session: sessions[0]!, seq: "1" }).status).toBe(200);
    // the four go idle (3 minutes without a segment): a new session (a reload) is taken
    s.clock.now += 4 * MIN;
    expect(s.put(code, { session: sessions[4]! }).status).toBe(200);
  });

  it("allows 12 sessions in all, and 1,000 segments per session", async () => {
    const s = setup({ limits: { perSession: 3 } });
    const code = await s.open();
    for (let i = 0; i < 12; i++) {
      s.clock.now += 4 * MIN;
      expect(s.put(code, { session: i.toString(16).padStart(32, "a") }).status).toBe(200);
    }
    s.clock.now += 4 * MIN;
    expect(s.put(code, { session: "f".repeat(32) }).status).toBe(507);
    const one = "c".repeat(32);
    const t = setup({ limits: { perSession: 3 } });
    const c2 = await t.open();
    for (const seq of ["0", "1", "2"]) expect(t.put(c2, { session: one, seq }).status).toBe(200);
    expect(t.put(c2, { session: one, seq: "3" }).status).toBe(507);
    // the same key again is a replacement, not a 4th segment
    expect(t.put(c2, { session: one, seq: "2" }).status).toBe(200);
  });

  it("limits a call to 2 GB and the store to 8 GB, counting the declared size of an upload still in flight", async () => {
    const s = setup();
    const code = await s.open();
    // 341 segments of 6 MB are 2046 MB; the 342nd would make 2052 MB, over 2 GB (2048 MB)
    let accepted = 0;
    for (let i = 0; i < 400; i++) {
      s.clock.now += 20 * SEC;
      const sess = String((i % 4) + 1).repeat(32);
      const b = s.screen.begin({ code, query: s.query({ session: sess, seq: String(Math.floor(i / 4)), at: String(s.clock.now - MIN), sentAt: String(s.clock.now) }), contentLength: String(MAX_SEGMENT_BYTES), client: "1.1.1.1" });
      if (!b.ok) {
        expect(b.result.status).toBe(507);
        break;
      }
      accepted++;
    }
    expect(accepted).toBe(Math.floor((2 * GB) / MAX_SEGMENT_BYTES));
    const t = setup({ limits: { storeBytes: 1000 } });
    const c2 = await t.open();
    expect(t.put(c2, { seq: "0" }, webm(600)).status).toBe(200);
    expect(t.put(c2, { seq: "1" }, webm(500)).status).toBe(507);
    expect(t.put(c2, { seq: "1" }, webm(400)).status).toBe(200);
  });

  it("answers 507 under 1 GB of free space, counting this segment, and stores nothing", async () => {
    let free = 5 * GB;
    const s = setup({ free: () => free });
    const code = await s.open();
    expect(s.put(code, { seq: "0" }).status).toBe(200);
    free = GB + 150;
    expect(s.put(code, { seq: "1" }, webm(100)).status).toBe(200);
    free = GB + 50;
    expect(s.put(code, { seq: "2" }, webm(100)).status).toBe(507);
    free = GB - 1;
    expect(s.put(code, { seq: "3" }).status).toBe(507);
    expect(s.rows().map((r) => r.seq)).toEqual([0, 1]);
  });

  it("lets two uploads race for the last room: only one reservation passes, and a failed write releases it", async () => {
    const s = setup({ limits: { callBytes: 1000 } });
    const code = await s.open();
    s.clock.now += 20 * SEC;
    const q = (seq: string) => s.query({ seq, at: String(s.clock.now - MIN), sentAt: String(s.clock.now) });
    const first = s.screen.begin({ code, query: q("0"), contentLength: "600", client: "1.1.1.1" });
    const second = s.screen.begin({ code, query: q("1"), contentLength: "600", client: "2.2.2.2" });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (first.ok) s.screen.abort(first.ticket);
    const third = s.screen.begin({ code, query: q("1"), contentLength: "600", client: "3.3.3.3" });
    expect(third.ok).toBe(true);
    expect(s.rows().map((r) => [r.seq, r.state])).toEqual([[1, "pending"]]);
  });

  it("replaces a retry of the same (session, seq), releases the old size, and never touches another session's footage", async () => {
    const s = setup({ limits: { callBytes: 1000 } });
    const code = await s.open();
    expect(s.put(code, { session: S1, seq: "0" }, webm(700)).status).toBe(200);
    const oldFile = s.stored()[0]!;
    expect(s.put(code, { session: S1, seq: "0" }, webm(800, 9)).status).toBe(200);
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0]!.bytes).toBe(800);
    expect(s.stored()).toHaveLength(1);
    expect(s.stored()[0]).not.toBe(oldFile);
    // another tester with the same name and the same seq is a separate segment
    expect(s.put(code, { session: S2, seq: "0" }, webm(100)).status).toBe(200);
    expect(s.rows().map((r) => [r.session, r.seq, r.bytes])).toEqual([[S1, 0, 800], [S2, 0, 100]]);
    expect(s.stored()).toHaveLength(2);
  });

  it("keeps the old segment when a retry of its key fails", async () => {
    const s = setup();
    const code = await s.open();
    expect(s.put(code, { seq: "0" }, webm(100)).status).toBe(200);
    expect(s.put(code, { seq: "0" }, PNG).status).toBe(400);
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0]!.state).toBe("stored");
    expect(s.stored()).toHaveLength(1);
  });
});

describe("a refused retry (#536 part II)", () => {
  it("leaves the upload already in flight for that segment alone", async () => {
    const s = setup({ limits: { callBytes: 1000 } });
    const code = await s.open();
    const first = s.begin(code, { contentLength: "500" });
    expect(first.ok).toBe(true);
    // the same (call, session, seq) again, now too large for the call's limit: refused, and the first upload is not cancelled
    const retry = s.begin(code, { contentLength: "2000", client: "2.2.2.2" });
    expect(retry.ok).toBe(false);
    if (retry.ok) return;
    expect(retry.result.status).toBe(507);
    expect(s.rows().map((r) => r.state)).toEqual(["pending"]);
    if (first.ok) expect(s.screen.finish(first.ticket, webm(500)).status).toBe(200);
    expect(s.rows().map((r) => r.state)).toEqual(["stored"]);
  });
});

describe("POST /calls/screen/:code (#536, V-S1)", () => {
  it("answers the CORS preflight and every answer with CORS and Retry-After exposed", async () => {
    const s = setup();
    const pre = await s.app.request("/calls/screen/ZZZZZZ", { method: "OPTIONS", headers: { Origin: "https://x.itch.zone", "Access-Control-Request-Method": "POST" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-headers")).toContain("Content-Type");
    expect(pre.headers.get("access-control-expose-headers")).toBe("Retry-After");
    const code = await s.open();
    const ok = await s.upload(code, s.query(), webm());
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(ok.headers.get("access-control-allow-origin")).toBe("*");
    expect(ok.headers.get("access-control-expose-headers")).toBe("Retry-After");
    const miss = await s.upload("ZZZZZZ", s.query(), webm());
    expect(miss.status).toBe(404);
    expect(miss.headers.get("access-control-expose-headers")).toBe("Retry-After");
  });

  it("exposes Retry-After on the game route's answers too (ADV-5)", async () => {
    const s = setup();
    const code = await s.open();
    const post = (ip: string) => s.app.request(`/calls/game/${code}`, { method: "POST", body: "{}", headers: { "fly-client-ip": ip, "Content-Type": "application/json" } });
    expect((await post("1.1.1.1")).headers.get("access-control-expose-headers")).toBe("Retry-After");
    let last: Response | undefined;
    for (let i = 0; i < 8; i++) last = await post("2.2.2.2");
    expect(last!.status).toBe(429);
    expect(last!.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(last!.headers.get("access-control-expose-headers")).toBe("Retry-After");
  });

  it("is 404 when calls are off", async () => {
    const s = setup({ callsOff: true });
    expect((await s.upload("ABCDEF", s.query(), webm())).status).toBe(404);
  });

  /** a body that records whether anything read it */
  const spy = (bytes: Uint8Array) => {
    const state = { pulled: 0 };
    // highWaterMark 0: nothing is pulled until a reader asks
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          state.pulled++;
          c.enqueue(bytes);
          c.close();
        },
      },
      { highWaterMark: 0 },
    );
    return { state, stream };
  };

  it("refuses without reading the body: no Content-Length is 411, over 6 MB is 413", async () => {
    const s = setup();
    const code = await s.open();
    const none = spy(webm());
    const a = await s.upload(code, s.query(), none.stream);
    expect(a.status).toBe(411);
    expect(none.state.pulled).toBe(0);
    const big = spy(webm());
    const b = await s.upload(code, s.query(), big.stream, { "Content-Length": String(MAX_SEGMENT_BYTES + 1) });
    expect(b.status).toBe(413);
    expect(big.state.pulled).toBe(0);
    expect(b.headers.get("access-control-allow-origin")).toBe("*");
    expect(MAX_SEGMENT_BYTES).toBe(6 * 1024 * 1024);
  });

  it("answers 404, 410 and 429 and the quota 507 before the body is read", async () => {
    const s = setup({ limits: { callBytes: 150 } });
    const code = await s.open();
    const miss = spy(webm());
    expect((await s.upload("ZZZZZZ", s.query(), miss.stream, { "Content-Length": "100" })).status).toBe(404);
    expect(miss.state.pulled).toBe(0);
    // 507: the call's room is taken by a reservation that is still in flight
    s.clock.now += 20 * SEC;
    const first = s.screen.begin({ code, query: s.query({ seq: "0", at: String(s.clock.now - MIN), sentAt: String(s.clock.now) }), contentLength: "100", client: "9.9.9.9" });
    expect(first.ok).toBe(true);
    const full = spy(webm());
    s.clock.now += 20 * SEC;
    expect((await s.upload(code, s.query({ seq: "1" }), full.stream, { "Content-Length": "100" }, "3.3.3.3")).status).toBe(507);
    expect(full.state.pulled).toBe(0);
    if (first.ok) s.screen.abort(first.ticket);
    // 429: the per-IP bucket (burst 4, one every 20 s) is empty
    const t = setup();
    const c2 = await t.open();
    for (let i = 0; i < 4; i++) expect((await t.upload(c2, t.query({ seq: String(i) }), webm())).status).toBe(200);
    const slow = spy(webm());
    const r = await t.upload(c2, t.query({ seq: "4" }), slow.stream, { "Content-Length": "100" });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("20");
    expect(slow.state.pulled).toBe(0);
    // 410: closed past the grace
    await t.close("call-1");
    t.clock.now += GRACE_MS + SEC;
    const gone = spy(webm());
    expect((await t.upload(c2, t.query({ seq: "5" }), gone.stream, { "Content-Length": "100" }, "5.5.5.5")).status).toBe(410);
    expect(gone.state.pulled).toBe(0);
  });

  it("refuses a body that runs past its Content-Length, and a bad type, and stores neither", async () => {
    const s = setup();
    const code = await s.open();
    const long = await s.upload(code, s.query(), webm(500), { "Content-Length": "100" });
    expect(long.status).toBe(413);
    expect((await s.upload(code, s.query({ seq: "1" }), PNG, {}, "2.2.2.2")).status).toBe(400);
    expect(s.rows()).toHaveLength(0);
    expect(s.stored()).toEqual([]);
  });

  it("counts a wrong code as a miss: 20 of them block the address with a Retry-After", async () => {
    const s = setup();
    for (let i = 0; i < 20; i++) {
      s.clock.now += 20 * SEC;
      expect((await s.upload("ZZZZZZ", s.query(), webm(), {}, "7.7.7.7")).status).toBe(404);
    }
    const blocked = await s.upload("ZZZZZZ", s.query(), webm(), {}, "7.7.7.7");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("takes a segment started before the close for 3 minutes, and 410 for one started after, or later", async () => {
    const s = setup();
    const code = await s.open();
    s.clock.now = T0 + 10 * MIN;
    await s.close("call-1");
    s.clock.now = T0 + 10 * MIN + 30 * SEC;
    // the game's last minute ended just before the stop was seen
    const before = await s.upload(code, s.query({ at: String(T0 + 9 * MIN + 20 * SEC), sentAt: String(s.clock.now) }), webm());
    expect(before.status).toBe(200);
    const after = await s.upload(code, s.query({ seq: "1", at: String(T0 + 10 * MIN + 10 * SEC), sentAt: String(s.clock.now) }), webm(), {}, "2.2.2.2");
    expect(after.status).toBe(410);
    s.clock.now = T0 + 10 * MIN + GRACE_MS + SEC;
    const late = await s.upload(code, s.query({ seq: "2", at: String(T0 + 9 * MIN), sentAt: String(s.clock.now) }), webm(), {}, "3.3.3.3");
    expect(late.status).toBe(410);
    expect(s.rows()).toHaveLength(1);
  });

  it("gives no grace to a code that ran out at 4 hours", async () => {
    const s = setup();
    const code = await s.open();
    s.clock.now = T0 + 4 * 60 * MIN + 10 * SEC;
    expect((await s.upload(code, s.query({ at: String(s.clock.now - 30 * SEC) }), webm())).status).toBe(410);
  });

  it("never lets a request value reach a path: the directory holds only server-made names", async () => {
    const s = setup();
    const code = await s.open();
    await s.upload(code, s.query({ player: "../../../evil", session: S1 }), webm());
    const files = readdirSync(s.files);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{32}\.webm$/);
    expect(existsSync(join(s.files, "..", "evil"))).toBe(false);
  });
});

// ---- watching, serving and deleting (#536 part II, V-S3) --------------------------------------------------------------------

describe("the member-only routes (#536 part II, V-S3)", () => {
  const SIZE = 2000;
  /** a segment that started at `start` (ms into a call that began at T0), sent when it ended; the bytes tell the segments apart */
  const record = (s: ReturnType<typeof setup>, code: string, o: { session: string; player?: string; seq: number; start: number; dur: number }) => {
    s.clock.now = Math.max(s.clock.now, T0 + o.start + o.dur);
    const b = s.screen.begin({ code, query: { player: o.player ?? "Tester", session: o.session, seq: String(o.seq), at: String(T0 + o.start), dur: String(o.dur), sentAt: String(s.clock.now) }, contentLength: String(SIZE), client: `ip-${o.session.slice(0, 2)}-${o.seq}` });
    if (!b.ok) throw new Error(JSON.stringify(b.result));
    expect(s.screen.finish(b.ticket, webm(SIZE, o.seq * 10)).status).toBe(200);
    return (s.rows().find((r) => r.session === o.session && r.seq === o.seq)!).id;
  };
  /** Tester: 0:00-1:00, 1:00-2:00, then 5:00-5:30 (a gap), and Zed 75:10-76:10 */
  const recorded = async () => {
    const s = setup();
    const code = await s.open();
    const ids = [
      record(s, code, { session: S1, seq: 0, start: 0, dur: 60_000 }),
      record(s, code, { session: S1, seq: 1, start: 60_000, dur: 60_000 }),
      record(s, code, { session: S1, seq: 2, start: 300_000, dur: 30_000 }),
      record(s, code, { session: S2, player: "O'Neil <b>", seq: 0, start: 4_510_000, dur: 60_000 }),
    ];
    s.game.takeFor("call-1", "austin-gh", T0, T0 + 90 * MIN);
    return { s, code, ids };
  };
  const get = (s: ReturnType<typeof setup>, path: string, headers: Record<string, string> = s.cookie("austin-gh")) => s.app.request(path, { headers });
  const watch = (s: ReturnType<typeof setup>, session: string, t: string) => get(s, `/api/calls/call-1/screen?session=${session}&t=${t}`);

  it("answers 401 to a signed-out request and to a non-member, on all four routes", async () => {
    const { s, ids } = await recorded();
    const paths = [`/api/calls/screen/${ids[0]}`, `/api/calls/call-1/screen?session=${S1}&t=00:10`, "/api/calls/call-1/screen/manage"];
    for (const path of paths) {
      expect((await s.app.request(path)).status, path).toBe(401);
      expect((await s.app.request(path, { headers: s.cookie("mallory") })).status, path).toBe(401);
    }
    const del = (headers: Record<string, string>) => s.app.request("/api/calls/call-1/screen/delete", { method: "POST", body: JSON.stringify({ session: S1 }), headers: { "Content-Type": "application/json", ...headers } });
    expect((await del({})).status).toBe(401);
    expect((await del(s.cookie("mallory"))).status).toBe(401);
    expect(s.rows()).toHaveLength(4);
  });

  it("reads t as h:mm:ss, mm:ss (minutes past 59) or seconds", () => {
    expect(parseTime("00:42")).toBe(42_000);
    expect(parseTime("1:05:30")).toBe(3_930_000);
    expect(parseTime("75:10")).toBe(4_510_000);
    expect(parseTime("65")).toBe(65_000);
    expect(parseTime("42.5")).toBe(42_500);
    for (const bad of ["", "x", "1:2:3:4", "-5", "1:-2", "12:60", "1e3", "0x10", "::"]) expect(parseTime(bad), bad).toBeNull();
  });

  it("sends a t inside a segment to that segment at the offset into it", async () => {
    const { s, ids } = await recorded();
    const r = await watch(s, S1, "00:30");
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(`/api/calls/screen/${ids[0]}#t=30`);
    expect((await watch(s, S1, "01:15")).headers.get("location")).toBe(`/api/calls/screen/${ids[1]}#t=15`);
    // a segment owns its start and not its end
    expect((await watch(s, S1, "01:00")).headers.get("location")).toBe(`/api/calls/screen/${ids[1]}#t=0`);
    // minutes may pass 59, and h:mm:ss reads the same; seconds too
    expect((await watch(s, S2, "75:10")).headers.get("location")).toBe(`/api/calls/screen/${ids[3]}#t=0`);
    expect((await watch(s, S2, "1:15:30")).headers.get("location")).toBe(`/api/calls/screen/${ids[3]}#t=20`);
    expect((await watch(s, S1, "310")).headers.get("location")).toBe(`/api/calls/screen/${ids[2]}#t=10`);
  });

  it("sends a t in a gap to the start of the next segment, and 404 past the last one", async () => {
    const { s, ids } = await recorded();
    expect((await watch(s, S1, "03:00")).headers.get("location")).toBe(`/api/calls/screen/${ids[2]}#t=0`);
    expect((await watch(s, S1, "06:00")).status).toBe(404);
    expect((await watch(s, "9".repeat(32), "00:10")).status).toBe(404);
    expect((await get(s, `/api/calls/other/screen?session=${S1}&t=00:10`)).status).toBe(404);
  });

  it("refuses a missing or bad session or t with 400", async () => {
    const { s } = await recorded();
    expect((await get(s, "/api/calls/call-1/screen?t=00:10")).status).toBe(400);
    expect((await get(s, `/api/calls/call-1/screen?session=nope&t=00:10`)).status).toBe(400);
    expect((await get(s, `/api/calls/call-1/screen?session=${S1}`)).status).toBe(400);
    expect((await get(s, `/api/calls/call-1/screen?session=${S1}&t=soon`)).status).toBe(400);
  });

  it("serves the file with the stored type, sandbox, nosniff and private caching", async () => {
    const { s, ids } = await recorded();
    const r = await get(s, `/api/calls/screen/${ids[1]}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("video/webm");
    expect(r.headers.get("content-security-policy")).toBe("sandbox");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toBe("private");
    expect(r.headers.get("accept-ranges")).toBe("bytes");
    expect(r.headers.get("content-length")).toBe(String(SIZE));
    expect(Buffer.from(await r.arrayBuffer())).toEqual(Buffer.from(webm(SIZE, 10)));
  });

  it("serves a byte range with 206 and the right bytes and Content-Range", async () => {
    const { s, ids } = await recorded();
    const whole = Buffer.from(webm(SIZE, 10));
    const range = (h: string) => get(s, `/api/calls/screen/${ids[1]}`, { ...s.cookie("austin-gh"), Range: h });
    const from = await range("bytes=1000-");
    expect(from.status).toBe(206);
    expect(from.headers.get("content-range")).toBe(`bytes 1000-${SIZE - 1}/${SIZE}`);
    expect(from.headers.get("content-length")).toBe("1000");
    expect(Buffer.from(await from.arrayBuffer())).toEqual(whole.subarray(1000));
    const mid = await range("bytes=10-19");
    expect(mid.headers.get("content-range")).toBe(`bytes 10-19/${SIZE}`);
    expect(Buffer.from(await mid.arrayBuffer())).toEqual(whole.subarray(10, 20));
    const tail = await range("bytes=-50");
    expect(tail.status).toBe(206);
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(whole.subarray(SIZE - 50));
    const past = await range("bytes=1990-99999");
    expect(past.headers.get("content-range")).toBe(`bytes 1990-${SIZE - 1}/${SIZE}`);
    const none = await range(`bytes=${SIZE}-`);
    expect(none.status).toBe(416);
    expect(none.headers.get("content-range")).toBe(`bytes */${SIZE}`);
    // a header it cannot read is ignored: the whole file
    expect((await range("lines=1-2")).status).toBe(200);
    expect(mid.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("finds a segment after the call's notes row and the call's code are gone: the place on the call's clock is stored with it", async () => {
    const { s, ids } = await recorded();
    s.db.prepare("DELETE FROM call_live").run();
    s.db.exec("DELETE FROM call_game_events");
    expect((await watch(s, S1, "01:15")).headers.get("location")).toBe(`/api/calls/screen/${ids[1]}#t=15`);
  });

  it("answers 404 for an unknown id, a malformed one and an expired one, and an expired one is not found by time either", async () => {
    const { s, ids } = await recorded();
    expect((await get(s, `/api/calls/screen/${"0".repeat(32)}`)).status).toBe(404);
    expect((await get(s, "/api/calls/screen/not-an-id")).status).toBe(404);
    s.clock.now += KEEP_MS - 1;
    expect((await get(s, `/api/calls/screen/${ids[0]}`)).status).toBe(200);
    s.clock.now += 1;
    expect((await get(s, `/api/calls/screen/${ids[0]}`)).status).toBe(404);
    expect((await watch(s, S1, "00:30")).status).toBe(404);
  });

  it("lists the sessions on a manage page, with a Watch link and a Delete button each and one for the whole call", async () => {
    const { s } = await recorded();
    const r = await get(s, "/api/calls/call-1/screen/manage");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await r.text();
    expect(html).toContain("Tester·a3f9");
    expect(html).toContain("[00:00] to [05:30]");
    expect(html).toContain("3 segments");
    expect(html).toContain(`href="/api/calls/call-1/screen?session=${S1}&amp;t=00:00"`);
    expect(html).toContain(`<input type="hidden" name="session" value="${S1}">`);
    expect(html).toContain('action="/api/calls/call-1/screen/delete"');
    // a typed name is escaped
    expect(html).toContain("O&#39;Neil");
    expect(html).not.toContain("<b>");
    expect((html.match(/<form /g) ?? []).length).toBe(3);
    expect((await get(s, "/api/calls/nothing/screen/manage")).status).toBe(404);
  });

  it("deletes one session or the whole call, rows and files together, and frees the store", async () => {
    const { s } = await recorded();
    const del = (body: unknown, cookie = s.cookie("austin-gh")) => s.app.request("/api/calls/call-1/screen/delete", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...cookie } });
    expect((await del({ session: "nope" })).status).toBe(400);
    // a body that says nothing, cannot be read, or mixes both never deletes the whole call
    expect((await del({})).status).toBe(400);
    expect((await s.app.request("/api/calls/call-1/screen/delete", { method: "POST", body: '{"session":"', headers: { "Content-Type": "application/json", ...s.cookie("austin-gh") } })).status).toBe(400);
    expect((await s.app.request("/api/calls/call-1/screen/delete", { method: "POST", headers: s.cookie("austin-gh") })).status).toBe(400);
    expect((await del({ session: S1, all: true })).status).toBe(400);
    expect(s.rows()).toHaveLength(4);
    const one = await del({ session: S1 });
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual({ ok: true, deleted: 3 });
    expect(s.rows().map((r) => r.session)).toEqual([S2]);
    expect(s.stored()).toHaveLength(1);
    expect(s.logs.join("\n")).toContain("austin-gh deleted 3 screen segments of call call-1");
    const all = await del({ all: true });
    expect(await all.json()).toEqual({ ok: true, deleted: 1 });
    expect(s.rows()).toHaveLength(0);
    expect(s.stored()).toEqual([]);
    expect(s.db.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM call_screen").get()).toEqual({ n: 0 });
    expect((await del({ all: true })).status).toBe(404);
  });

  it("keeps a late segment that falls outside the call out of the store (grace after the join)", async () => {
    const { s, code } = await recorded();
    // the call joined with a 90-minute length; this segment started 3 hours into it
    s.clock.now += 20_000;
    const b = s.screen.begin({ code, query: { player: "Tester", session: S1, seq: "9", at: String(s.clock.now - 60_000), dur: "60000", sentAt: String(s.clock.now) }, contentLength: "100", client: "9.9.9.9" });
    expect(b.ok).toBe(true);
    if (b.ok) {
      s.db.prepare("UPDATE call_screen_join SET length = ?").run(1000);
      const r = s.screen.finish(b.ticket, webm(100));
      expect(r.status).toBe(400);
    }
    expect(s.rows().some((x) => x.seq === 9)).toBe(false);
    expect(s.stored()).toHaveLength(4);
  });

  it("a delete during an upload wins: the finished upload is discarded and the footage does not come back", async () => {
    const s = setup();
    const code = await s.open();
    record(s, code, { session: S1, seq: 0, start: 0, dur: 60_000 });
    record(s, code, { session: S1, seq: 1, start: 60_000, dur: 60_000 });
    s.clock.now = T0 + 130_000;
    const b = s.screen.begin({ code, query: { player: "Tester", session: S1, seq: "2", at: String(T0 + 120_000), dur: "10000", sentAt: String(s.clock.now) }, contentLength: "100", client: "mid" });
    expect(b.ok, JSON.stringify(b)).toBe(true);
    expect(s.screen.remove("call-1", S1, "austin-gh")).toBe(2);
    if (b.ok) expect(s.screen.finish(b.ticket, webm(100)).status).toBe(409);
    expect(s.rows()).toHaveLength(0);
    expect(s.stored()).toEqual([]);
  });

  it("deletes from the manage page's form too, and answers it with a page", async () => {
    const { s } = await recorded();
    const r = await s.app.request("/api/calls/call-1/screen/delete", { method: "POST", body: new URLSearchParams({ session: S2 }), headers: { "Content-Type": "application/x-www-form-urlencoded", ...s.cookie("austin-gh") } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(await r.text()).toContain("Deleted 1 segment");
    expect(s.rows().map((x) => x.session)).toEqual([S1, S1, S1]);
  });
});

// ---- a desktop game's recorder (#640) -----------------------------------------------------------------------------------------

describe("a desktop game's segment (#640)", () => {
  // made by game-recorder's own library on macOS (AVFoundation): one second of still colour bars at 320x180, no sound
  const desktop = readFileSync(new URL("./fixtures/screen-desktop.mp4", import.meta.url));

  it("is stored as MP4, joined to the call and served with Range", async () => {
    const s = setup();
    const code = await s.open();
    s.clock.now = T0 + 61 * SEC;
    const posted = await s.upload(code, s.query({ at: String(T0 + 60 * SEC), sentAt: String(s.clock.now), dur: "1000" }), Uint8Array.from(desktop), { "Content-Type": "video/mp4" });
    expect(posted.status).toBe(200);
    expect(s.rows()[0]).toMatchObject({ type: "video/mp4", bytes: desktop.length, state: "stored" });
    expect(s.stored()[0]).toMatch(/^[0-9a-f]{32}\.mp4$/);
    s.game.takeFor("call-1", "austin-gh", T0, T0 + 5 * MIN);
    const cookie = s.cookie("austin-gh");
    const found = await s.app.request(`/api/calls/call-1/screen?session=${S1}&t=1:00`, { headers: cookie });
    const id = s.rows()[0]!.id;
    expect(found.headers.get("location")).toBe(`/api/calls/screen/${id}#t=0`);
    const part = await s.app.request(`/api/calls/screen/${id}`, { headers: { ...cookie, Range: "bytes=0-99" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-type")).toBe("video/mp4");
    expect(part.headers.get("content-range")).toBe(`bytes 0-99/${desktop.length}`);
    expect(Buffer.from(await part.arrayBuffer())).toEqual(desktop.subarray(0, 100));
  });
});

// ---- retention (#536 part II, V-S4) ----------------------------------------------------------------------------------------

describe("the sweep (#536 part II, V-S4)", () => {
  const DAY = 24 * 60 * MIN;
  it("deletes footage 30 days after the call's notes were filed, rows and files together", async () => {
    const s = setup();
    const code = await s.open();
    s.put(code);
    s.game.takeFor("call-1", "austin-gh", T0, T0 + 5 * MIN);
    s.clock.now += 30 * DAY - 1;
    s.screen.sweep();
    expect(s.rows()).toHaveLength(1);
    s.clock.now += 1;
    s.screen.sweep();
    expect(s.rows()).toHaveLength(0);
    expect(s.stored()).toEqual([]);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM call_screen_join").get()).toEqual({ n: 0 });
  });

  it("deletes footage of a call that never filed 7 days after its code opened", async () => {
    const s = setup();
    const code = await s.open();
    s.put(code);
    // the code opened at T0 (the clock moved 20 s for the upload)
    s.clock.now = T0 + 7 * DAY - 1;
    s.screen.sweep();
    expect(s.rows()).toHaveLength(1);
    s.clock.now += 1;
    s.screen.sweep();
    expect(s.rows()).toHaveLength(0);
    expect(s.stored()).toEqual([]);
  });

  it("deletes a pending row and a file with no row once they are an hour old, and not before", async () => {
    const s = setup();
    const code = await s.open();
    const b = s.begin(code);
    expect(b.ok).toBe(true);
    mkdirSync(s.files, { recursive: true });
    const orphan = join(s.files, `${"c".repeat(32)}.webm`);
    writeFileSync(orphan, webm());
    s.clock.now += 59 * MIN;
    s.screen.sweep();
    expect(s.rows()).toHaveLength(1);
    // the orphan's age is its modified time on the real clock: make it old
    const old = new Date(s.clock.now - 2 * 60 * MIN);
    utimesSync(orphan, old, old);
    s.clock.now += 2 * MIN;
    s.screen.sweep();
    expect(s.rows()).toHaveLength(0);
    expect(existsSync(orphan)).toBe(false);
  });

  it("keeps a stored segment's file and ignores names that are not segment files", async () => {
    const s = setup();
    const code = await s.open();
    s.put(code);
    writeFileSync(join(s.files, "notes.txt"), "keep");
    const old = new Date(0);
    utimesSync(join(s.files, "notes.txt"), old, old);
    s.clock.now += 3 * 60 * MIN;
    s.screen.sweep();
    expect(s.rows()).toHaveLength(1);
    expect(s.stored()).toHaveLength(2);
  });

  it("runs from the game state's sweep, which the notes timer calls", async () => {
    const s = setup();
    const code = await s.open();
    s.put(code);
    s.clock.now += 8 * DAY;
    s.game.sweep();
    expect(s.rows()).toHaveLength(0);
  });
});
