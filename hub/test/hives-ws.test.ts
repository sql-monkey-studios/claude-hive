// The hive machine frames on the existing machine websocket (issue #326): `report`, `fire` and `claim` in, `live`,
// `claim-result` and `protocol-error` out, with the same `Authorization: GitHub <token>` sign-in. A login that is not on
// the old roster may connect only as a hive machine: its hello is refused. Roster connections behave as before.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { HubDb } from "../src/server/db.js";
import { askContext } from "../src/server/chat.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { HiveProtocol } from "../src/server/hives/protocol.js";
import { VoiceHub, type VoiceOptions } from "../src/server/voice.js";
import type { HubToMachine } from "../src/shared/core/protocol.js";
import type { StudioState } from "../src/shared/types.js";

const HIVE = "acme/acme-hive";
const studio: StudioState = { accounts: [], triagemasters: [], stack: [], activity: [] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: Server;
let voice: VoiceHub;
let url: string;
let sockets: WebSocket[];
let collaborators: Set<string>;
let githubDown: boolean;
let verified: string[];

async function start(opts: Partial<VoiceOptions> = {}, machines = true) {
  const db = new HubDb(":memory:");
  const membership = {
    isMember: async (_hive: string, login: string) => (githubDown ? { ok: false as const, error: "GitHub answered 502" } : { ok: true as const, value: collaborators.has(login.toLowerCase()) }),
  };
  const protocol = new HiveProtocol({
    hives: [HIVE],
    store: new LiveStore(db.raw),
    membership,
    decisions: { get: async () => ({ decisions: { name: "Acme", release: "v2.0.0", ntfyTopic: null, projects: [], accounts: { ann: { succession: 1, paused: false } } }, error: null }) },
    changed: () => void voice.pushLive(),
  });
  voice = new VoiceHub({
    chat: db.chat,
    token: null,
    weekly: () => new Map(),
    context: (tab, replyId) => askContext({ hiveName: "h", studioName: "s" }, { state: () => null, studioState: () => studio }, db.chat, tab, replyId),
    // the token is the login it signs in as; "bad" is no login
    verifyGitHub: async (t) => {
      verified.push(t);
      return t === "bad" ? null : t.replace(/^tok-/, "");
    },
    members: () => new Set(["tk"]),
    helloMs: 300,
    ...(machines
      ? {
          machines: {
            admit: (l) => protocol.admit(l),
            handle: (l, m, id) => protocol.handle(l, m, id),
            live: (l, id) => protocol.liveFor(l, id),
            channel: (l, m) => protocol.channel(l, m),
            memberOf: (h, l) => protocol.memberOf(h, l),
          },
        }
      : {}),
    ...opts,
  });
  server = createServer((_req, res) => res.end("ok"));
  voice.attach(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/voice/ws`;
  return protocol;
}

beforeEach(() => {
  sockets = [];
  collaborators = new Set(["ann", "tk"]);
  githubDown = false;
  verified = [];
});
afterEach(async () => {
  for (const s of sockets) s.terminate();
  voice?.stop();
  await new Promise((r) => server?.close(r));
});

/** connect with a GitHub token: the open socket and its inbox, or the HTTP status the upgrade was refused with */
async function connect(token: string): Promise<{ ws: WebSocket; inbox: unknown[]; closed: () => { code: number; reason: string } | null } | number> {
  const ws = new WebSocket(url, { headers: { Authorization: `GitHub ${token}` } });
  sockets.push(ws);
  const inbox: unknown[] = [];
  let closed: { code: number; reason: string } | null = null;
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  ws.on("close", (code, reason) => (closed = { code, reason: String(reason) }));
  // a refused upgrade is asserted through its status below; terminating it in afterEach then emits this error
  ws.on("error", (e) => {
    if (!/closed before the connection was established/.test(e.message)) throw e;
  });
  return new Promise((resolve) => {
    ws.once("open", () => resolve({ ws, inbox, closed: () => closed }));
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
  });
}

async function next<T extends HubToMachine["type"]>(inbox: unknown[], type: T): Promise<Extract<HubToMachine, { type: T }>> {
  for (let i = 0; i < 300; i++) {
    const k = inbox.findIndex((m) => (m as { type: string }).type === type);
    if (k >= 0) return inbox.splice(k, 1)[0] as never;
    await sleep(10);
  }
  throw new Error(`no ${type}`);
}

const report = (machineId: string, login: string) => ({ type: "report", machineId, release: "v2.0.0", at: 1, accounts: [{ login, hives: [HIVE], live: true, usage: null }], children: [], checks: [] });

describe("hive machine frames on /voice/ws", () => {
  it("admits a hive member who is not on the roster: report in, live out, and the token is not kept", async () => {
    await start();
    const c = await connect("tok-ann");
    if (typeof c === "number") throw new Error(`refused ${c}`);
    c.ws.send(JSON.stringify(report("m1", "ann")));
    const live = await next(c.inbox, "live");
    expect(live.hives).toEqual([{ hive: HIVE, tm: { login: "ann", machineId: "m1", since: expect.any(Number), why: "succession" }, assignments: [{ login: "ann", machineId: "m1" }], pausedNow: { projects: [], accounts: [] }, upgradeTarget: "v2.0.0", error: null, usage: {}, noWorkflowScope: [] }]);
    // past the hello deadline: a hive machine needs no hello
    await sleep(400);
    expect(c.closed()).toBeNull();
    expect(JSON.stringify(voice.status())).not.toMatch(/ann/);
  });

  it("refuses the hello of a login admitted only as a hive machine, so it never becomes a voice host", async () => {
    await start();
    const c = await connect("tok-ann");
    if (typeof c === "number") throw new Error(`refused ${c}`);
    c.ws.send(JSON.stringify({ type: "hello", handle: "ann", version: "x" }));
    for (let i = 0; i < 100 && !c.closed(); i++) await sleep(10);
    expect(c.closed()).toEqual({ code: 1008, reason: "not on the roster" });
  });

  it("refuses a login that is neither on the roster nor a hive member (401), and answers 503 when membership cannot be checked", async () => {
    await start();
    expect(await connect("tok-mallory")).toBe(401);
    expect(await connect("bad")).toBe(401);
    githubDown = true;
    expect(await connect("tok-ann")).toBe(503);
  });

  it("keeps a roster member's connection as it was: hello works, and the same socket may also report", async () => {
    await start();
    const c = await connect("tok-tk");
    if (typeof c === "number") throw new Error(`refused ${c}`);
    c.ws.send(JSON.stringify({ type: "hello", handle: "tk", version: "x" }));
    expect(await next(c.inbox, "presence" as never)).toMatchObject({ type: "presence" });
    c.ws.send(JSON.stringify(report("m9", "tk")));
    expect((await next(c.inbox, "live")).hives[0]).toMatchObject({ tm: { login: "tk", machineId: "m9" } });
  });

  it("#674: a FIRE is kept under the machine its connection reports as", async () => {
    const protocol = await start();
    const c = await connect("tok-ann");
    if (typeof c === "number") throw new Error(`refused ${c}`);
    c.ws.send(JSON.stringify(report("m1", "ann")));
    await next(c.inbox, "live");
    c.ws.send(JSON.stringify({ type: "fire", hive: HIVE, key: "D01|machine", text: "old system" }));
    for (let i = 0; i < 300 && !(await protocol.view(HIVE)).fires.length; i++) await sleep(10);
    expect((await protocol.view(HIVE)).fires.map((f) => f.key)).toEqual(["machine:D01|machine@m1"]);
  });

  it("answers a claim, and refuses an account live on another machine", async () => {
    await start();
    const a = await connect("tok-ann");
    const b = await connect("tok-tk");
    if (typeof a === "number" || typeof b === "number") throw new Error("refused");
    a.ws.send(JSON.stringify({ type: "claim", login: "ann", machineId: "m1" }));
    expect(await next(a.inbox, "claim-result")).toEqual({ type: "claim-result", login: "ann", machineId: "m1", ok: true });
    a.ws.send(JSON.stringify(report("m1", "ann")));
    await next(a.inbox, "live");
    b.ws.send(JSON.stringify({ type: "claim", login: "ann", machineId: "m2" }));
    expect(await next(b.inbox, "claim-result")).toEqual({ type: "claim-result", login: "ann", machineId: "m2", ok: false, heldBy: "m1", error: "ann is live on machine m1" });
  });

  it("answers a malformed frame with a protocol-error instead of dropping it", async () => {
    await start();
    const c = await connect("tok-ann");
    if (typeof c === "number") throw new Error("refused");
    c.ws.send(JSON.stringify({ type: "report", machineId: "m1" }));
    const e = await next(c.inbox, "protocol-error");
    expect(e.about).toBe("report");
    expect(e.error).toMatch(/release must be/);
  });

  it("answers hive frames with a protocol-error on a hub that serves no hives, and admits only the roster there", async () => {
    await start({}, false);
    expect(await connect("tok-ann")).toBe(401);
    const c = await connect("tok-tk");
    if (typeof c === "number") throw new Error("refused");
    c.ws.send(JSON.stringify(report("m1", "tk")));
    expect(await next(c.inbox, "protocol-error")).toEqual({ type: "protocol-error", about: "report", error: "this hub does not take hive machine frames" });
  });

  it("#383: a member's channel message is acked to its sender and relayed to another member's machine, not back to the sender", async () => {
    await start();
    const a = await connect("tok-ann");
    const b = await connect("tok-tk");
    if (typeof a === "number" || typeof b === "number") throw new Error("refused");
    b.ws.send(JSON.stringify(report("m2", "tk")));
    await next(b.inbox, "live");
    a.ws.send(JSON.stringify(report("m1", "ann")));
    await next(a.inbox, "live");
    a.ws.send(JSON.stringify({ type: "channel", id: "c1", hive: HIVE, kind: "INFO", to: null, ref: null, text: "stall on #7" }));
    expect(await next(a.inbox, "channel-ack")).toEqual({ type: "channel-ack", id: "c1", ok: true });
    expect(await next(b.inbox, "channel")).toMatchObject({ type: "channel", id: "c1", hive: HIVE, from: "ann", kind: "INFO", to: null, text: "stall on #7" });
    await sleep(100);
    expect(a.inbox.some((m) => (m as { type: string }).type === "channel")).toBe(false);
  });

  it("#383: a machine whose account is no longer a member of the hive is not sent its messages", async () => {
    await start();
    const a = await connect("tok-ann");
    const b = await connect("tok-tk");
    if (typeof a === "number" || typeof b === "number") throw new Error("refused");
    b.ws.send(JSON.stringify(report("m2", "tk")));
    await next(b.inbox, "live");
    a.ws.send(JSON.stringify(report("m1", "ann")));
    await next(a.inbox, "live");
    collaborators.delete("tk");
    a.ws.send(JSON.stringify({ type: "channel", id: "c2", hive: HIVE, kind: "INFO", to: null, ref: null, text: "for members only" }));
    expect(await next(a.inbox, "channel-ack")).toEqual({ type: "channel-ack", id: "c2", ok: true });
    await sleep(100);
    expect(b.inbox.some((m) => (m as { type: string }).type === "channel")).toBe(false);
  });

  it("pushes live to reporting machines when a hive's TM changes", async () => {
    const protocol = await start();
    const a = await connect("tok-ann");
    const b = await connect("tok-tk");
    if (typeof a === "number" || typeof b === "number") throw new Error("refused");
    b.ws.send(JSON.stringify(report("m2", "tk")));
    expect((await next(b.inbox, "live")).hives[0]!.tm).toMatchObject({ login: "tk" });
    a.ws.send(JSON.stringify(report("m1", "ann")));
    // ann is first in succession: tk's machine is told without asking
    for (let i = 0; i < 100; i++) {
      const l = b.inbox.find((m) => (m as HubToMachine).type === "live" && (m as { hives: { tm: { login: string } | null }[] }).hives[0]?.tm?.login === "ann");
      if (l) return;
      await sleep(10);
    }
    throw new Error(`tk's machine was not told ann is TM: ${JSON.stringify(b.inbox)} ${JSON.stringify(await protocol.live(HIVE))}`);
  });
});
