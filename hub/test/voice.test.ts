import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { HubDb } from "../src/server/db.js";
import { askContext } from "../src/server/chat.js";
import { VoiceHub, type VoiceOptions } from "../src/server/voice.js";
import type { ChatMessage, HubToHost, StudioState } from "../src/shared/types.js";

const TOKEN = "test-token-0123456789";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, what: string) {
  for (let i = 0; i < 300; i++) {
    if (cond()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const studio: StudioState = { repo: "o/studio", rosterFrom: "studio", accounts: [], triagemasters: [], stack: [], activity: [], source: { ok: true, at: 1, error: null } };

let server: Server;
let voice: VoiceHub;
let db: HubDb;
let url: string;
let weekly: Map<string, number | null>;
let sockets: WebSocket[];
let events: { type: string; data: unknown }[];

async function start(opts: Partial<VoiceOptions> = {}) {
  db = new HubDb(":memory:");
  voice = new VoiceHub({
    chat: db.chat,
    token: TOKEN,
    weekly: () => weekly,
    context: (tab, replyId) => askContext({ hiveName: "the hive", studioName: "SQL Monkey Studios" }, { state: () => null, studioState: () => studio }, db.chat, tab, replyId),
    ...opts,
  });
  for (const type of ["message", "delta", "voice"] as const) voice.on(type, (data: unknown) => events.push({ type, data }));
  server = createServer((_req, res) => res.end("ok"));
  voice.attach(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/voice/ws`;
}

beforeEach(() => {
  weekly = new Map();
  sockets = [];
  events = [];
});
afterEach(async () => {
  for (const s of sockets) s.terminate();
  voice?.stop();
  await new Promise((r) => server?.close(r));
});

interface TestHost {
  ws: WebSocket;
  next<T extends HubToHost["type"]>(type: T): Promise<Extract<HubToHost, { type: T }>>;
  none(type: HubToHost["type"], ms?: number): Promise<void>;
  send(msg: unknown): void;
}

async function host(handle: string, o: { autoPong?: boolean } = {}): Promise<TestHost> {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${TOKEN}` }, autoPong: o.autoPong ?? true } as WebSocket.ClientOptions);
  sockets.push(ws);
  const inbox: HubToHost[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d)) as HubToHost));
  await new Promise((r, j) => ws.once("open", r).once("error", j));
  ws.send(JSON.stringify({ type: "hello", handle, version: "test" }));
  return {
    ws,
    async next(type) {
      for (let i = 0; i < 300; i++) {
        const k = inbox.findIndex((m) => m.type === type);
        if (k >= 0) return inbox.splice(k, 1)[0] as never;
        await sleep(10);
      }
      throw new Error(`${handle}: no ${type}`);
    },
    async none(type, ms = 100) {
      await sleep(ms);
      expect(inbox.filter((m) => m.type === type)).toEqual([]);
    },
    send: (msg) => ws.send(JSON.stringify(msg)),
  };
}

/** status code of a refused upgrade */
function refusal(headers: Record<string, string>, path = "/voice/ws"): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url.replace("/voice/ws", path), { headers });
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("open", () => reject(new Error("upgrade was accepted")));
    ws.on("error", () => {});
  });
}

const reply = (id: string) => db.chat.get(id)!;

describe("voice: presence (issue #129)", () => {
  it("liveAt: now while connected, the drop time after, null for a member never seen", async () => {
    let t = 1_800_000_000_000;
    await start({ now: () => t });
    expect(voice.liveAt("tk")).toBeNull();
    const h = await host("TK");
    await h.next("role");
    expect(voice.liveAt("tk")).toBe(1_800_000_000);
    t += 600_000;
    expect(voice.liveAt("tk")).toBe(1_800_000_600); // still connected: live now
    h.ws.close();
    await waitFor(() => voice.liveAt("tk") === 1_800_000_600 && voice.status().state === "asleep", "disconnect");
    t += 1_200_000;
    expect(voice.liveAt("TK")).toBe(1_800_000_600); // gone 20 min: its last connection
    expect(voice.liveAt("sam")).toBeNull();
  });

  it("sends every runner who is live at hello and on each ping, free of ntfy", async () => {
    let t = 1_800_000_000_000;
    await start({ now: () => t });
    const tk = await host("tk");
    await tk.next("role");
    expect(await tk.next("presence")).toEqual({ type: "presence", at: 1_800_000_000, seen: { tk: 1_800_000_000 } });
    tk.ws.close();
    await waitFor(() => voice.status().state === "asleep", "tk gone");
    t += 1_900_000;
    const sam = await host("sam");
    expect(await sam.next("presence")).toEqual({ type: "presence", at: 1_800_001_900, seen: { tk: 1_800_000_000, sam: 1_800_001_900 } });
    t += 30_000;
    voice.ping();
    expect(await sam.next("presence")).toMatchObject({ at: 1_800_001_930, seen: { tk: 1_800_000_000, sam: 1_800_001_930 } });
  });

  it("takes a runner's tick and relays every tick and the triagemaster verdicts in presence (issue #185)", async () => {
    const t = 1_800_000_000_000;
    const got: string[] = [];
    await start({ now: () => t, onTick: (h: string) => got.push(h), ticks: () => ({ tk: 1_799_999_900 }), verdicts: () => ({ "o/pf": "tk" }) });
    const tk = await host("tk");
    expect(await tk.next("presence")).toEqual({ type: "presence", at: 1_800_000_000, seen: { tk: 1_800_000_000 }, ticks: { tk: 1_799_999_900 }, tm: { "o/pf": "tk" } });
    tk.send({ type: "tick" });
    await waitFor(() => got.length === 1, "tick");
    expect(got).toEqual(["tk"]);
  });

  it("a replaced connection of the same member stays live", async () => {
    let t = 1_800_000_000_000;
    await start({ now: () => t });
    const a = await host("tk");
    await a.next("role");
    t += 60_000;
    const b = await host("tk");
    await b.next("role");
    await waitFor(() => a.ws.readyState === WebSocket.CLOSED || a.ws.readyState === WebSocket.CLOSING, "old closed");
    expect(voice.liveAt("tk")).toBe(1_800_000_060);
    t += 600_000;
    expect(voice.liveAt("tk")).toBe(1_800_000_660);
  });
});

describe("voice: auth", () => {
  it("refuses a wrong or missing token with 401, and other paths with 404", async () => {
    await start();
    expect(await refusal({ Authorization: "Bearer nope" })).toBe(401);
    expect(await refusal({ Authorization: `Bearer ${TOKEN}x` })).toBe(401);
    expect(await refusal({ Authorization: TOKEN })).toBe(401);
    expect(await refusal({})).toBe(401);
    expect(await refusal({ Authorization: `Bearer ${TOKEN}` }, "/other")).toBe(404);
    const h = await host("tk");
    expect(await h.next("role")).toEqual({ type: "role", active: true });
  });

  it("refuses everyone and stays asleep without HUB_VOICE_TOKEN", async () => {
    await start({ token: null });
    expect(voice.enabled).toBe(false);
    expect(await refusal({ Authorization: "Bearer " })).toBe(401);
    expect(await refusal({ Authorization: "Bearer anything" })).toBe(401);
    voice.submit("sam", "hello?", "studio");
    expect(voice.status()).toEqual({ state: "asleep", host: null, standby: [], queued: 1, speakers: {} });
  });

  it("signs a runner in with its own GitHub token: a roster login, and only as itself", async () => {
    const calls: string[] = [];
    const topics: [string, Record<string, string>][] = [];
    await start({
      token: null,
      verifyGitHub: async (t) => (calls.push(t), t === "gh-sam" ? "Sam" : t === "gh-eve" ? "eve" : null),
      members: () => new Set(["sam", "tk"]),
      onTopics: (h, t) => topics.push([h, t]),
    });
    expect(voice.enabled).toBe(true);
    expect(await refusal({ Authorization: "GitHub nope" })).toBe(401);
    expect(await refusal({ Authorization: "GitHub gh-eve" })).toBe(401); // a real login, not in the roster
    expect(await refusal({ Authorization: "Bearer gh-sam" })).toBe(401); // no shared token on this hub
    const gh = (handle: string) => {
      const ws = new WebSocket(url, { headers: { Authorization: "GitHub gh-sam" } });
      sockets.push(ws);
      const inbox: HubToHost[] = [];
      ws.on("message", (d) => inbox.push(JSON.parse(String(d)) as HubToHost));
      return new Promise<{ ws: WebSocket; inbox: HubToHost[] }>((r) => ws.once("open", () => (ws.send(JSON.stringify({ type: "hello", handle, version: "t" })), r({ ws, inbox }))));
    };
    const bad = await gh("tk");
    expect(await new Promise<number>((r) => bad.ws.on("close", (c) => r(c)))).toBe(1008);
    const ok = await gh("sam");
    await waitFor(() => ok.inbox.some((m) => m.type === "role"), "role");
    ok.ws.send(JSON.stringify({ type: "topics", topics: { "o/pf": "topic-123456" } }));
    await waitFor(() => topics.length > 0, "topics");
    expect(topics).toEqual([["sam", { "o/pf": "topic-123456" }]]);
    expect(calls.filter((c) => c === "gh-sam").length).toBe(1); // cached: the second sign-in did not call GitHub
  });

  it("closes a connection that never says hello", async () => {
    await start({ helloMs: 50 });
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    sockets.push(ws);
    const code = await new Promise<number>((r) => ws.on("close", (c) => r(c)));
    expect(code).toBe(1008);
  });
});

describe("voice: picking the host", () => {
  it("fails over to the lowest weekly %, handle breaking ties", async () => {
    weekly = new Map([["Zed", 25], ["amy", 50], ["bo", 20], ["cy", 20]].map(([h, w]) => [String(h).toLowerCase(), Number(w)]));
    await start();
    const zed = await host("Zed"); // first in: keeps the tab until it drops
    expect(await zed.next("role")).toEqual({ type: "role", active: true });
    const amy = await host("amy");
    const cy = await host("cy");
    const bo = await host("bo");
    for (const h of [amy, cy, bo]) expect(await h.next("role")).toEqual({ type: "role", active: false });
    await waitFor(() => voice.status().standby.length === 3, "standbys");
    expect(voice.status()).toEqual({ state: "awake", host: "Zed", standby: ["amy", "bo", "cy"], queued: 0, speakers: { studio: "Zed" } });

    zed.ws.close();
    expect(await bo.next("role")).toEqual({ type: "role", active: true }); // 20%, ties with cy, bo < cy
    expect(voice.status().host).toBe("bo");
    bo.ws.close();
    expect(await cy.next("role")).toEqual({ type: "role", active: true });
    cy.ws.close();
    expect(await amy.next("role")).toEqual({ type: "role", active: true });
    amy.ws.close();
    await waitFor(() => voice.status().state === "asleep", "asleep");
    expect(events.filter((e) => e.type === "voice").at(-1)!.data).toEqual({ state: "asleep", host: null, standby: [], queued: 0, speakers: {} });
  });

  it("an answering speaker with unknown weekly % keeps the tab when another host's % is known", async () => {
    weekly = new Map([["bo", 5]]);
    await start();
    const amy = await host("amy");
    expect(await amy.next("role")).toEqual({ type: "role", active: true });
    const bo = await host("bo");
    expect(await bo.next("role")).toEqual({ type: "role", active: false });
    voice.rerank();
    expect(voice.status()).toMatchObject({ host: "amy", standby: ["bo"] });
  });

  it("drops a host that stops answering pings and fails over", async () => {
    await start({ pingMs: 40 });
    const deaf = await host("deaf", { autoPong: false });
    expect(await deaf.next("role")).toEqual({ type: "role", active: true });
    const ok = await host("ok");
    expect(await ok.next("role")).toEqual({ type: "role", active: false });
    expect(await ok.next("role")).toEqual({ type: "role", active: true });
    expect(voice.status()).toMatchObject({ host: "ok", standby: [] });
    await sleep(150); // a host that pongs survives many checks
    expect(voice.status().host).toBe("ok");
  });

  it("never moves a speaker that can still answer, however the weekly % shifts", async () => {
    weekly = new Map([["amy", 50], ["bo", 45]]);
    await start();
    const amy = await host("amy");
    await amy.next("role");
    const bo = await host("bo");
    await bo.next("role");
    await waitFor(() => voice.status().standby.length === 1, "standby");

    voice.rerank();
    expect(voice.status().host).toBe("amy"); // no triagemaster: the first host to speak keeps the tab

    const { reply: r } = voice.submit("sam", "status?", "studio");
    await amy.next("ask");
    weekly.set("bo", 40);
    voice.rerank();
    expect(voice.status().host).toBe("amy"); // bo is far better, but amy is streaming

    amy.send({ type: "done", id: r.id, text: "all good" });
    await waitFor(() => reply(r.id).status === "done", "done");
    voice.rerank();
    expect(voice.status()).toMatchObject({ host: "amy", standby: ["bo"] }); // no margin setting: a lower weekly % alone never moves the speaker
    await amy.none("role");
  });

  it("a host out of usage never speaks, even alone: the voice sleeps until a host with usage connects", async () => {
    weekly = new Map([["sam", 100], ["tk", 91]]);
    const spent = new Set(["sam"]);
    await start({ spent: () => spent });
    const sam = await host("sam");
    await waitFor(() => voice.status().standby.length === 1, "standby");
    expect(voice.status()).toMatchObject({ state: "asleep", host: null, standby: ["sam"] });
    const { reply: r } = voice.submit("tk", "status?", "pf");
    await sam.none("ask");
    expect(reply(r.id).status).toBe("queued");
    const tk = await host("tk");
    expect(await tk.next("role")).toEqual({ type: "role", active: true }); // no wait for the re-rank
    expect((await tk.next("ask")).id).toBe(r.id);
    expect(voice.status()).toMatchObject({ host: "tk", standby: ["sam"] });
  });

  it("an asleep hub wakes on the re-rank once a host's usage resets", async () => {
    const spent = new Set(["sam"]);
    await start({ spent: () => spent });
    const sam = await host("sam");
    expect(await sam.next("role")).toEqual({ type: "role", active: false }); // out of usage: told it stands by
    voice.submit("tk", "status?", "pf");
    spent.clear();
    voice.rerank();
    expect(await sam.next("role")).toEqual({ type: "role", active: true });
    await sam.next("ask");
  });

  it("the active host steps down when its usage runs out and no standby has any", async () => {
    const spent = new Set<string>();
    await start({ spent: () => spent });
    const sam = await host("sam");
    expect(await sam.next("role")).toEqual({ type: "role", active: true });
    spent.add("sam");
    voice.rerank();
    expect(await sam.next("role")).toEqual({ type: "role", active: false });
    expect(voice.status()).toMatchObject({ state: "asleep", standby: ["sam"] });
  });

  it("an out-of-usage host never takes the role from one with usage left, whatever the weekly %", async () => {
    weekly = new Map([["amy", 10], ["bo", 80]]);
    const spent = new Set(["amy"]);
    await start({ spent: () => spent });
    const bo = await host("bo");
    await bo.next("role");
    const amy = await host("amy");
    await amy.next("role");
    voice.rerank();
    expect(voice.status()).toMatchObject({ host: "bo", standby: ["amy"] });
  });

  it("retries a failed ask once on the next host, which takes the role", async () => {
    weekly = new Map([["amy", 10], ["bo", 80]]);
    await start();
    const amy = await host("amy");
    await amy.next("role");
    const bo = await host("bo");
    await bo.next("role");
    await waitFor(() => voice.status().standby.length === 1, "standby");
    const { reply: r } = voice.submit("tk", "status?", "pf");
    const a = await amy.next("ask");
    amy.send({ type: "error", id: a.id, error: "claude exited 1: usage limit reached" });
    expect(await bo.next("role")).toEqual({ type: "role", active: true });
    const b = await bo.next("ask");
    expect(b.id).toBe(r.id);
    bo.send({ type: "done", id: r.id, text: "all good" });
    await waitFor(() => reply(r.id).status === "done", "done");
    expect(reply(r.id)).toMatchObject({ text: "all good", host: "bo" });
    voice.rerank(); // amy is 70 points better but just failed: bo keeps it
    expect(voice.status().host).toBe("bo");
  });

  it("a failed ask with no other host to try is an error", async () => {
    await start();
    const amy = await host("amy");
    await amy.next("role");
    const { reply: r } = voice.submit("tk", "status?", "pf");
    const a = await amy.next("ask");
    amy.send({ type: "error", id: a.id, error: "claude exited 1: could not start" });
    await waitFor(() => reply(r.id).status === "error", "error");
    expect(reply(r.id).text).toContain("could not start");
  });

  it("an ask that hits a spend limit is never shown: the host steps down and the ask waits for one with usage", async () => {
    let t = 1_000_000;
    await start({ now: () => t });
    const tk = await host("tk");
    await tk.next("role");
    const { reply: r } = voice.submit("sam", "roadmap?", "pf");
    const a = await tk.next("ask");
    tk.send({ type: "error", id: a.id, error: "claude exited 1: You've hit your individual spend limit · your weekly limit resets 12pm" });
    expect(await tk.next("role")).toEqual({ type: "role", active: false });
    await waitFor(() => reply(r.id).status === "queued", "queued");
    expect(voice.status()).toMatchObject({ state: "asleep", standby: ["tk"], queued: 1 });
    t += 60 * 60_000; // an hour on, still out (a plain error would have been retried after 30 min)
    voice.rerank();
    expect(voice.status().state).toBe("asleep");
    const sam = await host("sam");
    expect(await sam.next("role")).toEqual({ type: "role", active: true });
    expect((await sam.next("ask")).id).toBe(r.id);
  });

  it("the triagemaster speaks: it takes the role on connect, whatever the weekly %", async () => {
    weekly = new Map([["amy", 5], ["tm", 80]]);
    await start({ preferred: () => ["tm"] });
    const amy = await host("amy");
    expect(await amy.next("role")).toEqual({ type: "role", active: true });
    const tm = await host("tm");
    expect(await tm.next("role")).toEqual({ type: "role", active: true }); // on connect
    expect(await amy.next("role")).toEqual({ type: "role", active: false });
    voice.rerank(); // amy is 75 points better, but tm is the triagemaster
    expect(voice.status()).toMatchObject({ host: "tm", standby: ["amy"] });
  });

  it("a triagemaster out of usage doesn't speak; the next host with usage does", async () => {
    weekly = new Map([["amy", 50], ["tm", 10]]);
    const spent = new Set(["tm"]);
    await start({ preferred: () => ["tm"], spent: () => spent });
    const tm = await host("tm");
    expect(await tm.next("role")).toEqual({ type: "role", active: false });
    const amy = await host("amy");
    expect(await amy.next("role")).toEqual({ type: "role", active: true });
    expect(voice.status()).toMatchObject({ host: "amy", standby: ["tm"] });
    spent.clear();
    voice.rerank();
    expect(await tm.next("role")).toEqual({ type: "role", active: true });
  });

  it("each game's triagemaster answers its own tab, and two tabs are answered at the same time", async () => {
    weekly = new Map([["tom", 10], ["austin", 60]]);
    const tms: Record<string, string> = { derelict: "tom", match3: "austin" };
    await start({ tabs: () => ["studio", "derelict", "match3"], preferred: (tab) => (tms[tab] ? [tms[tab]] : ["austin", "tom"]) });
    const tom = await host("tom");
    await tom.next("role");
    const austin = await host("austin");
    expect(await austin.next("role")).toEqual({ type: "role", active: true });
    await waitFor(() => voice.status().speakers.match3 === "austin", "speakers");
    expect(voice.status().speakers).toEqual({ derelict: "tom", match3: "austin", studio: "austin" });
    const d = voice.submit("tom", "derelict status?", "derelict");
    const m = voice.submit("austin", "match3 status?", "match3");
    expect((await tom.next("ask")).id).toBe(d.reply.id);
    expect((await austin.next("ask")).id).toBe(m.reply.id);
    expect(reply(d.reply.id).status).toBe("answering");
    expect(reply(m.reply.id).status).toBe("answering");
  });

  it("a project ask goes to the TM host and says so (tm: true); the studio ask carries no tm flag (issue #168)", async () => {
    weekly = new Map([["amy", 5], ["tom", 80]]);
    await start({ tabs: () => ["studio", "derelict"], preferred: (tab) => (tab === "derelict" ? ["tom"] : ["tom"]) });
    const amy = await host("amy");
    await amy.next("role");
    const tom = await host("tom");
    await tom.next("role");
    voice.rerank();
    const d = voice.submit("amy", "where is the spawn code?", "derelict");
    const ask = await tom.next("ask");
    expect(ask).toMatchObject({ id: d.reply.id, tab: "derelict", tm: true });
    await amy.none("ask");
    const s = voice.submit("amy", "studio question", "studio");
    const sask = await tom.next("ask");
    expect(sask.id).toBe(s.reply.id);
    expect("tm" in sask).toBe(false);
  });

  it("proves host == TM: the ask says so in its context and the hub logs it; a stand-in is named with its reason (issue #250)", async () => {
    const lines: string[] = [];
    const spent = new Set<string>();
    weekly = new Map([["amy", 5], ["tom", 80]]);
    await start({ tabs: () => ["studio", "derelict"], preferred: (tab) => (tab === "derelict" ? ["tom"] : []), spent: () => spent, log: (l) => lines.push(l) });
    const amy = await host("amy");
    await amy.next("role");
    const tom = await host("tom");
    await tom.next("role");
    voice.rerank();
    const a = voice.submit("amy", "why is tom the TM?", "derelict");
    const ask = await tom.next("ask");
    expect(ask.id).toBe(a.reply.id);
    expect(ask.context.answeredBy).toEqual({ handle: "tom", tm: "tom", isTm: true, standInReason: null });
    expect(db.chat.get(a.reply.id)!.host).toBe("tom");
    expect(lines.some((l) => l.includes(`ask ${a.reply.id} on derelict answered by tom: host == TM`))).toBe(true);
    // the TM runs out of usage: another account answers, and the context and log say why
    tom.send({ type: "done", id: ask.id, text: "ok" });
    await waitFor(() => reply(a.reply.id).status === "done", "done");
    spent.add("tom");
    voice.rerank();
    const b = voice.submit("amy", "and now?", "derelict");
    const ask2 = await amy.next("ask");
    expect(ask2.id).toBe(b.reply.id);
    expect(ask2.context.answeredBy).toEqual({ handle: "amy", tm: "tom", isTm: false, standInReason: "it is out of usage" });
    expect(lines.some((l) => l.includes("stand-in for TM tom (it is out of usage)"))).toBe(true);
  });

  it("with no TM connected a project ask falls back to another host, flagged tm: false (issue #168)", async () => {
    await start({ tabs: () => ["studio", "derelict"], preferred: () => ["tom"] });
    const amy = await host("amy");
    await amy.next("role");
    voice.submit("amy", "where is the spawn code?", "derelict");
    expect(await amy.next("ask")).toMatchObject({ tab: "derelict", tm: false });
  });

  it("the role follows the triagemaster when the role moves", async () => {
    let pref = ["amy"];
    await start({ preferred: () => pref });
    const amy = await host("amy");
    await amy.next("role");
    const bo = await host("bo");
    await bo.next("role");
    expect(voice.status().host).toBe("amy");
    pref = ["bo"];
    voice.rerank();
    expect(await bo.next("role")).toEqual({ type: "role", active: true });
  });

  it("a reconnect from the same handle replaces the old connection", async () => {
    await start();
    const a1 = await host("amy");
    await a1.next("role");
    const closed = new Promise<number>((r) => a1.ws.on("close", (c) => r(c)));
    const a2 = await host("AMY");
    expect(await a2.next("role")).toEqual({ type: "role", active: true });
    expect(await closed).toBe(4000);
    expect(voice.status()).toMatchObject({ host: "AMY", standby: [] });
  });
});

describe("voice: asking", () => {
  it("queues while asleep, then drains each tab oldest first, one at a time per tab, tabs in parallel", async () => {
    await start();
    const first = voice.submit("sam", "first?", "studio");
    const second = voice.submit("tk", "second?", "pf");
    const later = voice.submit("sam", "later?", "studio");
    expect(first.reply.status).toBe("queued");
    expect(voice.status()).toEqual({ state: "asleep", host: null, standby: [], queued: 3, speakers: {} });

    const h = await host("amy");
    expect(await h.next("role")).toEqual({ type: "role", active: true });
    const ask1 = await h.next("ask");
    expect(ask1).toMatchObject({ id: first.reply.id, from: "sam", tab: "studio", text: "first?" });
    expect(ask1.context).toMatchObject({ hiveName: "the hive", studioName: "SQL Monkey Studios", tab: "studio", project: null, studio });
    // each tab is its own conversation: the studio's history has none of pf's messages
    expect(ask1.context.history.map((m) => m.text)).toEqual(["first?", "later?", ""]);
    expect(ask1.context.history.some((m) => m.id === first.reply.id)).toBe(false);
    // pf doesn't wait for the studio
    const ask2 = await h.next("ask");
    expect(ask2).toMatchObject({ id: second.reply.id, from: "tk", tab: "pf", text: "second?" });
    expect(ask2.context.history.map((m) => m.text)).toEqual(["second?"]);
    expect(reply(first.reply.id)).toMatchObject({ status: "answering", host: "amy" });
    expect(voice.status()).toMatchObject({ state: "awake", host: "amy", queued: 1, speakers: { studio: "amy", pf: "amy" } });
    await h.none("ask"); // "later?" waits behind "first?" on the studio tab

    h.send({ type: "done", id: first.reply.id, text: "one" });
    expect((await h.next("ask")).id).toBe(later.reply.id);
    expect(reply(first.reply.id)).toMatchObject({ status: "done", text: "one", host: "amy" });
    h.send({ type: "done", id: later.reply.id, text: "two" });
    h.send({ type: "error", id: second.reply.id, error: "claude exited 1" });
    await waitFor(() => reply(second.reply.id).status === "error", "error");
    expect(reply(second.reply.id).text).toBe("claude exited 1");
    expect(voice.status().queued).toBe(0);

    // a message is emitted for a reply before any delta for it, and a new ask goes straight out
    const third = voice.submit("sam", "third?", "studio");
    expect(third.reply.status).toBe("answering");
    await h.next("ask");
  });

  it("re-asks a reply on the next host when the active host drops mid-answer", async () => {
    await start();
    const amy = await host("amy");
    await amy.next("role");
    const bo = await host("bo");
    await bo.next("role");
    const { reply: r } = voice.submit("sam", "long one?", "studio");
    expect((await amy.next("ask")).id).toBe(r.id);
    amy.send({ type: "delta", id: r.id, text: "Partial answer so" });
    await waitFor(() => reply(r.id).text.startsWith("Partial"), "partial");
    amy.ws.terminate();

    const again = await bo.next("ask");
    expect(again).toMatchObject({ id: r.id, text: "long one?" });
    expect(reply(r.id)).toMatchObject({ status: "answering", host: "bo", text: "" });
    const states = events.filter((e) => e.type === "message" && (e.data as ChatMessage).id === r.id).map((e) => (e.data as ChatMessage).status);
    expect(states).toEqual(["queued", "answering", "queued", "answering"]);

    amy.send({ type: "done", id: r.id, text: "late" }); // from the dropped host: ignored
    bo.send({ type: "done", id: r.id, text: "full answer" });
    await waitFor(() => reply(r.id).status === "done", "done");
    expect(reply(r.id)).toMatchObject({ text: "full answer", host: "bo" });
  });

  it("requeues replies a restart left answering", async () => {
    await start();
    const { reply: r } = voice.submit("sam", "q", "studio");
    db.chat.update(r.id, { status: "answering", text: "half", host: "amy" });
    const again = new VoiceHub({ chat: db.chat, token: TOKEN, weekly: () => weekly, context: () => ({}) as never });
    expect(db.chat.get(r.id)).toMatchObject({ status: "queued", text: "", host: null });
    expect(again.status().queued).toBe(1);
  });

  it("scrubs deltas and the final text, holding back a number until it is complete", async () => {
    await start();
    const h = await host("amy");
    await h.next("role");
    const { reply: r } = voice.submit("sam", "card?", "studio");
    await h.next("ask");
    for (const t of ["Your card ", "4111 11", "11 1111 ", "1111", " is on file. EIN 12-34", "56789."]) h.send({ type: "delta", id: r.id, text: t });
    h.send({ type: "done", id: r.id, text: "Your card 4111 1111 1111 1111 is on file. EIN 12-3456789." });
    await waitFor(() => reply(r.id).status === "done", "done");
    const streamed = events
      .filter((e) => e.type === "delta")
      .map((e) => (e.data as { text: string }).text)
      .join("");
    expect(streamed).toBe("Your card [redacted] is on file. EIN [redacted].");
    expect(streamed).not.toMatch(/\d/);
    expect(reply(r.id)).toMatchObject({ text: "Your card [redacted] is on file. EIN [redacted].", redacted: true });
    const firstDelta = events.findIndex((e) => e.type === "delta");
    const answering = events.findIndex((e) => e.type === "message" && (e.data as ChatMessage).status === "answering");
    expect(answering).toBeLessThan(firstDelta);
  });

  it("ignores frames for a reply the host was not asked", async () => {
    await start();
    const h = await host("amy");
    await h.next("role");
    const { reply: r } = voice.submit("sam", "q", "studio");
    await h.next("ask");
    h.send({ type: "done", id: "someone-else", text: "x" });
    h.send("not json");
    h.send({ type: "delta", id: r.id, text: "ok" });
    await waitFor(() => reply(r.id).text === "ok", "delta");
    expect(reply(r.id).status).toBe("answering");
  });
});

describe("voice: controls", () => {
  it("reaches a standby by handle, reports hellos and routes control results", async () => {
    const hellos: string[] = [];
    const results: unknown[] = [];
    await start({ onHello: (h) => hellos.push(h), onControlResult: (h, m) => results.push([h, m]) });
    const ctl = { type: "control" as const, id: "c1", repo: "o/pf", action: "ticketmaker" as const, value: "off" };
    expect(voice.sendTo("bob", ctl)).toBe(false);
    weekly = new Map([["amy", 10], ["bob", 50]]);
    const amy = await host("amy");
    await amy.next("role");
    const bob = await host("bob");
    await bob.next("role");
    await waitFor(() => hellos.length === 2, "hellos");
    expect(hellos).toEqual(["amy", "bob"]);
    expect(voice.sendTo("BOB", ctl)).toBe(true);
    expect(await bob.next("control")).toEqual(ctl);
    await amy.none("control", 50);
    bob.send({ type: "control-result", id: "c1", ok: true, state: { ticketmaker: "off" } });
    await waitFor(() => results.length === 1, "result");
    expect(results[0]).toEqual(["bob", { type: "control-result", id: "c1", ok: true, state: { ticketmaker: "off" } }]);
  });
});

describe("voice: the triagemaster's state record", () => {
  it("hands a runner's tm-state frame to the hub with the sender's handle", async () => {
    const got: unknown[] = [];
    await start({ onTmState: (h, m) => got.push([h, m]) });
    const bob = await host("bob");
    await bob.next("role");
    bob.send({ type: "tm-state", repo: "o/pf", state: { holder: "bob", tickAt: 5 } });
    bob.send({ type: "tm-state", state: {} }); // no repo: dropped
    await waitFor(() => got.length === 1, "tm-state");
    expect(got[0]).toEqual(["bob", { type: "tm-state", repo: "o/pf", state: { holder: "bob", tickAt: 5 } }]);
  });
});

describe("voice: summarize (issue #178)", () => {
  it("asks the project's triagemaster first and resolves with its text", async () => {
    await start({ preferred: (tab) => (tab === "pf" ? ["tm"] : []) });
    const other = await host("aaa");
    const tm = await host("tm");
    await waitFor(() => voice.liveAt("tm") !== null && voice.liveAt("aaa") !== null, "hosts");
    const p = voice.summarize("pf", "WRITE BULLETS");
    const req = await tm.next("summarize");
    expect(req.prompt).toBe("WRITE BULLETS");
    await other.none("summarize");
    tm.send({ type: "summary", id: req.id, text: "- Map is playable" });
    expect(await p).toBe("- Map is playable");
  });
  it("rejects with no host, on a host error, on a drop, and on the timeout", async () => {
    await start();
    await expect(voice.summarize("pf", "x")).rejects.toThrow(/no voice host/);
    const a = await host("a");
    await waitFor(() => voice.liveAt("a") !== null, "a");
    const failing = voice.summarize("pf", "x");
    const r1 = await a.next("summarize");
    a.send({ type: "summary", id: r1.id, error: "claude exited 1" });
    await expect(failing).rejects.toThrow("claude exited 1");
    const hung = voice.summarize("pf", "x", 50);
    await a.next("summarize");
    await expect(hung).rejects.toThrow(/in time/);
    const dropped = voice.summarize("pf", "x", 5000);
    await a.next("summarize");
    a.ws.terminate();
    await expect(dropped).rejects.toThrow(/disconnected/);
  });
  it("ignores an answer from a host that was not asked", async () => {
    await start({ preferred: () => ["a"] });
    const a = await host("a");
    const b = await host("b");
    await waitFor(() => voice.liveAt("b") !== null, "b");
    const p = voice.summarize("pf", "x", 200);
    const r = await a.next("summarize");
    b.send({ type: "summary", id: r.id, text: "forged" });
    await expect(p).rejects.toThrow(/in time/);
  });
});
