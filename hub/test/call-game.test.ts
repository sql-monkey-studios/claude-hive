import { describe, expect, it } from "vitest";
import { CallGame, CODE_ALPHABET, MAX_GAME_BODY_BYTES, type GameLine } from "../src/server/call-game.js";
import { CallNotes, PROMPT_TRANSCRIPT, parseCall, transcriptChunks, type CallReport } from "../src/server/calls.js";
import { createApp, type StoreView } from "../src/server/app.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { VoiceHub } from "../src/server/voice.js";

const NOTES = "studio/hive-config";
const T0 = Date.parse("2026-12-11T20:00:00Z");
const MIN = 60_000;
const SEC = 1000;
const TOKENS: Record<string, string> = { gho_a: "austin-gh", gho_b: "bella-gh", gho_out: "stranger" };
const CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{6}$`);

const config: HubConfig = { hiveName: "h", studioName: "s", projects: [] };
const env: HubEnv = { port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "c", githubClientSecret: "s", sessionSecret: "k", devUser: null, production: true, voiceToken: null, discordToken: null, discordGuildId: null };

function setup(o: { callsOff?: boolean; random?: (max: number) => number; maxClients?: number } = {}) {
  const clock = { now: T0 };
  const logs: string[] = [];
  const db = new HubDb(":memory:").raw;
  const game = new CallGame({ db, projects: () => [{ id: "match3" }], now: () => clock.now, ...(o.random ? { random: o.random } : {}), ...(o.maxClients ? { maxClients: o.maxClients } : {}), log: (l) => logs.push(l) });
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
    store: {} as StoreView,
    voice: new VoiceHub({ chat: new HubDb(":memory:").chat, token: null, weekly: () => new Map(), context: () => { throw new Error("none"); } }),
    calls: notes,
    callGame: game,
  });
  const live = (id: unknown, clientNow: unknown, token?: string) =>
    app.request("/calls/live", { method: "POST", body: JSON.stringify({ id, clientNow }), headers: { "Content-Type": "application/json", ...(token ? { Authorization: `GitHub ${token}` } : {}) } });
  const close = (id: string, token?: string) => app.request(`/calls/live/${id}/close`, { method: "POST", headers: token ? { Authorization: `GitHub ${token}` } : {} });
  const send = (code: string, body: unknown, ip = "1.1.1.1") =>
    app.request(`/calls/game/${code}`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "Content-Type": "application/json", "fly-client-ip": ip } });
  const rows = () => db.prepare("SELECT player, kind, state, hub_time FROM call_game_events ORDER BY id").all() as { player: string; kind: string; state: string; hub_time: number }[];
  /** open a call as austin-gh and return its code */
  const open = async (id = "call-1", clientNow = clock.now) => ((await (await live(id, clientNow, "gho_a")).json()) as { code: string }).code;
  /** a batch at the hub's current time on a game clock that agrees with it */
  const batch = (events: { at: number; kind: string; state?: unknown }[], extra: Record<string, unknown> = {}) => ({
    game: "match3",
    version: "0.9.3",
    player: "Tester",
    sentAt: clock.now,
    events: events.map((e) => ({ state: {}, ...e })),
    ...extra,
  });
  return { clock, logs, db, game, notes, app, live, close, send, rows, open, batch };
}

describe("POST /calls/live and /calls/live/:id/close (#536, V1)", () => {
  it("is 404 when calls are off, and 401, 403 as for /calls", async () => {
    expect((await setup({ callsOff: true }).live("c1", T0, "gho_a")).status).toBe(404);
    const s = setup();
    expect((await s.live("c1", T0)).status).toBe(401);
    expect((await s.live("c1", T0, "nope")).status).toBe(401);
    expect((await s.live("c1", T0, "gho_out")).status).toBe(403);
    expect((await s.close("c1")).status).toBe(401);
    expect((await s.close("c1", "gho_out")).status).toBe(403);
  });

  it("answers a code from the alphabet and the time it stops working, and refuses a bad body", async () => {
    const s = setup();
    const r = await s.live("call-1", T0, "gho_a");
    expect(r.status).toBe(200);
    const b = (await r.json()) as { code: string; expiresAt: number };
    expect(b.code).toMatch(CODE_RE);
    expect(b.expiresAt).toBe(T0 + 4 * 60 * MIN);
    expect(CODE_ALPHABET).toBe("23456789ABCDEFGHJKMNPQRSTUVWXYZ");
    expect((await s.live("../x", T0, "gho_a")).status).toBe(400);
    expect((await s.live("c2", "now", "gho_a")).status).toBe(400);
    expect((await s.live("c2", undefined, "gho_a")).status).toBe(400);
  });

  it("gives the same code to a retry by the same login and 409 to another login", async () => {
    const s = setup();
    const a = (await (await s.live("call-1", T0, "gho_a")).json()) as { code: string };
    s.clock.now += 3000;
    const again = (await (await s.live("call-1", T0 + 3000, "gho_a")).json()) as { code: string };
    expect(again.code).toBe(a.code);
    expect((await s.live("call-1", T0, "gho_b")).status).toBe(409);
  });

  it("stores the skew between the hub's clock and the recorder's", async () => {
    const s = setup();
    await s.live("call-1", T0 + 90_000, "gho_a");
    const row = s.db.prepare("SELECT skew_ms, login FROM call_live WHERE call_id = 'call-1'").get() as { skew_ms: number; login: string };
    expect(row).toEqual({ skew_ms: -90_000, login: "austin-gh" });
  });

  it("keeps a code unique among open calls", async () => {
    const queue = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
    const s = setup({ random: () => queue.shift() ?? 0 });
    expect(await s.open("call-1")).toBe("222222");
    expect(await s.open("call-2")).toBe("222223");
  });

  it("closes idempotently, refuses another login, and the game gets 410 for anything that starts after the close", async () => {
    const s = setup();
    const code = await s.open();
    expect((await s.send(code, s.batch([{ at: T0 - 1000, kind: "scene" }]))).status).toBe(200);
    expect((await s.close("call-1", "gho_b")).status).toBe(403);
    expect((await s.send(code, s.batch([{ at: T0 - 500, kind: "scene" }]), "2.2.2.2")).status).toBe(200);
    expect((await s.close("call-1", "gho_a")).status).toBe(200);
    expect((await s.close("call-1", "gho_a")).status).toBe(200);
    expect((await s.close("nope", "gho_a")).status).toBe(404);
    s.clock.now += 2 * SEC;
    // an event after the close is told the call ended at once; an empty batch has nothing that started before it either
    const gone = await s.send(code, s.batch([{ at: T0 + SEC, kind: "scene" }]), "3.3.3.3");
    expect(gone.status).toBe(410);
    expect((await s.send(code, s.batch([]), "3.3.3.4")).status).toBe(410);
    // a retry of /calls/live for a closed call does not reopen it
    expect((await s.live("call-1", T0, "gho_a")).status).toBe(409);
  });

  it("takes the events that started before the close for 3 minutes (the game's last batch), and drops the rest of that batch", async () => {
    const s = setup();
    const code = await s.open();
    s.clock.now = T0 + 10 * MIN;
    expect((await s.close("call-1", "gho_a")).status).toBe(200);
    s.clock.now = T0 + 10 * MIN + 20 * SEC;
    const late = await s.send(code, s.batch([{ at: T0 + 10 * MIN - 5 * SEC, kind: "leave" }, { at: T0 + 10 * MIN + 5 * SEC, kind: "scene" }]));
    expect(late.status).toBe(200);
    expect(await late.json()).toEqual({ ok: true, accepted: 1 });
    expect(s.rows().map((r) => r.kind)).toEqual(["leave"]);
    s.clock.now = T0 + 10 * MIN + 3 * MIN + SEC;
    expect((await s.send(code, s.batch([{ at: T0 + 9 * MIN, kind: "scene" }]), "2.2.2.2")).status).toBe(410);
  });

  it("gives a code that ran out at 4 hours no grace", async () => {
    const s = setup();
    const code = await s.open();
    s.clock.now = T0 + 4 * 60 * MIN + 10 * SEC;
    expect((await s.send(code, s.batch([{ at: T0 + 4 * 60 * MIN - 5 * SEC, kind: "scene" }]))).status).toBe(410);
  });

  it("answers 503 when no call code is free", async () => {
    const s = setup({ random: () => 0 });
    expect((await s.live("call-1", T0, "gho_a")).status).toBe(200);
    const none = await s.live("call-2", T0, "gho_a");
    expect(none.status).toBe(503);
    expect(await none.json()).toEqual({ error: "no call code is free; try again" });
  });

  it("stops a code after 4 hours, frees it for reuse, and prefers the open row", async () => {
    const queue = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const s = setup({ random: () => queue.shift() ?? 0 });
    const old = await s.open("call-1");
    s.clock.now += 4 * 60 * MIN;
    expect((await s.send(old, s.batch([{ at: s.clock.now - SEC, kind: "scene" }]))).status).toBe(410);
    // the same code is issued again to a new call, and answers that call, not the old one
    expect(await s.open("call-2", s.clock.now)).toBe(old);
    expect((await s.send(old, s.batch([{ at: s.clock.now - SEC, kind: "scene" }]), "9.9.9.9")).status).toBe(200);
    const row = s.db.prepare("SELECT call_id FROM call_game_events").get() as { call_id: string };
    expect(row.call_id).toBe("call-2");
  });
});

describe("POST /calls/game/:code (#536, V2)", () => {
  it("answers the CORS preflight and sets CORS, with Retry-After exposed, on every answer", async () => {
    const s = setup();
    const pre = await s.app.request("/calls/game/ZZZZZZ", { method: "OPTIONS", headers: { Origin: "https://x.itch.zone", "Access-Control-Request-Method": "POST" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-headers")).toContain("Content-Type");
    expect(pre.headers.get("access-control-expose-headers")).toBe("Retry-After");
    const code = await s.open();
    const ok = await s.send(code, s.batch([{ at: T0 - SEC, kind: "join" }]));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("*");
    expect(ok.headers.get("access-control-expose-headers")).toBe("Retry-After");
    expect(await ok.json()).toEqual({ ok: true, accepted: 1 });
    const miss = await s.send("ZZZZZZ", s.batch([]));
    expect(miss.status).toBe(404);
    expect(miss.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("needs no login, and is 404 when calls are off", async () => {
    const s = setup({ callsOff: true });
    expect((await s.send("ABCDEF", s.batch([]))).status).toBe(404);
  });

  it("answers an unknown code and a malformed one with the same body", async () => {
    const s = setup();
    await s.open();
    const a = await s.send("ZZZZZZ", s.batch([]));
    const b = await s.send("not-a-code", s.batch([]), "2.2.2.2");
    expect([a.status, b.status]).toEqual([404, 404]);
    expect(await a.json()).toEqual(await b.json());
  });

  it("refuses a body that is not JSON, too large, or not about a project the hive has", async () => {
    const s = setup();
    const code = await s.open();
    expect((await s.send(code, "{nope")).status).toBe(400);
    expect((await s.send(code, s.batch([], { game: "other" }), "2.2.2.2")).status).toBe(400);
    expect((await s.send(code, "[]", "2.2.2.3")).status).toBe(400);
    const big = await s.app.request(`/calls/game/${code}`, { method: "POST", body: "x".repeat(10), headers: { "Content-Length": String(MAX_GAME_BODY_BYTES + 1), "Content-Type": "application/json" } });
    expect(big.status).toBe(413);
    expect(big.headers.get("access-control-allow-origin")).toBe("*");
    expect(MAX_GAME_BODY_BYTES).toBe(16 * 1024);
  });

  it("keeps clean state, drops bad keys and values, and drops events outside the 10-minute window", async () => {
    const s = setup();
    const code = await s.open();
    const now = s.clock.now;
    const manyKeys = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${String(i).padStart(2, "0")}`, i]));
    const r = await s.send(
      code,
      s.batch([
        {
          at: now - 5 * SEC,
          kind: "scene",
          state: { scene: "Shop", gold: 12, ok: true, Bad: 1, "x-y": 2, nested: { a: 1 }, long: "x".repeat(81), jokers: ["Stone", "Cat"], eleven: Array.from({ length: 11 }, () => "a"), mixed: ["a", 1], token: "ghp_abcdefghijklmnopqrstuvwxyz0123456789", nul: null },
        },
        { at: now - 10 * MIN, kind: "round_start", state: { ante: 1 } },
        { at: now, kind: "leave", state: manyKeys },
        { at: now + 1, kind: "scene", state: { scene: "Future" } },
        { at: now - 10 * MIN - 1, kind: "scene", state: { scene: "Past" } },
        { at: now - SEC, kind: "BAD KIND", state: {} },
        { at: "yesterday", kind: "scene", state: {} },
        "not an event",
      ] as never),
    );
    expect(await r.json()).toEqual({ ok: true, accepted: 3 });
    const stored = s.rows().map((x) => ({ ...x, state: JSON.parse(x.state) as Record<string, unknown> }));
    expect(stored.map((x) => x.kind).sort()).toEqual(["leave", "round_start", "scene"]);
    const scene = stored.find((x) => x.kind === "scene")!;
    expect(Object.keys(scene.state).sort()).toEqual(["gold", "jokers", "ok", "scene", "token"]);
    expect(scene.state.jokers).toEqual(["Stone", "Cat"]);
    expect(String(scene.state.token)).not.toContain("ghp_");
    expect(Object.keys(stored.find((x) => x.kind === "leave")!.state)).toHaveLength(16);
  });

  it("cleans the player's name and defaults it", async () => {
    const s = setup();
    const code = await s.open();
    const join = (n: number, extra: Record<string, unknown>) => s.send(code, s.batch([{ at: s.clock.now - SEC, kind: "join", state: { n } }], extra), `1.1.1.${n}`);
    await join(1, { player: "@Ann <b>#1" });
    await join(2, { player: undefined });
    await join(3, { player: "@@@" });
    await join(4, { player: "x".repeat(100) });
    const players = s.rows().map((r) => r.player);
    expect(players.slice(0, 3)).toEqual(["Ann b1", "player", "player"]);
    expect(players[3]).toHaveLength(40);
  });

  it("refuses a game clock more than 12 hours off, and more than 50 events", async () => {
    const s = setup();
    const code = await s.open();
    const at = s.clock.now - SEC;
    expect((await s.send(code, s.batch([{ at, kind: "scene" }], { sentAt: s.clock.now - 12 * 60 * MIN - 1 }))).status).toBe(400);
    expect((await s.send(code, s.batch([{ at, kind: "scene" }], { sentAt: s.clock.now + 12 * 60 * MIN + 1 }), "2.2.2.2")).status).toBe(400);
    expect((await s.send(code, s.batch([{ at, kind: "scene" }], { sentAt: "now" }), "2.2.2.3")).status).toBe(400);
    const fifty = Array.from({ length: 50 }, (_, i) => ({ at, kind: "scene", state: { n: i } }));
    expect((await s.send(code, s.batch(fifty), "2.2.2.4")).status).toBe(200);
    expect((await s.send(code, s.batch([...fifty, { at, kind: "scene" }]), "2.2.2.5")).status).toBe(400);
  });

  it("stores the same state once when it repeats in a row for a player", async () => {
    const s = setup();
    const code = await s.open();
    const at = s.clock.now - SEC;
    await s.send(code, s.batch([{ at, kind: "scene", state: { scene: "Shop" } }, { at: at + 1, kind: "scene", state: { scene: "Shop" } }]));
    await s.send(code, s.batch([{ at: at + 2, kind: "scene", state: { scene: "Shop" } }]), "2.2.2.2");
    expect(s.rows()).toHaveLength(1);
    await s.send(code, s.batch([{ at: at + 3, kind: "scene", state: { scene: "Main" } }, { at: at + 4, kind: "scene", state: { scene: "Shop" } }]), "2.2.2.3");
    expect(s.rows()).toHaveLength(3);
  });

  it("allows 5 batches in a burst then 1 every 2 seconds per IP, answering 429 with Retry-After", async () => {
    const s = setup();
    const code = await s.open();
    const go = (ip: string) => s.send(code, s.batch([{ at: s.clock.now - SEC, kind: "scene", state: { n: s.clock.now } }]), ip);
    for (let i = 0; i < 5; i++) expect((await go("5.5.5.5")).status).toBe(200);
    const slow = await go("5.5.5.5");
    expect(slow.status).toBe(429);
    expect(slow.headers.get("retry-after")).toBe("2");
    expect(slow.headers.get("access-control-expose-headers")).toBe("Retry-After");
    expect((await go("6.6.6.6")).status).toBe(200);
    s.clock.now += 2000;
    expect((await go("5.5.5.5")).status).toBe(200);
    expect((await go("5.5.5.5")).status).toBe(429);
  });

  it("answers 429 for 10 minutes after 20 code misses from one IP, even for a good code", async () => {
    const s = setup();
    const code = await s.open();
    for (let i = 0; i < 20; i++) {
      s.clock.now += 2000;
      expect((await s.send("ZZZZZZ", s.batch([]), "7.7.7.7")).status).toBe(404);
    }
    s.clock.now += 2000;
    const blocked = await s.send(code, s.batch([{ at: s.clock.now - SEC, kind: "join" }]), "7.7.7.7");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("598");
    expect((await s.send(code, s.batch([{ at: s.clock.now - SEC, kind: "join" }]), "8.8.8.8")).status).toBe(200);
    s.clock.now += 10 * MIN;
    expect((await s.send(code, s.batch([{ at: s.clock.now - SEC, kind: "join" }]), "7.7.7.7")).status).toBe(200);
  });

  it("stores at most 10 players and 3,000 events a call, then answers 200 with accepted 0", async () => {
    const s = setup();
    const code = await s.open();
    let n = 0;
    const post = (player: string, count: number) =>
      s.game.ingest(code, s.batch(Array.from({ length: count }, () => ({ at: s.clock.now - SEC, kind: "snapshot", state: { n: n++ } })), { player }), `ip-${n}`);
    for (let p = 0; p < 10; p++) expect(post(`P${p}`, 1)).toMatchObject({ status: 200, body: { accepted: 1 } });
    expect(post("P10", 1)).toEqual({ status: 200, body: { ok: true, accepted: 0 } });
    expect(new Set(s.rows().map((r) => r.player)).size).toBe(10);
    for (let p = 0; p < 10; p++) {
      for (let i = 0; i < 5; i++) post(`P${p}`, 50);
      post(`P${p}`, 49);
    }
    expect(s.rows()).toHaveLength(3000);
    expect(post("P0", 5)).toEqual({ status: 200, body: { ok: true, accepted: 0 } });
    expect(s.rows()).toHaveLength(3000);
  });

  it("stores at most 1,000 events from one player, so another tester's later batch still lands", async () => {
    const s = setup();
    const code = await s.open();
    let n = 0;
    const post = (player: string, count: number) =>
      s.game.ingest(code, s.batch(Array.from({ length: count }, () => ({ at: s.clock.now - SEC, kind: "snapshot", state: { n: n++ } })), { player }), `ip-${n}`);
    for (let i = 0; i < 20; i++) post("Flood", 50);
    expect(s.rows().filter((r) => r.player === "Flood")).toHaveLength(1000);
    expect(post("Flood", 5)).toEqual({ status: 200, body: { ok: true, accepted: 0 } });
    expect(post("Other", 3)).toEqual({ status: 200, body: { ok: true, accepted: 3 } });
    expect(s.rows().filter((r) => r.player === "Other")).toHaveLength(3);
  });

  it("answers 404 for a code closed more than 7 days ago, as for one that never was open", async () => {
    const s = setup();
    const code = await s.open();
    s.game.close("call-1", "austin-gh");
    s.clock.now = T0 + 7 * 24 * 60 * MIN - 1;
    expect((await s.send(code, s.batch([]), "1.1.1.1")).status).toBe(410);
    s.clock.now = T0 + 7 * 24 * 60 * MIN;
    expect((await s.send(code, s.batch([]), "2.2.2.2")).status).toBe(404);
  });

  it("does not write to the database to answer a request for a code left open past 4 hours", async () => {
    const s = setup();
    const code = await s.open();
    s.clock.now = T0 + 4 * 60 * MIN + 1;
    const changes = () => (s.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    expect((await s.send(code, s.batch([]))).status).toBe(410);
    expect((await s.send("ZZZZZZ", s.batch([]), "2.2.2.2")).status).toBe(404);
    expect(changes()).toBe(before);
  });

  it("remembers a bounded number of client addresses, forgetting the one untouched longest", async () => {
    const s = setup({ maxClients: 2 });
    const code = await s.open();
    let n = 0;
    const go = (ip: string) => s.send(code, s.batch([{ at: s.clock.now - SEC, kind: "scene", state: { n: n++ } }]), ip);
    for (let i = 0; i < 5; i++) expect((await go("a")).status).toBe(200);
    expect((await go("a")).status).toBe(429);
    await go("b");
    await go("c");
    // "a" was forgotten to make room, so it starts with a fresh burst
    expect((await go("a")).status).toBe(200);
  });

  it("limits an IPv6 client by its /64, however the address is written", async () => {
    const s = setup();
    const code = await s.open();
    let n = 0;
    const go = (ip: string) => s.send(code, s.batch([{ at: s.clock.now - SEC, kind: "scene", state: { n: n++ } }]), ip);
    for (let i = 0; i < 5; i++) expect((await go("2001:db8:1:2::1")).status).toBe(200);
    expect((await go("2001:0DB8:0001:0002:ffff:0:0:9")).status).toBe(429);
    expect((await go("2001:db8:1:3::1")).status).toBe(200);
  });
});

// ---- rendering and the budget (V3b) ------------------------------------------------------------------------------------

type State = Record<string, string | number | boolean | string[]>;
interface Ev {
  player: string;
  /** ms into the call */
  t: number;
  kind: string;
  state: State;
}

/** the value as the notes print it: lists as [a,b], everything else as written (fixture values hold no spaces) */
const tok = (v: State[string]) => (Array.isArray(v) ? `[${v.join(",")}]` : String(v));

/** a played-through call: its code is open from the call's start and each player's events are posted in batches */
async function play(s: ReturnType<typeof setup>, events: Ev[], callMs: number, speech: CallReport["segments"] = []) {
  s.clock.now = T0;
  const code = await s.open("call-1", T0);
  const byPlayer = new Map<string, Ev[]>();
  for (const e of [...events].sort((a, b) => a.t - b.t)) byPlayer.set(e.player, [...(byPlayer.get(e.player) ?? []), e]);
  let ip = 0;
  for (const [player, list] of byPlayer) {
    for (let i = 0; i < list.length; ) {
      const group = [list[i]!];
      while (i + group.length < list.length && group.length < 50 && list[i + group.length]!.t - group[0]!.t < 9 * MIN) group.push(list[i + group.length]!);
      i += group.length;
      s.clock.now = T0 + group.at(-1)!.t;
      s.game.ingest(code, s.batch(group.map((e) => ({ at: T0 + e.t, kind: e.kind, state: e.state })), { player }), `ip-${ip++}`);
    }
  }
  s.clock.now = T0 + callMs;
  const lines = s.game.takeFor("call-1", "austin-gh", T0, T0 + callMs);
  const parsed = parseCall({ id: "call-1", channel: "Dev", startedBy: "austin", startedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + callMs).toISOString(), stopReason: "command", participants: ["austin"], segments: speech });
  if (!parsed.ok) throw new Error(parsed.error);
  const report: CallReport = { ...parsed.call, game: lines };
  return { lines, report };
}

/** the game text alone as printed in the notes */
const printed = (report: CallReport) => transcriptChunks({ ...report, segments: [] }, 10 ** 9).join("\n");

const FULL = (round: number, over: Partial<State> = {}): State => ({ build: "0.9.3-web", scene: "Main", ante: 3, round, gold: 47, moves: 12, score: 1840 + round, target: 2500, win: "score", boss: "Wall", jokers: ["Stone", "Cat", "Ice", "Holo"], ...over });

/** a session: a round every 3 minutes per tester, each with scene, buy and snapshot events */
function session(testers: number, minutes: number): { events: Ev[]; truth: Map<string, State> } {
  const events: Ev[] = [];
  const truth = new Map<string, State>();
  for (let p = 0; p < testers; p++) {
    const player = `Tester${p}`;
    let score = 100;
    for (let r = 0; r < minutes / 3; r++) {
      const base = r * 3 * MIN + p * 1000;
      const add = (off: number, kind: string, over: Partial<State>) => {
        score += 7;
        const state = FULL(r, { score, gold: 40 + (score % 50), ...over });
        events.push({ player, t: base + off, kind, state });
        truth.set(`${player}|${base + off}`, state);
      };
      add(0, "round_start", { scene: "Main" });
      add(5 * SEC, "scene", { scene: "Main" });
      add(30 * SEC, "snapshot", {});
      add(60 * SEC, "snapshot", {});
      add(90 * SEC, "snapshot", {});
      add(100 * SEC, "buy", { item: "joker_x" });
      add(150 * SEC, "scene", { scene: "Shop" });
      add(170 * SEC, "round_end", { result: "won" });
    }
  }
  return { events, truth };
}

const LEFT_OUT = /^\[game\] \(\d+ game lines left out to keep the notes short\)$/m;

describe("the join and the game-text budget (#536, V3b)", () => {
  it("prints a line as `kind key=value`, full on the first line and the changes after it", async () => {
    const s = setup();
    const { report } = await play(
      s,
      [
        { player: "Tester", t: 10 * SEC, kind: "join", state: { build: "0.9", scene: "StartMenu", gold: 5 } },
        { player: "Tester", t: 20 * SEC, kind: "scene", state: { build: "0.9", scene: "Main", gold: 5 } },
        { player: "Tester", t: 30 * SEC, kind: "round_end", state: { build: "0.9", scene: "Main", gold: 9 } },
        { player: "Tester", t: 40 * SEC, kind: "leave", state: { build: "0.9", scene: "Main", gold: 9 } },
      ],
      5 * MIN,
    );
    expect(printed(report).split("\n")).toEqual([
      "[00:10] [game] Tester: join build=0.9 gold=5 scene=StartMenu",
      "[00:20] [game] Tester: scene scene=Main",
      "[00:30] [game] Tester: round_end gold=9",
      "[00:40] [game] Tester: leave",
    ]);
  });

  it("skips a snapshot that changed nothing, and prints a round_start in full", async () => {
    const s = setup();
    const { report } = await play(
      s,
      [
        { player: "Tester", t: 10 * SEC, kind: "scene", state: { scene: "Main", gold: 1 } },
        { player: "Tester", t: 20 * SEC, kind: "snapshot", state: { scene: "Main", gold: 1 } },
        { player: "Tester", t: 30 * SEC, kind: "snapshot", state: { scene: "Main", gold: 2 } },
        { player: "Tester", t: 40 * SEC, kind: "round_start", state: { scene: "Main", gold: 2 } },
      ],
      5 * MIN,
    );
    expect(printed(report).split("\n")).toEqual([
      "[00:10] [game] Tester: scene gold=1 scene=Main",
      "[00:30] [game] Tester: snapshot gold=2",
      "[00:40] [game] Tester: round_start gold=2 scene=Main",
    ]);
  });

  it("keeps a printed line under 300 characters, whatever the state holds", async () => {
    const s = setup();
    const state = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`key${i}`, "w".repeat(80)]));
    const { report } = await play(s, [{ player: "N".repeat(40), t: 5 * SEC, kind: "snapshot", state: state as State }], 5 * MIN);
    const line = printed(report);
    expect(line.length).toBeGreaterThan(200);
    expect(line.length).toBeLessThanOrEqual(300);
  });

  it("drops events outside the call, and puts the game line after speech at the same time", async () => {
    const s = setup();
    const { report } = await play(
      s,
      [
        { player: "Tester", t: -5 * SEC, kind: "scene", state: { scene: "Before" } },
        { player: "Tester", t: 65 * SEC, kind: "scene", state: { scene: "Shop" } },
        { player: "Tester", t: 5 * MIN + 4 * SEC, kind: "scene", state: { scene: "JustAfter" } },
        { player: "Tester", t: 5 * MIN + 6 * SEC, kind: "scene", state: { scene: "After" } },
      ],
      5 * MIN,
      [{ speaker: "tommy", start: 65_000, end: 66_000, text: "look at this" }],
    );
    expect(transcriptChunks(report)[0]!.split("\n")).toEqual([
      "[01:05] tommy: look at this",
      "[01:05] [game] Tester: scene scene=Shop",
      "[05:04] [game] Tester: scene scene=JustAfter",
    ]);
  });

  it("flood: 10 players at the 3,000-event cap fit the budget, say what was left out, and bound the asks", async () => {
    const s = setup();
    const events: Ev[] = [];
    for (let p = 0; p < 10; p++) for (let i = 0; i < 300; i++) events.push({ player: `P${p}`, t: Math.floor((i * 20 * MIN) / 300) + p, kind: "snapshot", state: { n: p * 1000 + i, filler: "f".repeat(60) } });
    const speech = Array.from({ length: 40 }, (_, i) => ({ speaker: "tommy", start: i * 30_000, end: i * 30_000 + 1000, text: "s".repeat(1500) }));
    const { report } = await play(s, events, 20 * MIN, speech);
    const text = printed(report);
    expect(text.length).toBeLessThanOrEqual(12_000);
    expect(text).toMatch(LEFT_OUT);
    const asks = transcriptChunks(report, PROMPT_TRANSCRIPT).length;
    const speechChars = speech.reduce((n, g) => n + g.text.length + 10 + "tommy".length + 2, 0);
    expect(asks).toBeLessThanOrEqual(Math.floor((speechChars + 12_000) / (26_000 - 2_100)) + 1);
  });

  it("keeps as many lines as fit when a player's events share one timestamp, not just one", async () => {
    const s = setup();
    const events: Ev[] = Array.from({ length: 100 }, (_, i) => ({ player: "Tester", t: 10 * SEC, kind: "snapshot", state: { n: i, filler: "f".repeat(60) } }));
    const { report, lines } = await play(s, events, 5 * MIN);
    // each line costs about 105 characters, so about 56 fit in the 6,000 a 5-minute call gets
    expect(lines.filter((l) => l.player !== "").length).toBeGreaterThanOrEqual(50);
    expect(printed(report).length).toBeLessThanOrEqual(6_000);
    expect(printed(report)).toMatch(LEFT_OUT);
  });

  it("a player who filled their share of the call's events early does not keep the others out, and the text stays in budget", async () => {
    const s = setup();
    const events: Ev[] = [];
    for (let i = 0; i < 3000; i++) events.push({ player: "Flood", t: Math.floor((i * 5 * MIN) / 3000), kind: "snapshot", state: { n: i, filler: "f".repeat(40) } });
    for (const p of ["Ann", "Bo"]) for (let i = 0; i < 40; i++) events.push({ player: p, t: 6 * MIN + i * 20 * SEC + (p === "Bo" ? 1000 : 0), kind: "scene", state: { scene: i % 2 ? "Shop" : "Main", n: i } });
    const { report, lines } = await play(s, events, 20 * MIN);
    expect(s.rows().filter((r) => r.player === "Flood")).toHaveLength(1000);
    expect(printed(report).length).toBeLessThanOrEqual(12_000);
    expect(printed(report)).toMatch(LEFT_OUT);
    for (const p of ["Ann", "Bo"]) expect(lines.filter((l) => l.player === p)).toHaveLength(40);
  });

  it("normal session: 3 testers for an hour get game lines for each in every 10 minutes, within budget", async () => {
    const s = setup();
    const { events, truth } = session(3, 60);
    expect(printedLength(truth)).toBeGreaterThanOrEqual(140);
    const { report, lines } = await play(s, events, 60 * MIN);
    expect(printed(report).length).toBeLessThanOrEqual(36_000);
    for (let p = 0; p < 3; p++) for (let w = 0; w < 6; w++) expect(lines.filter((l) => l.player === `Tester${p}` && l.start >= w * 10 * MIN && l.start < (w + 1) * 10 * MIN).length).toBeGreaterThan(0);
  });

  it("over budget: 8 testers are thinned evenly, higher tiers first, and deltas follow the lines kept", async () => {
    const s = setup();
    const { events, truth } = session(8, 60);
    const { report, lines } = await play(s, events, 60 * MIN);
    expect(printed(report).length).toBeLessThanOrEqual(36_000);
    expect(printed(report)).toMatch(LEFT_OUT);
    const kept = lines.filter((l) => l.player !== "");
    // tiers 2 and 3 (round_start, buy, snapshot) are dropped while tier 1 (scene, round_end) is itself thinned
    expect(new Set(kept.map((l) => l.text.split(" ")[0]))).toEqual(new Set(["scene", "round_end"]));
    for (let p = 0; p < 8; p++) {
      const mine = kept.filter((l) => l.player === `Tester${p}`);
      const first = mine.filter((l) => l.start < 10 * MIN).length;
      const last = mine.filter((l) => l.start >= 50 * MIN).length;
      expect(first).toBeGreaterThan(0);
      expect(last * 2).toBeGreaterThanOrEqual(first);
      expect(mine.length).toBeLessThan(60);
    }
    // a reader who applies each kept line to the one before it ends up at the state that really was true at that moment
    const read = new Map<string, Record<string, string>>();
    for (const l of kept) {
      const [kind, ...pairs] = l.text.split(" ");
      expect(kind).toBeTruthy();
      const state = read.get(l.player) ?? {};
      for (const pair of pairs) {
        const [k, ...v] = pair.split("=");
        state[k!] = v.join("=");
      }
      read.set(l.player, state);
      const want = truth.get(`${l.player}|${l.start}`)!;
      for (const [k, v] of Object.entries(want)) expect(state[k]).toBe(tok(v));
    }
  });
});

const printedLength = (truth: Map<string, State>) => {
  const [state] = [...truth.values()];
  return `[00:00] [game] Tester0: scene ${Object.entries(state!).map(([k, v]) => `${k}=${tok(v)}`).join(" ")}`.length;
};

describe("takeFor (the join)", () => {
  it("gives nothing for another login, and nothing for a call with no code", async () => {
    const s = setup();
    const code = await s.open();
    s.game.ingest(code, s.batch([{ at: s.clock.now - SEC, kind: "scene", state: { scene: "Shop" } }]), "1.1.1.1");
    expect(s.game.takeFor("call-1", "bella-gh", T0, T0 + MIN)).toEqual([]);
    expect(s.game.takeFor("call-9", "austin-gh", T0, T0 + MIN)).toEqual([]);
    const lines: GameLine[] = s.game.takeFor("call-1", "austin-gh", T0 - MIN, T0 + MIN);
    expect(lines).toHaveLength(1);
  });
});

describe("GET /calls/live/:id/game (#635: the bot answers from the live state)", () => {
  const now = (s: ReturnType<typeof setup>, id: string, token?: string) => s.app.request(`/calls/live/${id}/game`, { headers: token ? { Authorization: `GitHub ${token}` } : {} });

  it("gives each player's newest event with its game, and the newest others oldest first, to the call's own recorder only", async () => {
    const s = setup();
    const code = await s.open();
    expect(await (await now(s, "call-1", "gho_a")).json()).toEqual({ players: [], recent: [] });
    await s.send(code, s.batch([{ at: T0 - 9_000, kind: "scene", state: { scene: "shop" } }, { at: T0 - 4_000, kind: "boss", state: { gold: 7 } }]));
    await s.send(code, s.batch([{ at: T0 - 6_000, kind: "join" }], { player: "Second" }), "2.2.2.2");
    s.clock.now += 1_000;
    const r = await now(s, "call-1", "gho_a");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      players: [
        { player: "Tester", game: "match3", kind: "boss", ago: 5_000, state: { gold: 7 } },
        { player: "Second", game: "match3", kind: "join", ago: 7_000, state: {} },
      ],
      recent: [{ player: "Tester", game: "match3", kind: "scene", ago: 10_000, state: { scene: "shop" } }],
    });
    expect((await now(s, "call-1")).status).toBe(401);
    expect((await now(s, "call-1", "gho_b")).status).toBe(403);
    expect((await now(s, "other", "gho_a")).status).toBe(404);
    expect((await setup({ callsOff: true }).app.request("/calls/live/call-1/game")).status).toBe(404);
  });

  it("gives at most 10 older events of a player, and reading leaves the code open and the events for the notes", async () => {
    const s = setup();
    const code = await s.open();
    await s.send(code, s.batch(Array.from({ length: 40 }, (_, i) => ({ at: T0 - 40_000 + i * 1_000, kind: "snapshot", state: { gold: i } }))));
    const b = (await (await now(s, "call-1", "gho_a")).json()) as { players: { state: { gold: number } }[]; recent: { state: { gold: number } }[] };
    expect(b.players.map((p) => p.state.gold)).toEqual([39]);
    expect(b.recent.map((p) => p.state.gold)).toEqual(Array.from({ length: 10 }, (_, i) => i + 29));
    expect(s.rows()).toHaveLength(40);
    expect((await s.send(code, s.batch([{ at: s.clock.now, kind: "leave" }]), "3.3.3.3")).status).toBe(200);
  });

  it("a busy game does not hide another player's last snapshot", async () => {
    const s = setup();
    const code = await s.open();
    await s.send(code, s.batch([{ at: T0 - 90_000, kind: "snapshot", state: { gold: 5 } }, ...Array.from({ length: 12 }, (_, i) => ({ at: T0 - 80_000 + i * 1_000, kind: "buy", state: { item: i } }))], { player: "Bob" }));
    await s.send(code, s.batch(Array.from({ length: 40 }, (_, i) => ({ at: T0 - 40_000 + i * 1_000, kind: "snapshot", state: { gold: i } }))), "2.2.2.2");
    const b = (await (await now(s, "call-1", "gho_a")).json()) as { recent: { player: string; state: unknown }[] };
    expect(b.recent.filter((e) => e.player === "Bob")).toHaveLength(11);
    expect(b.recent[0]).toMatchObject({ player: "Bob", state: { gold: 5 } });
  });

  it("is still the newest state once the call stores no more of that player", async () => {
    const s = setup();
    const code = await s.open();
    const add = s.db.prepare("INSERT INTO call_game_events (call_id, player, hub_time, kind, state) VALUES ('call-1', 'Tester', ?, 'snapshot', ?)");
    for (let i = 0; i < 1_000; i++) add.run(T0 - 10_000 + i, JSON.stringify({ gold: i }));
    await s.send(code, s.batch([{ at: T0 - 1_000, kind: "snapshot", state: { gold: 7777 } }]));
    expect(s.rows()).toHaveLength(1_000);
    const b = (await (await now(s, "call-1", "gho_a")).json()) as { players: unknown[] };
    expect(b.players).toEqual([{ player: "Tester", game: "match3", kind: "snapshot", ago: 1_000, state: { gold: 7777 } }]);
  });
});
