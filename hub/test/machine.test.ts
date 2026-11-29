// The hub machine channel (issue #135): the store takes a runner's hive-msg.sh send, shows it in the Hive log (never chat), claims
// the ntfy twin of a dual-published message, counts accounts still on ntfy only, and the voice hub acks, fans out, replays and
// rate-limits.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { HubDb } from "../src/server/db.js";
import { askContext } from "../src/server/chat.js";
import type { Account, GhIssue, GitHub } from "../src/server/github.js";
import { HubStore } from "../src/server/store.js";
import { VoiceHub, type VoiceOptions } from "../src/server/voice.js";
import type { ChannelMessage, HubToHost, StudioState } from "../src/shared/types.js";

const accounts: Account[] = [
  { handle: "tk", displayName: "TK", rank: 1, reserve: false },
  { handle: "sam", displayName: "Sam", rank: 2, reserve: false },
];
const issues: GhIssue[] = [];
const fakeGitHub = {
  roster: async () => accounts,
  openIssues: async () => issues,
  epics: async () => [],
  recentMerges: async () => [],
  file: async () => undefined,
} as unknown as GitHub;
const config = { hiveName: "h", studioName: "s", projects: [{ id: "pf", name: "Pickfight", repo: "o/pf", topicEnv: "T" }, { id: "gm", name: "Game", repo: "o/game", topicEnv: "G" }] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let stores: HubStore[] = [];
afterEach(() => {
  for (const s of stores) s.stop();
  stores = [];
});

function ntfyFetch(lines: () => string[]): typeof fetch {
  return (async () => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({ start: (c) => void c.enqueue(enc.encode(lines().join("\n") + "\n")) });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
}
async function makeStore(lines: () => string[] = () => [JSON.stringify({ event: "open" })], db = new HubDb(":memory:")) {
  const store = new HubStore({ config, db, github: fakeGitHub, topics: { pf: "secret-topic" }, fetchImpl: ntfyFetch(lines) });
  stores.push(store);
  await store.start();
  await sleep(30);
  return { store, db };
}

describe("HubStore machine channel", () => {
  it("stores a runner's message under a hv- id as the connection's handle, in the Hive log, and fires the channel listeners", async () => {
    const { store, db } = await makeStore();
    const heard: ChannelMessage[] = [];
    store.onChannelMessage((_p, m) => heard.push(m));
    const r = store.machineMessage("TK", "O/PF", "m1", "ASK", "@sam look\n at this");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.msg).toMatchObject({ id: "hv-tk-m1", from: "TK", type: "ASK", text: "@sam look  at this" });
    expect(heard).toHaveLength(1);
    expect(store.state("pf")!.stream.map((m) => [m.from, m.type, m.text])).toContainEqual(["TK", "ASK", "@sam look  at this"]);
    // a resend of the same id is acked again and stored once
    const again = store.machineMessage("TK", "o/pf", "m1", "ASK", "@sam look at this");
    expect(again).toMatchObject({ ok: true, msg: null });
    expect(db.messagesSince("pf", 0)).toHaveLength(1);
    expect(heard).toHaveLength(1);
  });

  it("refuses a handle off the roster, an unknown repo, a bad type or id, and empty text; caps text at 300", async () => {
    const { store, db } = await makeStore();
    expect(store.machineMessage("mallory", "o/pf", "m1", "ASK", "x")).toEqual({ ok: false, error: "not on the roster" });
    expect(store.machineMessage("tk", "o/other", "m1", "ASK", "x")).toEqual({ ok: false, error: "unknown repo" });
    expect(store.machineMessage("tk", "o/pf", "m1", "TICK", "x")).toEqual({ ok: false, error: "bad type" });
    expect(store.machineMessage("tk", "o/pf", "m1", "ROOT", "x")).toEqual({ ok: false, error: "bad type" });
    expect(store.machineMessage("tk", "o/pf", "../x", "ASK", "x")).toEqual({ ok: false, error: "bad id" });
    expect(store.machineMessage("tk", "o/pf", "m2", "ASK", "  ")).toEqual({ ok: false, error: "empty" });
    expect(store.machineMessage("tk", "o/pf", "m3", "HELLO", "")).toMatchObject({ ok: true });
    store.machineMessage("tk", "o/pf", "m4", "INFO", "y".repeat(900));
    expect(db.messagesSince("pf", 0).find((m) => m.id === "hv-tk-m4")!.text).toHaveLength(300);
  });

  it("a beacon sent over the machine channel is a beacon: latestUsage reads it", async () => {
    const { store } = await makeStore();
    const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    store.machineMessage("tk", "o/pf", "u1", "USAGE", `12% 34% 2099-01-01T00:00:00Z r5=2099-01-01T00:00:00Z agents=2 at=${now}`);
    expect(store.latestUsage().get("tk")).toMatchObject({ fiveHour: 12, weekly: 34, agents: 2 });
  });

  it("the ntfy copy of a dual-published message is that message: claimed once, genuine repeats kept", async () => {
    const now = Math.floor(Date.now() / 1000);
    const ev = (id: string, message: string) => JSON.stringify({ id, time: now, event: "message", message });
    let feed: string[] = [];
    const { store, db } = await makeStore(() => feed);
    store.machineMessage("tk", "o/pf", "a", "ASK", "dual one");
    store.machineMessage("tk", "o/pf", "b", "CLAIM", "7");
    store.machineMessage("tk", "o/pf", "c", "CLAIM", "7"); // a genuine second CLAIM 7
    feed = [ev("n1", "tk ASK dual one [s1/100]"), ev("n2", "tk CLAIM 7 [s2/100]"), ev("n3", "tk CLAIM 7 [s3/100]"), ev("n4", "tk CLAIM 7 [s4/100]"), ev("n5", "sam INFO ntfy only [s1/100]")];
    // a fresh follower reads the feed from the top
    const store2 = new HubStore({ config, db, github: fakeGitHub, topics: { pf: "secret-topic" }, fetchImpl: ntfyFetch(() => feed) });
    stores.push(store2);
    await store2.start();
    await sleep(80);
    const rows = db.messagesSince("pf", 0).map((m) => `${m.id.startsWith("hv-") ? "hub" : "ntfy"} ${m.from} ${m.type} ${m.text}`);
    expect(rows.filter((r) => r.includes("dual one"))).toEqual(["hub tk ASK dual one"]);
    expect(rows.filter((r) => r.includes("CLAIM 7"))).toHaveLength(3); // 2 hub + the one ntfy CLAIM with no twin left
    expect(rows).toContain("ntfy sam INFO ntfy only"); // an old machine's ntfy-only message is stored as before
  });

  it("an ntfy copy beyond 5 minutes of a hub message is not its twin", async () => {
    const db = new HubDb(":memory:");
    db.addMessage("pf", { id: "hv-tk-a", time: 1000, from: "tk", type: "ASK", text: "same" });
    expect(db.takeTwin("pf", { id: "n1", time: 1400, from: "tk", type: "ASK", text: "same" })).toBe(false);
    expect(db.takeTwin("pf", { id: "n2", time: 1299, from: "TK", type: "ASK", text: "same" })).toBe(true);
    expect(db.takeTwin("pf", { id: "n3", time: 1299, from: "tk", type: "ASK", text: "same" })).toBe(false); // already claimed
  });

  it("B1: copies carrying the sender's id pair by id, not by content: a genuine repeat of the same text is never eaten", async () => {
    const db = new HubDb(":memory:");
    db.addMessage("pf", { id: "hv-tk-1764-1", time: 1000, from: "tk", type: "RELEASE", text: "42" });
    // an hour later the same words go over ntfy only, under another id: not the twin of the hub row
    expect(db.takeTwin("pf", { id: "n1", time: 4600, from: "tk", type: "RELEASE", text: "42", mid: "1764-2" })).toBe(false);
    // within the window but with a different id: still not a twin
    expect(db.takeTwin("pf", { id: "n2", time: 1001, from: "tk", type: "RELEASE", text: "42", mid: "1764-9" })).toBe(false);
    // its own id pairs it, however far apart the clocks (a replayed or late copy)
    expect(db.takeTwin("pf", { id: "n3", time: 9999, from: "TK", type: "RELEASE", text: "42", mid: "1764-1" })).toBe(true);
    expect(db.takeTwin("pf", { id: "n4", time: 1001, from: "tk", type: "RELEASE", text: "42", mid: "1764-1" })).toBe(false); // claimed once
  });

  it("B1: a copy without an id (an old sender) pairs only within 300 s", async () => {
    const db = new HubDb(":memory:");
    db.addMessage("pf", { id: "hv-tk-a", time: 1000, from: "tk", type: "HELLO", text: "tk" });
    expect(db.takeTwin("pf", { id: "n1", time: 1000 + 3600, from: "tk", type: "HELLO", text: "tk" })).toBe(false);
    expect(db.takeTwin("pf", { id: "n2", time: 1100, from: "tk", type: "HELLO", text: "tk" })).toBe(true);
  });

  it("B1: the ntfy event's m-<id> tag becomes the message's mid", async () => {
    const { parseNtfyEvent } = await import("../src/server/parse.js");
    expect(parseNtfyEvent({ id: "n", time: 5, event: "message", message: "tk ASK hi [s1/100]", tags: ["m-1764-77"] })).toMatchObject({ mid: "1764-77", text: "hi" });
    expect(parseNtfyEvent({ id: "n", time: 5, event: "message", message: "tk ASK hi", tags: ["warning"] })).not.toHaveProperty("mid");
  });

  it("B4: a twinned ntfy copy is recorded, so a stream reconnect or hub restart does not store it again", async () => {
    const db = new HubDb(":memory:");
    db.addMessage("pf", { id: "hv-tk-a", time: 1000, from: "tk", type: "ASK", text: "x" });
    const copy = { id: "ntfy-1", time: 1001, from: "tk", type: "ASK", text: "x", mid: "a" };
    expect(db.takeTwin("pf", copy)).toBe(true);
    expect(db.lastId("pf")).toBe("ntfy-1"); // the stream resumes after it
    expect(db.takeTwin("pf", copy)).toBe(true); // and if it comes again anyway, it is still a twin, not a new row
    expect(db.messagesSince("pf", 0)).toHaveLength(1);
  });

  it("B4: reconnecting the follower over the same feed stores nothing new", async () => {
    const now = Math.floor(Date.now() / 1000);
    const ev = (id: string, message: string) => JSON.stringify({ id, time: now, event: "message", message, tags: ["m-a1"] });
    let feed: string[] = [];
    const { store, db } = await makeStore(() => feed);
    store.machineMessage("tk", "o/pf", "a1", "ASK", "once");
    feed = [ev("n1", "tk ASK once [s1/100]")];
    const store1 = new HubStore({ config, db, github: fakeGitHub, topics: { pf: "secret-topic" }, fetchImpl: ntfyFetch(() => feed) });
    stores.push(store1);
    await store1.start();
    await sleep(80);
    expect(db.messagesSince("pf", 0)).toHaveLength(1); // the first read claimed the twin
    const heard: ChannelMessage[] = [];
    const store2 = new HubStore({ config, db, github: fakeGitHub, topics: { pf: "secret-topic" }, fetchImpl: ntfyFetch(() => feed) });
    stores.push(store2);
    store2.onChannelMessage((_p, m) => heard.push(m));
    await store2.start();
    await sleep(80);
    expect(db.messagesSince("pf", 0)).toHaveLength(1);
    expect(heard).toEqual([]);
  });

  it("resuming the ntfy stream never uses a machine-channel id", async () => {
    const db = new HubDb(":memory:");
    db.addMessage("pf", { id: "n1", time: 1000, from: "tk", type: "HELLO", text: "" });
    db.addMessage("pf", { id: "hv-tk-a", time: 2000, from: "tk", type: "HELLO", text: "" });
    expect(db.lastId("pf")).toBe("n1");
  });

  it("counts roster accounts whose listener has not said it reads the channel (legacy), per repo, across a restart", async () => {
    const { store, db } = await makeStore();
    expect(store.legacyCount(undefined, "o/pf")).toBe(2);
    store.capable("tk", ["o/pf"]);
    store.capable("mallory", ["o/pf"]); // not on the roster: ignored
    expect(store.legacyCount(undefined, "o/pf")).toBe(1);
    const r = store.machineMessage("tk", "o/pf", "h1", "HELLO", "tk");
    expect(r).toMatchObject({ ok: true, legacy: 1 }); // sam is still on ntfy only
    expect(store.legacyCount("sam", "o/pf")).toBe(0); // the sender itself is not counted against the beacon
    store.capable("sam", ["o/pf"]);
    expect(store.legacyCount(undefined, "o/pf")).toBe(0);
    expect(db.capableHandles("o/pf", 0)).toEqual(new Set(["tk", "sam"]));
  });

  it("B3: capability is per repo: an updated checkout does not vouch for a stale one", async () => {
    const { store } = await makeStore();
    store.capable("tk", ["o/pf"]);
    store.capable("sam", ["o/pf"]);
    expect(store.legacyCount(undefined, "o/pf")).toBe(0);
    expect(store.legacyCount(undefined, "o/game")).toBe(2); // the listener there never reported
    expect(store.machineMessage("tk", "o/game", "h2", "HELLO", "tk")).toMatchObject({ ok: true, legacy: 1 });
    expect(store.machineMessage("tk", "o/pf", "h3", "HELLO", "tk")).toMatchObject({ ok: true, legacy: 0 });
  });

  it("B3: a capability expires without a refresh (a stopped or rolled-back listener)", async () => {
    const { store, db } = await makeStore();
    const now = Math.floor(Date.now() / 1000);
    db.markCapable("tk", ["o/pf"], now - 20 * 60);
    db.markCapable("sam", ["o/pf"], now - 5 * 60);
    expect(store.legacyCount(undefined, "o/pf")).toBe(1); // tk's report is 20 min old: counted as legacy again
    store.capable("tk", ["o/pf"]);
    expect(store.legacyCount(undefined, "o/pf")).toBe(0);
  });

  it("replays the last 2 hours of machine messages, other senders only", async () => {
    const { store, db } = await makeStore();
    const now = Math.floor(Date.now() / 1000);
    db.addMessage("pf", { id: "hv-sam-old", time: now - 3 * 3600, from: "sam", type: "HELLO", text: "sam" });
    db.addMessage("pf", { id: "hv-sam-new", time: now - 60, from: "sam", type: "HELLO", text: "sam" });
    db.addMessage("pf", { id: "hv-tk-mine", time: now - 30, from: "tk", type: "HELLO", text: "tk" });
    db.addMessage("pf", { id: "n9", time: now - 20, from: "sam", type: "INFO", text: "ntfy origin" });
    expect(store.recentMachine("tk").map((m) => [m.id, m.repo])).toEqual([["hv-sam-new", "o/pf"]]);
  });
});

describe("VoiceHub machine channel", () => {
  const TOKEN = "test-token-0123456789";
  const studio: StudioState = { repo: "o/studio", rosterFrom: "studio", accounts: [], triagemasters: [], stack: [], activity: [], source: { ok: true, at: 1, error: null } };
  let server: Server;
  let voice: VoiceHub;
  let url: string;
  const socks: WebSocket[] = [];
  afterEach(async () => {
    for (const s of socks.splice(0)) s.terminate();
    voice?.stop();
    await new Promise((r) => server?.close(r));
  });
  async function start(opts: Partial<VoiceOptions>) {
    const db = new HubDb(":memory:");
    voice = new VoiceHub({
      chat: db.chat,
      token: TOKEN,
      weekly: () => new Map(),
      context: (tab, replyId) => askContext({ hiveName: "h", studioName: "s" }, { state: () => null, studioState: () => studio }, db.chat, tab, replyId),
      ...opts,
    });
    server = createServer((_q, res) => res.end("ok"));
    voice.attach(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/voice/ws`;
  }
  async function host(handle: string) {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    socks.push(ws);
    const got: HubToHost[] = [];
    ws.on("message", (d) => got.push(JSON.parse(String(d)) as HubToHost));
    await new Promise((r, j) => ws.once("open", r).once("error", j));
    ws.send(JSON.stringify({ type: "hello", handle, version: "t" }));
    return {
      got,
      send: (m: unknown) => ws.send(JSON.stringify(m)),
      async next<T extends HubToHost["type"]>(type: T): Promise<Extract<HubToHost, { type: T }>> {
        for (let i = 0; i < 300; i++) {
          const k = got.findIndex((m) => m.type === type);
          if (k >= 0) return got.splice(k, 1)[0] as never;
          await sleep(10);
        }
        throw new Error(`${handle}: no ${type}`);
      },
    };
  }

  it("acks the sender with the legacy count and hands the message to every other runner, never back to the sender", async () => {
    const seen: string[] = [];
    await start({
      onMachine: (h, m) => {
        seen.push(`${h} ${m.repo} ${m.mtype} ${m.text}`);
        return { ok: true, legacy: 1, deliver: { id: `hv-${h}-${m.id}`, repo: m.repo, from: h, mtype: m.mtype, text: m.text, at: 5 } };
      },
    });
    const tk = await host("tk");
    const sam = await host("sam");
    await tk.next("presence"); await sam.next("presence");
    tk.send({ type: "msg", id: "m1", repo: "o/pf", mtype: "HELLO", text: "tk", from: "sam" }); // a claimed `from` is ignored
    expect(await tk.next("msg-ack")).toEqual({ type: "msg-ack", id: "m1", ok: true, legacy: 1 });
    expect(await sam.next("msg")).toEqual({ type: "msg", id: "hv-tk-m1", repo: "o/pf", from: "tk", mtype: "HELLO", text: "tk", at: 5 });
    await sleep(60);
    expect(tk.got.filter((m) => m.type === "msg")).toEqual([]);
    expect(seen).toEqual(["tk o/pf HELLO tk"]);
  });

  it("a refusal, a throw and a resend: nack, nack, ack without a second fan-out", async () => {
    let n = 0;
    await start({
      onMachine: (_h, m) => {
        if (m.text === "boom") throw new Error("db");
        if (m.text === "no") return { ok: false, error: "unknown repo" };
        return { ok: true, legacy: 0, deliver: n++ === 0 ? { id: "hv-x", repo: m.repo, from: "tk", mtype: m.mtype, text: m.text, at: 1 } : null };
      },
    });
    const tk = await host("tk"); const sam = await host("sam");
    await tk.next("presence"); await sam.next("presence");
    tk.send({ type: "msg", id: "a", repo: "o/pf", mtype: "ASK", text: "no" });
    expect(await tk.next("msg-ack")).toMatchObject({ id: "a", ok: false, error: "unknown repo" });
    tk.send({ type: "msg", id: "b", repo: "o/pf", mtype: "ASK", text: "boom" });
    expect(await tk.next("msg-ack")).toMatchObject({ id: "b", ok: false, error: "hub error" });
    tk.send({ type: "msg", id: "c", repo: "o/pf", mtype: "ASK", text: "ok" });
    tk.send({ type: "msg", id: "c", repo: "o/pf", mtype: "ASK", text: "ok" });
    expect((await tk.next("msg-ack")).ok).toBe(true);
    expect((await tk.next("msg-ack")).ok).toBe(true);
    await sam.next("msg");
    await sleep(60);
    expect(sam.got.filter((m) => m.type === "msg")).toEqual([]);
  });

  it("without a machine channel configured, every send is nacked (the sender uses ntfy)", async () => {
    await start({});
    const tk = await host("tk");
    await tk.next("presence");
    tk.send({ type: "msg", id: "a", repo: "o/pf", mtype: "ASK", text: "x" });
    expect(await tk.next("msg-ack")).toMatchObject({ ok: false });
  });

  it("rate-limits one runner per minute, then nacks so the sender falls back to ntfy", async () => {
    await start({ msgPerMin: 3, onMachine: (h, m) => ({ ok: true, legacy: 0, deliver: { id: `hv-${h}-${m.id}`, repo: m.repo, from: h, mtype: m.mtype, text: m.text, at: 1 } }) });
    const tk = await host("tk");
    await tk.next("presence");
    for (let i = 0; i < 5; i++) tk.send({ type: "msg", id: `m${i}`, repo: "o/pf", mtype: "INFO", text: "x" });
    const acks = [];
    for (let i = 0; i < 5; i++) acks.push((await tk.next("msg-ack")).ok);
    expect(acks).toEqual([true, true, true, false, false]);
  });

  it("takes cap frames from a connected runner and replays recent messages at hello", async () => {
    const caps: string[] = [];
    await start({
      onCapable: (h, repos) => caps.push(`${h}:${repos.join(",")}`),
      replay: (h) => (h === "sam" ? [{ type: "msg", id: "hv-tk-1", repo: "o/pf", from: "tk", mtype: "HELLO", text: "tk", at: 9 }] : []),
    });
    const tk = await host("tk");
    await tk.next("presence");
    tk.send({ type: "cap", repos: ["o/pf", "bad repo", 7] }); // junk entries are dropped
    tk.send({ type: "cap" }); // a cap without repos says nothing
    const sam = await host("sam");
    expect(await sam.next("msg")).toEqual({ type: "msg", id: "hv-tk-1", repo: "o/pf", from: "tk", mtype: "HELLO", text: "tk", at: 9, replay: true });
    await sleep(60);
    expect(caps).toEqual(["tk:o/pf"]);
    expect(tk.got.filter((m) => m.type === "msg")).toEqual([]);
  });
});
