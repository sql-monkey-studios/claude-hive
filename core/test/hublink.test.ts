// The daemon's link to the hub (#326 machine side): connections, claims, reports, live state and FIREs, against a
// fake hub. Every way a report can fail to land must show as an error (check H02), never as silence.
import { describe, expect, it } from "vitest";
import { HubLink, wsConnect, wsUrl, type Connect, type SocketEvents } from "../src/hublink.js";
import { out } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { writeJson } from "../src/io/types.js";
import type { HiveConfig, MachineConfig } from "../src/shared/config.js";
import { ACTIVITY_MIN_MS, type LiveHive } from "../src/shared/protocol.js";
import type { TickStatus } from "../src/daemon.js";
import { ok, type Result } from "../src/result.js";
import { usageFile } from "../src/usage.js";
import { HIVE, P, world } from "./helpers.js";
import { TM_FRESH_MS } from "../src/resolve.js";
import { CHANNEL_RESEND_MS, OUTBOX_EXPIRE_MS, ackFile, outboxFile, readInbox } from "../src/channel.js";
import { readJson } from "../src/io/types.js";

const OTHER = "acme/side-hive";

interface FakeSock {
  url: string;
  headers: Record<string, string>;
  on: SocketEvents;
  sent: any[];
  closed: boolean;
}

/** a fake hub: records every socket; `auto` opens it and answers claims at once */
function fakeHub(auto: { claim?: (login: string) => { ok: boolean; heldBy?: string } } | null = { claim: () => ({ ok: true }) }) {
  const socks: FakeSock[] = [];
  const connect: Connect = (url, headers, on) => {
    const s: FakeSock = { url, headers, on, sent: [], closed: false };
    socks.push(s);
    if (auto)
      queueMicrotask(() => {
        on.open();
        const claim = s.sent.find((m) => m.type === "claim");
        if (claim && auto.claim) on.message(JSON.stringify({ type: "claim-result", login: claim.login, machineId: claim.machineId, ...auto.claim(claim.login) }));
      });
    return {
      send: (d) => {
        if (s.closed) return { ok: false, error: "the connection is not open" };
        s.sent.push(JSON.parse(d));
        return ok(undefined);
      },
      close: () => {
        s.closed = true;
      },
    };
  };
  return { socks, connect };
}

const hiveCfg = (id: string, hubUrl = "https://hub.example"): HiveConfig => ({
  id,
  settings: { name: id, hubUrl, release: "v2.0.0", autoUpgrade: false, ntfyTopic: null },
  projects: [],
  accounts: {},
});

const machine = (accounts: MachineConfig["accounts"]): MachineConfig => ({ version: 1, machineId: "m-1", accounts });
const status = (): TickStatus => ({ at: 5, release: "v2.0.0", actions: [], results: [{ id: "M01", scope: "machine", status: "PASS", detail: "" }], undelivered: [] });
const liveHive = (hive: string): LiveHive => ({ hive, tm: { login: "alice", machineId: "m-1", since: 1 }, assignments: [{ login: "alice", machineId: "m-1" }], pausedNow: null, upgradeTarget: "v2.0.0", error: null });

function setup(hub = fakeHub(), accounts: MachineConfig["accounts"] = [{ login: "alice", claudeConfigDir: "~", hives: [HIVE] }]) {
  const io = world();
  io.on("gh auth token --user bob", out("tok-bob\n"));
  const link = new HubLink(io, P, new GhAs(io), hub.connect, 50);
  const configs = new Map<string, Result<HiveConfig>>([
    [HIVE, ok(hiveCfg(HIVE))],
    [OTHER, ok(hiveCfg(OTHER, "https://other-hub.example"))],
  ]);
  return { io, link, hub, configs, m: machine(accounts) };
}

describe("hub link", () => {
  it("one connection per account, signed in with that account's own token, claiming it for this machine", async () => {
    const { link, hub, configs, m } = setup(fakeHub(), [
      { login: "alice", claudeConfigDir: "~", hives: [HIVE] },
      { login: "bob", claudeConfigDir: "~", hives: [HIVE] },
    ]);
    await link.sync(m, configs);
    expect(hub.socks.map((s) => [s.url, s.headers.Authorization])).toEqual([
      ["wss://hub.example/voice/ws", "GitHub tok-alice"],
      ["wss://hub.example/voice/ws", "GitHub tok-bob"],
    ]);
    expect(hub.socks.map((s) => s.sent[0])).toEqual([
      { type: "claim", login: "alice", machineId: "m-1" },
      { type: "claim", login: "bob", machineId: "m-1" },
    ]);
    expect(link.claimed("alice")).toBe(true);
    await link.sync(m, configs);
    expect(hub.socks).toHaveLength(2);
  });

  it("each report names only its own account, live once claimed, with the children and every check", async () => {
    const { io, link, hub, configs, m } = setup();
    writeJson(io, P.children, [{ id: "merger:x", kind: "merger", pid: 7, starts: [], crashLoop: false, lastError: null }]);
    await link.sync(m, configs);
    expect(link.report(status())).toEqual({ ok: true, value: undefined });
    const { activity, ...r } = hub.socks[0]!.sent.find((x) => x.type === "report") as Record<string, unknown>;
    expect(r).toEqual({
      type: "report",
      machineId: "m-1",
      release: "v2.0.0",
      at: 5,
      accounts: [{ login: "alice", hives: [HIVE], live: true, usage: null }],
      children: [{ id: "merger:x", kind: "merger", pid: 7, crashLoop: false }],
      checks: [{ id: "M01", scope: "machine", status: "PASS", detail: "" }],
      asks: true,
    });
    // what the machine is doing (#423) rides along on the first connection
    expect(activity).toMatchObject({ children: [{ id: "merger:x", kind: "merger", why: "merger", steps: [] }], inbox: [] });
    expect((activity as { logs: { name: string }[] }).logs.map((l) => l.name)).toEqual(["daemon.log", "fires.log", "merger_x.log"]);
  });

  it("#333: the report carries the account's usage snapshot once the daemon has read one", async () => {
    const { io, link, hub, configs, m } = setup();
    writeJson(io, usageFile(P, "alice"), { version: 1, login: "alice", attemptedAt: 3, error: null, snapshot: { at: 3, fiveHour: { usedPct: 41, resetsAt: 9 }, weekly: { usedPct: 12, resetsAt: 9 } } });
    await link.sync(m, configs);
    link.report(status());
    const r = hub.socks[0]!.sent.find((x) => x.type === "report") as { accounts: { usage: unknown }[] };
    expect(r.accounts[0]!.usage).toEqual({ at: 3, fiveHour: 41, weekly: 12, fiveHourResetsAt: 9, weeklyResetsAt: 9 });
  });

  it("#689: the report says whether the account's token has the workflow scope, and leaves it out when there is no answer", async () => {
    const { link, hub, configs, m } = setup();
    await link.sync(m, configs);
    const sentFor = (workflowScope?: TickStatus["workflowScope"]) => {
      link.report({ ...status(), ...(workflowScope ? { workflowScope } : {}) });
      return (hub.socks[0]!.sent.filter((x) => x.type === "report").at(-1) as { accounts: Record<string, unknown>[] }).accounts[0]!;
    };
    for (const has of [true, false, null]) expect(sentFor({ alice: has })).toMatchObject({ workflowScope: has });
    expect(sentFor({ bob: false })).not.toHaveProperty("workflowScope");
    expect(sentFor()).not.toHaveProperty("workflowScope");
  });

  it("#689: live state carries the logins without the workflow scope, when the hub sends the list", async () => {
    const { io, link, hub, configs, m } = setup();
    await link.sync(m, configs);
    const frame = (h: LiveHive) => hub.socks[0]!.on.message(JSON.stringify({ type: "live", at: 9, hives: [h] }));
    frame({ ...liveHive(HIVE), noWorkflowScope: ["bob"] });
    expect(link.live(HIVE)?.noWorkflowScope).toEqual(["bob"]);
    expect(JSON.parse(io.files.get(P.live(HIVE)) ?? "{}").noWorkflowScope).toEqual(["bob"]);
    frame({ ...liveHive(HIVE), noWorkflowScope: [] });
    expect(link.live(HIVE)?.noWorkflowScope).toEqual([]);
    frame(liveHive(HIVE)); // a hub that predates the field
    expect(link.live(HIVE)).not.toHaveProperty("noWorkflowScope");
  });

  it("a refused claim: the account is reported not live and the report is an error naming the other machine", async () => {
    const { link, hub, configs, m } = setup(fakeHub({ claim: () => ({ ok: false, heldBy: "m-2" }) }));
    await link.sync(m, configs);
    const r = link.report(status());
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/refused alice on this machine: live on machine m-2/);
    expect(hub.socks[0]!.sent.find((x) => x.type === "report").accounts[0].live).toBe(false);
    expect(link.claimed("alice")).toBe(false);
  });

  it("a hub that never answers the claim, a closed connection and a missing gh login are all report errors", async () => {
    const silent = setup(fakeHub({}));
    await silent.link.sync(silent.m, silent.configs);
    const r1 = silent.link.report(status());
    expect(!r1.ok && r1.error).toMatch(/has not answered the claim/);

    const { link, hub, configs, m } = setup();
    await link.sync(m, configs);
    hub.socks[0]!.on.close("code 1006");
    const r2 = link.report(status());
    expect(!r2.ok && r2.error).toMatch(/connection closed: code 1006/);
    await link.sync(m, configs);
    expect(hub.socks).toHaveLength(2);
    expect(link.report(status()).ok).toBe(true);

    const nobody = setup(fakeHub(), [{ login: "carol", claudeConfigDir: "~", hives: [HIVE] }]);
    await nobody.link.sync(nobody.m, nobody.configs);
    const r3 = nobody.link.report(status());
    expect(!r3.ok && r3.error).toMatch(/no GitHub login for carol/);
    expect(nobody.hub.socks).toHaveLength(0);
  });

  it("a protocol-error from the hub fails the next report, once", async () => {
    const { link, hub, configs, m } = setup();
    await link.sync(m, configs);
    hub.socks[0]!.on.message(JSON.stringify({ type: "protocol-error", about: "report", error: "acme/acme-hive: no such hive on this hub for alice" }));
    const r = link.report(status());
    expect(!r.ok && r.error).toMatch(/the hub refused a report: acme\/acme-hive: no such hive/);
    expect(link.report(status()).ok).toBe(true);
  });

  it("live state: the hub's frame for the hives this connection serves; the cache from before a restart until then", async () => {
    const { io, link, hub, configs, m } = setup();
    expect(link.live(HIVE)).toBeNull();
    writeJson(io, P.live(HIVE), { tm: null, receivedAt: 1 });
    expect(link.live(HIVE)).toEqual({ tm: null, receivedAt: 1 });
    await link.sync(m, configs);
    hub.socks[0]!.on.message(JSON.stringify({ type: "live", at: 9, hives: [liveHive("Acme/Acme-Hive"), liveHive(OTHER)] }));
    expect(link.live(HIVE)).toMatchObject({ tm: { login: "alice", machineId: "m-1" }, assignments: [{ login: "alice", machineId: "m-1" }], upgradeTarget: "v2.0.0" });
    // cached as it arrives: a merger reads its age from the file while the daemon's tick may still be running (#679)
    expect(JSON.parse(io.files.get(P.live(HIVE)) ?? "{}")).toEqual(link.live(HIVE));
    // OTHER is not served by this connection, so its state is not taken from it
    expect(link.live(OTHER)).toBeNull();
  });

  it("FIREs: a hive's to that hive, a machine-wide one to every hive served, none without a connection", async () => {
    const { link, hub, configs, m } = setup(fakeHub(), [
      { login: "alice", claudeConfigDir: "~", hives: [HIVE] },
      { login: "bob", claudeConfigDir: "~", hives: [OTHER] },
    ]);
    expect(link.fire({ key: "k", scope: "machine", text: "t", since: 0, raisedAt: 0, deliveredVia: null, lastError: null }).ok).toBe(false);
    await link.sync(m, configs);
    expect(link.fire({ key: "D00", scope: "machine", text: "tick crashed", since: 0, raisedAt: 0, deliveredVia: null, lastError: null }).ok).toBe(true);
    expect(link.fire({ key: "A04", scope: `hive:${OTHER}`, text: "crash loop", since: 0, raisedAt: 0, deliveredVia: null, lastError: null }).ok).toBe(true);
    const fires = hub.socks.map((s) => s.sent.filter((x) => x.type === "fire").map((x) => `${x.hive} ${x.key}`));
    expect(fires).toEqual([[`${HIVE} D00`], [`${OTHER} D00`, `${OTHER} A04`]]);
  });

  it("an account that stops serving a hive has its connection closed; a hive with an unreadable config gets none", async () => {
    const { link, hub, configs, m } = setup();
    await link.sync(m, configs);
    await link.sync(machine([]), configs);
    expect(hub.socks[0]!.closed).toBe(true);
    const broken = new Map<string, Result<HiveConfig>>([[HIVE, { ok: false, error: "bad hive.json" }]]);
    await link.sync(m, broken);
    expect(hub.socks).toHaveLength(1);
  });

  it("the websocket URL for a hubUrl", () => {
    expect(wsUrl("https://hive-hub.fly.dev")).toBe("wss://hive-hub.fly.dev/voice/ws");
    expect(wsUrl("http://localhost:8787/x?y=1")).toBe("ws://localhost:8787/voice/ws");
  });
});

describe("the agent channel on the hub link (#383)", () => {
  const writeOutbox = (io: ReturnType<typeof setup>["io"], id: string, over: Record<string, unknown> = {}) =>
    writeJson(io, outboxFile(P, id), { id, hive: HIVE, kind: "ASK", to: "tm", ref: null, text: "can I take work?", login: "alice", queuedAt: io.now(), ...over });
  const sentChannels = (sock: { sent: any[] }) => sock.sent.filter((x) => x.type === "channel");
  const relayed = (id: string, hive = HIVE, over: Record<string, unknown> = {}) => ({ type: "channel", id, hive, from: "bob", kind: "INFO", to: null, ref: null, text: "stall on #7", at: 9, ...over });

  it("an outbox message goes out once on its writer's own connection, and the hub's ack settles it", async () => {
    const { io, link, hub, configs, m } = setup();
    await link.sync(m, configs);
    writeOutbox(io, "m1");
    link.flushOutbox();
    expect(sentChannels(hub.socks[0]!)).toEqual([{ type: "channel", id: "m1", hive: HIVE, kind: "ASK", to: "tm", ref: null, text: "can I take work?" }]);
    // on the wire and not yet acked: not sent again at the next flush
    link.flushOutbox();
    expect(sentChannels(hub.socks[0]!)).toHaveLength(1);
    hub.socks[0]!.on.message(JSON.stringify({ type: "channel-ack", id: "m1", ok: true }));
    expect(io.exists(outboxFile(P, "m1"))).toBe(false);
    expect(readJson(io, ackFile(P, "m1"))).toEqual({ ok: true, value: { id: "m1", ok: true, at: io.now() } });
  });

  it("a refused message is settled with the hub's reason, and an account with no connection here waits in the outbox", async () => {
    const { io, link, hub, configs, m } = setup();
    await link.sync(m, configs);
    writeOutbox(io, "m2");
    writeOutbox(io, "m3", { login: "bob" });
    link.flushOutbox();
    expect(sentChannels(hub.socks[0]!).map((x) => x.id)).toEqual(["m2"]);
    expect(io.exists(outboxFile(P, "m3"))).toBe(true);
    hub.socks[0]!.on.message(JSON.stringify({ type: "channel-ack", id: "m2", ok: false, error: "alice is not a member" }));
    expect(readJson(io, ackFile(P, "m2"))).toMatchObject({ ok: true, value: { id: "m2", ok: false, error: "alice is not a member" } });
    expect(io.exists(outboxFile(P, "m2"))).toBe(false);
  });

  it("a message with no ack is sent again after CHANNEL_RESEND_MS, and one not sent within a day is given up on", async () => {
    const { io, link, hub, configs, m } = setup();
    await link.sync(m, configs);
    writeOutbox(io, "m4");
    link.flushOutbox();
    io.setNow(io.now() + CHANNEL_RESEND_MS);
    link.flushOutbox();
    expect(sentChannels(hub.socks[0]!).map((x) => x.id)).toEqual(["m4", "m4"]);
    io.setNow(io.now() + OUTBOX_EXPIRE_MS);
    link.flushOutbox();
    expect(readJson(io, ackFile(P, "m4"))).toMatchObject({ ok: true, value: { ok: false, error: expect.stringMatching(/not sent within a day/) } });
  });

  it("a protocol-error about the channel refuses the messages on the wire, which are then not sent again", async () => {
    const { io, link, hub, configs, m } = setup();
    await link.sync(m, configs);
    writeOutbox(io, "m5");
    link.flushOutbox();
    hub.socks[0]!.on.message(JSON.stringify({ type: "protocol-error", about: "channel", error: "this hub does not relay the agent channel" }));
    expect(readJson(io, ackFile(P, "m5"))).toMatchObject({ ok: true, value: { ok: false, error: "this hub does not relay the agent channel" } });
    expect(io.exists(outboxFile(P, "m5"))).toBe(false);
  });

  it("a relayed message is kept in the inbox of the hive it names, once; another hive's is not kept here", async () => {
    const { io, link, hub, configs, m } = setup();
    await link.sync(m, configs);
    hub.socks[0]!.on.message(JSON.stringify(relayed("r1")));
    hub.socks[0]!.on.message(JSON.stringify(relayed("r1")));
    hub.socks[0]!.on.message(JSON.stringify(relayed("r2", OTHER)));
    expect(readInbox(io, P, HIVE)).toEqual([{ ...relayed("r1"), recvAt: io.now() }]);
    expect(readInbox(io, P, OTHER)).toEqual([]);
  });

  it("a relayed message that is not valid is kept out and makes the next report an error", async () => {
    const { io, link, hub, configs, m } = setup();
    await link.sync(m, configs);
    hub.socks[0]!.on.message(JSON.stringify({ ...relayed("r3"), from: undefined }));
    expect(readInbox(io, P, HIVE)).toEqual([]);
    const r = link.report(status());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/a channel message that is not valid: channel: from must be/);
  });
});

describe("machine activity to the hub (#423)", () => {
  const sent = (hub: ReturnType<typeof fakeHub>, type: string) => hub.socks.flatMap((s) => s.sent).filter((x) => x.type === type);

  it("a report carries the activity once per hub, on its first connection, not on every account's", async () => {
    const { link, hub, configs, m } = setup(fakeHub(), [
      { login: "alice", claudeConfigDir: "~", hives: [HIVE] },
      { login: "bob", claudeConfigDir: "~", hives: [HIVE] },
    ]);
    await link.sync(m, configs);
    link.report(status());
    const reports = sent(hub, "report") as { activity?: unknown }[];
    expect(reports).toHaveLength(2);
    expect(reports.filter((r) => r.activity !== undefined)).toHaveLength(1);
  });

  it("flushActivity sends the activity on the first connection when it changed, and not again while it is the same", async () => {
    const { io, link, hub, configs, m } = setup();
    await link.sync(m, configs);
    link.flushActivity();
    expect(sent(hub, "activity")).toHaveLength(1);
    expect(sent(hub, "activity")[0]).toMatchObject({ type: "activity", machineId: "m-1", activity: { children: [], inbox: [] } });
    // the same activity a while later is not sent again
    io.setNow(io.now() + 60_000);
    link.flushActivity();
    expect(sent(hub, "activity")).toHaveLength(1);
  });

  it("a change is sent at most once every ACTIVITY_MIN_MS", async () => {
    const { io, link, hub, configs, m } = setup();
    await link.sync(m, configs);
    link.flushActivity();
    // a change: a new merger child with a log line
    writeJson(io, P.children, [{ id: "merger:x", kind: "merger", pid: null, starts: [], crashLoop: false, lastError: null }]);
    io.files.set(`${P.logs}/merger_x.log`, "merged [3]\n");
    io.setNow(io.now() + 5_000);
    link.flushActivity();
    expect(sent(hub, "activity")).toHaveLength(1);
    io.setNow(io.now() + ACTIVITY_MIN_MS);
    link.flushActivity();
    expect(sent(hub, "activity")).toHaveLength(2);
    expect((sent(hub, "activity")[1] as { activity: { children: { steps: string[] }[] } }).activity.children[0]!.steps).toEqual(["merged [3]"]);
  });

  it("nothing is sent with no open connection, and the next flush sends it once one is open", async () => {
    const { io, link, hub, configs, m } = setup();
    link.flushActivity();
    expect(sent(hub, "activity")).toHaveLength(0);
    await link.sync(m, configs);
    io.setNow(io.now() + 60_000);
    link.flushActivity();
    expect(sent(hub, "activity")).toHaveLength(1);
  });
});

describe("the real websocket (ws)", () => {
  it("sends the Authorization header, passes frames both ways, and reports an HTTP refusal and a close", async () => {
    const { WebSocketServer } = await import("ws");
    const http = await import("node:http");
    const { wsConnect } = await import("../src/hublink.js");
    const server = http.createServer((_req, res) => {
      res.writeHead(401);
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    const seen: { auth?: string; frames: string[] } = { frames: [] };
    server.on("upgrade", (req, sock, head) => {
      if (req.headers.authorization !== "GitHub good") {
        sock.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        sock.destroy();
        return;
      }
      seen.auth = req.headers.authorization;
      wss.handleUpgrade(req, sock, head, (ws) => {
        ws.on("message", (d) => {
          seen.frames.push(String(d));
          ws.send(JSON.stringify({ type: "claim-result", login: "alice", machineId: "m-1", ok: true }));
          ws.close(1000, "bye");
        });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const connect = await wsConnect();
    const url = `ws://127.0.0.1:${port}/voice/ws`;

    const events: string[] = [];
    await new Promise<void>((done) => {
      const s = connect(url, { Authorization: "GitHub good" }, {
        open: () => {
          events.push("open");
          s.send(JSON.stringify({ type: "claim", login: "alice", machineId: "m-1" }));
        },
        message: (d) => events.push(`msg ${JSON.parse(d).type}`),
        close: (why) => {
          events.push(`close ${why}`);
          done();
        },
      });
    });
    expect(seen.auth).toBe("GitHub good");
    expect(seen.frames.map((f) => JSON.parse(f).type)).toEqual(["claim"]);
    expect(events).toEqual(["open", "msg claim-result", "close code 1000 bye"]);

    const refused = await new Promise<string>((done) => {
      connect(url, { Authorization: "GitHub bad" }, { open: () => done("opened"), message: () => {}, close: (why) => done(why) });
    });
    expect(refused).toMatch(/401/);
    wss.close();
    server.close();
  });
});

// #683: after a sleep or a dropped NAT entry a socket can take reports without error while nothing ever comes back
describe("a half-open connection (#683)", () => {
  const liveFrame = JSON.stringify({ type: "live", at: 1, hives: [liveHive(HIVE)] });

  it("is reopened before the live state goes stale, and the old socket's late events leave the new one alone", async () => {
    const { io, link, hub, configs, m } = setup();
    await link.sync(m, configs);
    hub.socks[0]!.on.message(liveFrame);
    for (let tick = 0; tick < 2; tick++) {
      link.report(status());
      await io.sleep(60_000);
      await link.sync(m, configs);
    }
    expect(hub.socks).toHaveLength(2);
    expect(hub.socks[0]!.closed).toBe(true);
    expect(io.now() - link.live(HIVE)!.receivedAt).toBeLessThan(TM_FRESH_MS);
    hub.socks[0]!.on.close("code 1006");
    hub.socks[0]!.on.message("{}");
    expect(link.claimed("alice")).toBe(true);
    const r = link.report(status());
    expect(r.ok ? "" : r.error).toMatch(/nothing from the hub/);
    expect(hub.socks[1]!.sent.some((x) => x.type === "report")).toBe(true);
    expect(link.report(status())).toEqual({ ok: true, value: undefined });
  });

  it("is left alone while the hub answers, and across a slow tick that sent no report", async () => {
    const { io, link, hub, configs, m } = setup();
    await link.sync(m, configs);
    for (let tick = 0; tick < 5; tick++) {
      link.report(status());
      hub.socks[0]!.on.message(liveFrame);
      await io.sleep(60_000);
      await link.sync(m, configs);
    }
    await io.sleep(10 * 60_000);
    await link.sync(m, configs);
    expect(hub.socks).toHaveLength(1);
  });

  it("over a real websocket: a server that stops answering is connected to again", async () => {
    const { WebSocketServer } = await import("ws");
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((res) => server.on("listening", () => res()));
    let connections = 0;
    server.on("connection", (ws) => {
      connections++;
      ws.on("message", (d) => {
        const msg = JSON.parse(String(d));
        if (msg.type === "claim") ws.send(JSON.stringify({ type: "claim-result", login: msg.login, machineId: msg.machineId, ok: true }));
      });
    });
    const port = (server.address() as { port: number }).port;
    const io = world();
    const link = new HubLink(io, P, new GhAs(io), await wsConnect(), 2000);
    const configs = new Map<string, Result<HiveConfig>>([[HIVE, ok(hiveCfg(HIVE, `http://127.0.0.1:${port}`))]]);
    const m = machine([{ login: "alice", claudeConfigDir: "~", hives: [HIVE] }]);
    try {
      await link.sync(m, configs);
      link.report(status());
      await io.sleep(TM_FRESH_MS);
      await link.sync(m, configs);
      expect(connections).toBe(2);
      expect(link.claimed("alice")).toBe(true);
    } finally {
      link.closeAll();
      for (const c of server.clients) c.terminate();
      await new Promise<void>((res) => server.close(() => res()));
    }
  });
});
