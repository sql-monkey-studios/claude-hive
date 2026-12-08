// The site's chat answered by the hive (#376): a question goes to the elected TM's machine as an `ask`, its `answer`
// frames stream back into the chat reply, and nothing else may answer for it.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { HubDb } from "../src/server/db.js";
import { askContext } from "../src/server/chat.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { HiveProtocol } from "../src/server/hives/protocol.js";
import { VoiceHub, fitContext, type VoiceOptions } from "../src/server/voice.js";
import { MAX_ASK_CONTEXT, parseAsk, parseMachineMessage, type AskMsg } from "../src/shared/core/protocol.js";
import type { StudioState } from "../src/shared/types.js";

const HIVE = "acme/acme-hive";
const studio: StudioState = { repo: "o/studio", rosterFrom: "studio", accounts: [], triagemasters: [], stack: [], activity: [], source: { ok: true, at: 1, error: null } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: Server;
let voice: VoiceHub;
let db: HubDb;
let url: string;
let sockets: WebSocket[];
let logs: string[];
let tm: { hive: string; login: string; machineId: string } | null;
let now: number;

async function start(opts: Partial<VoiceOptions> = {}) {
  db = new HubDb(":memory:");
  const protocol = new HiveProtocol({
    hives: [HIVE],
    store: new LiveStore(db.raw),
    membership: { isMember: async () => ({ ok: true as const, value: true }) },
    decisions: { get: async () => ({ decisions: { name: "Acme", release: "v2.0.0", ntfyTopic: null, projects: [], accounts: { ann: { succession: 1, paused: false }, bob: { succession: 2, paused: false } } }, error: null }) },
    changed: () => void voice.pushLive(),
  });
  voice = new VoiceHub({
    chat: db.chat,
    token: null,
    weekly: () => new Map(),
    context: (tab, replyId) => askContext({ hiveName: "h", studioName: "s" }, { state: () => null, studioState: () => studio }, db.chat, tab, replyId),
    machineContext: () => ({ hive: { id: HIVE, machines: ["m1"] } }),
    chatTm: () => tm,
    verifyGitHub: async (t) => t.replace(/^tok-/, ""),
    members: () => new Set(["tk"]),
    helloMs: 300,
    now: () => now,
    log: (l) => logs.push(l),
    machines: { admit: (l) => protocol.admit(l), handle: (l, m) => protocol.handle(l, m), live: (l, id) => protocol.liveFor(l, id) },
    ...opts,
  });
  server = createServer((_req, res) => res.end("ok"));
  voice.attach(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/voice/ws`;
}

beforeEach(() => {
  sockets = [];
  logs = [];
  now = 1_800_000_000_000;
  tm = { hive: HIVE, login: "ann", machineId: "m1" };
});
afterEach(async () => {
  for (const s of sockets) s.terminate();
  voice?.stop();
  await new Promise((r) => server?.close(r));
});

interface Machine {
  ws: WebSocket;
  inbox: any[];
  next(type: string): Promise<any>;
  none(type: string, ms?: number): Promise<void>;
  send(m: unknown): void;
}

async function machine(login: string, machineId: string, asks = true): Promise<Machine> {
  const ws = new WebSocket(url, { headers: { Authorization: `GitHub tok-${login}` } });
  sockets.push(ws);
  const inbox: any[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  await new Promise((r, j) => ws.once("open", r).once("error", j));
  const m: Machine = {
    ws,
    inbox,
    async next(type) {
      for (let i = 0; i < 300; i++) {
        const k = inbox.findIndex((x) => x.type === type);
        if (k >= 0) return inbox.splice(k, 1)[0];
        await sleep(10);
      }
      throw new Error(`${login}: no ${type}`);
    },
    async none(type, ms = 120) {
      await sleep(ms);
      expect(inbox.filter((x) => x.type === type)).toEqual([]);
    },
    send: (x) => ws.send(JSON.stringify(x)),
  };
  // an older core omits `asks`: it reports, but is never handed an ask (#376)
  m.send({ type: "report", machineId, release: "v2.0.0", at: 1, accounts: [{ login, hives: [HIVE], live: true, usage: null }], children: [], checks: [], ...(asks ? { asks: true } : {}) });
  await m.next("live");
  return m;
}

const reply = (id: string) => db.chat.get(id)!;
async function waitFor(cond: () => boolean, what: string) {
  for (let i = 0; i < 300; i++) {
    if (cond()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("chat asks to the TM's machine (#376)", () => {
  it("routes a question to the TM's machine and streams its answer into the reply", async () => {
    await start();
    const m = await machine("ann", "m1");
    const { reply: r } = voice.submit("tk", "what is Austin's machine doing?", "studio");
    const ask: AskMsg = await m.next("ask");
    expect(ask).toMatchObject({ type: "ask", id: r.id, hive: HIVE, kind: "chat", tab: "studio", from: "tk", text: "what is Austin's machine doing?" });
    expect(ask.context).toMatchObject({ hive: { id: HIVE } });
    expect(parseAsk(ask).ok).toBe(true);
    expect(reply(r.id)).toMatchObject({ status: "answering", host: "ann" });
    m.send({ type: "answer", id: r.id, delta: "Austin's machine " });
    await waitFor(() => reply(r.id).text.length > 0, "first delta");
    m.send({ type: "answer", id: r.id, delta: "is building #12." });
    m.send({ type: "answer", id: r.id, done: "Austin's machine is building #12." });
    await waitFor(() => reply(r.id).status === "done", "done");
    expect(reply(r.id).text).toBe("Austin's machine is building #12.");
  });

  it("an error answer is the reply's error", async () => {
    await start();
    const m = await machine("ann", "m1");
    const { reply: r } = voice.submit("tk", "hello", "studio");
    await m.next("ask");
    m.send({ type: "answer", id: r.id, error: "claude exited 1" });
    await waitFor(() => reply(r.id).status === "error", "error");
    expect(reply(r.id).text).toContain("claude exited 1");
  });

  it("never asks a machine that is not the TM's, and the question waits", async () => {
    await start();
    const other = await machine("bob", "m2");
    const { reply: r } = voice.submit("tk", "hello", "studio");
    await other.none("ask");
    expect(reply(r.id).status).toBe("queued");
  });

  it("the same login on another machine is not the TM's machine", async () => {
    await start();
    const wrong = await machine("ann", "m9");
    voice.submit("tk", "hello", "studio");
    await wrong.none("ask");
  });

  it("an answer for an ask that went to another connection is dropped", async () => {
    await start();
    const m = await machine("ann", "m1");
    const other = await machine("bob", "m2");
    const { reply: r } = voice.submit("tk", "hello", "studio");
    await m.next("ask");
    other.send({ type: "answer", id: r.id, done: "forged" });
    await sleep(150);
    expect(reply(r.id).status).toBe("answering");
    expect(reply(r.id).text).not.toContain("forged");
    expect(logs.some((l) => /answer .* is for no ask in flight/.test(l))).toBe(true);
  });

  it("an answer for an id nobody asked is dropped", async () => {
    await start();
    const m = await machine("ann", "m1");
    m.send({ type: "answer", id: "nope", done: "x" });
    await sleep(100);
    expect(logs.some((l) => /answer nope .* dropped/.test(l))).toBe(true);
  });

  it("a malformed answer (two of delta/done/error) is a protocol error, not an answer", async () => {
    await start();
    const m = await machine("ann", "m1");
    const { reply: r } = voice.submit("tk", "hello", "studio");
    await m.next("ask");
    m.send({ type: "answer", id: r.id, delta: "a", done: "b" });
    await m.next("protocol-error");
    expect(reply(r.id).status).toBe("answering");
  });

  it("gives up on an ask the machine never answers", async () => {
    await start();
    const m = await machine("ann", "m1");
    const { reply: r } = voice.submit("tk", "hello", "studio");
    await m.next("ask");
    now += 7 * 60_000;
    voice.expireAsks();
    await waitFor(() => reply(r.id).status !== "answering", "give up");
    expect(["error", "queued"]).toContain(reply(r.id).status);
  });

  it("a summary goes to the TM's machine as a toolless ask and resolves with its done text", async () => {
    await start();
    const m = await machine("ann", "m1");
    const p = voice.summarize("studio", "Summarise the week");
    const ask = await m.next("ask");
    expect(ask).toMatchObject({ kind: "summary", text: "Summarise the week", hive: HIVE });
    m.send({ type: "answer", id: ask.id, done: "A good week." });
    await expect(p).resolves.toBe("A good week.");
  });
});

describe("ask frames", () => {
  const ask = (over: Record<string, unknown> = {}) => ({ type: "ask", id: "a-1", hive: HIVE, kind: "chat", tab: "studio", from: "tk", text: "hi", context: {}, ...over });
  it("a report says whether its core answers asks: absent is an older core, true is kept, anything else is refused", () => {
    const base = { type: "report", machineId: "m1", release: "v2.0.0", at: 1, accounts: [], children: [], checks: [] };
    const older = parseMachineMessage(base);
    expect(older.ok).toBe(true);
    expect(older.ok && "asks" in older.value).toBe(false);
    const newer = parseMachineMessage({ ...base, asks: true });
    expect(newer.ok && newer.value).toMatchObject({ type: "report", asks: true });
    expect(parseMachineMessage({ ...base, asks: "yes" }).ok).toBe(false);
  });
  it("an older core that never advertises asks is passed over for the TM's chat and summaries", async () => {
    await start();
    const old = await machine("ann", "m1", false);
    const { reply: r } = voice.submit("tk", "hello", "studio");
    await old.none("ask");
    expect(reply(r.id).status).toBe("queued");
    const p = expect(voice.summarize("studio", "Summarise", 50)).rejects.toThrow("no voice host connected");
    await old.none("ask");
    await p;
  });
  it("parseAsk accepts a good ask and refuses bad ids, tabs, oversize text and context", () => {
    expect(parseAsk(ask()).ok).toBe(true);
    expect(parseAsk(ask({ id: "../x" })).ok).toBe(false);
    expect(parseAsk(ask({ tab: "a/b" })).ok).toBe(false);
    expect(parseAsk(ask({ text: "x".repeat(8001) })).ok).toBe(false);
    expect(parseAsk(ask({ kind: "weird" })).ok).toBe(false);
    expect(parseAsk(ask({ context: "no" })).ok).toBe(false);
    expect(parseAsk(ask({ context: { big: "x".repeat(MAX_ASK_CONTEXT) } })).ok).toBe(false);
  });
  it("answers need exactly one of delta, done, error", () => {
    expect(parseMachineMessage({ type: "answer", id: "a", delta: "x" }).ok).toBe(true);
    expect(parseMachineMessage({ type: "answer", id: "a" }).ok).toBe(false);
    expect(parseMachineMessage({ type: "answer", id: "a", done: "x", error: "y" }).ok).toBe(false);
  });
  it("fitContext halves the longest list, oldest first, and says it did", () => {
    const ctx = { history: Array.from({ length: 100 }, (_, i) => `m${i}-${"x".repeat(50)}`), small: [1, 2] };
    const fit = fitContext(ctx, 1500) as any;
    expect(JSON.stringify(fit).length).toBeLessThan(1700);
    expect(fit.trimmed).toMatch(/cut to fit/);
    expect(fit.history.at(-1)).toMatch(/^m99-/);
    expect(fitContext({ a: [1] }, 1500)).toEqual({ a: [1] });
  });
});
