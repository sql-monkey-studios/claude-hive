// Chat attachments reach the sessions and the speaker (issue #249): the relay carries the link, the ask carries the reference.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { attachmentLink } from "../src/server/attachments.js";
import { askContext, ChatLog } from "../src/server/chat.js";
import { HubDb } from "../src/server/db.js";
import { Relay } from "../src/server/relay.js";
import { VoiceHub } from "../src/server/voice.js";
import type { Attachment, ChatMessage, HubToHost, StudioState } from "../src/shared/types.js";

const att: Attachment = { id: "a".repeat(32), name: "shot.png", type: "image/png", size: 10 };
const BASE = "https://hub.example";
const link = `${BASE}/api/chat/attachments/${att.id}`;
const url = (a: Attachment) => attachmentLink(BASE, a.id);

const reply = (text: string): ChatMessage => ({
  id: "r1", time: 1, author: "hive", text, tab: "derelict", status: "done", replyTo: "u1", host: "tkneeland", redacted: false,
});

describe("attachmentLink", () => {
  it("is the member-only route under the hub's own address, with nothing secret in it", () => {
    expect(attachmentLink("https://hub.example/", att.id)).toBe(link);
    expect(link).not.toMatch(/[?#=@]|token|sig/i);
  });
});

describe("relay: a chat attachment", () => {
  function setup(order = false, withAtt = true) {
    const db = new HubDb(":memory:");
    const sent: string[] = [];
    const posted: string[] = [];
    const relay = new Relay({
      db: db.raw,
      projects: () => [{ id: "derelict", name: "Derelict" }],
      isMember: () => true,
      triagemaster: () => "tkneeland",
      handles: () => new Set(["tkneeland"]),
      trigger: () => ({ author: "sam", text: order ? "merge #5" : "look at this", ...(withAtt ? { attachment: att } : {}) }),
      attachmentUrl: url,
      publish: async (_p, t) => void sent.push(t),
      post: (m) => void posted.push(m.text),
      now: () => 1_763_600_000_000,
    });
    return { relay, sent, posted };
  }

  it("carries the link to the session, inside the machine listener's 300 characters", () => {
    const { relay, sent } = setup();
    const shown = relay.handleReply(reply(`@relay derelict tm see the screenshot ${"x".repeat(400)}`), "sam");
    expect(sent[0]).toContain(`[attachment: ${link}]`);
    expect(sent[0]).toMatch(/\(from sam via the hub\)$/);
    expect(sent[0].length).toBeLessThanOrEqual(300);
    expect(shown).toContain("with the attachment link");
  });

  it("carries only the plain link: no token, query string or signature", () => {
    const { relay, sent } = setup();
    relay.handleReply(reply("@relay derelict tm see it"), "sam");
    expect(/\[attachment: (\S+)\]/.exec(sent[0])![1]).toBe(link);
  });

  it("adds nothing when the message had no attachment", () => {
    const { relay, sent } = setup(false, false);
    relay.handleReply(reply("@relay derelict tm hi"), "sam");
    expect(sent[0]).not.toContain("attachment");
  });

  it("adds nothing to an order, which has a strict shape", () => {
    const { relay, sent } = setup(true);
    relay.handleReply(reply("@relay derelict tm ORDER merge #5"), "sam");
    expect(sent[0]).toContain("ORDER merge #5");
    expect(sent[0]).not.toContain("attachment");
  });
});

describe("askContext: attachments in the history", () => {
  const names = { hiveName: "h", studioName: "S" };
  const store = { state: () => null, studioState: () => ({}) as StudioState };
  const add = (chat: ChatLog) =>
    chat.add({ id: "m1", time: 1, author: "tom", text: "t", tab: "derelict", status: "done", replyTo: null, host: null, redacted: false, attachment: att });

  it("gives the attachment its hub link and stores no link", () => {
    const chat = new ChatLog(new Database(":memory:"));
    add(chat);
    expect(askContext(names, store, chat, "derelict", "x", url).history[0].attachment).toEqual({ ...att, url: link });
    expect(chat.get("m1")?.attachment).toEqual(att);
  });

  it("leaves it as stored when no link maker is given", () => {
    const chat = new ChatLog(new Database(":memory:"));
    add(chat);
    expect(askContext(names, store, chat, "derelict", "x").history[0].attachment).toEqual(att);
  });
});

describe("voice: the ask carries the attachment", () => {
  let server: Server | null = null;
  let voice: VoiceHub | null = null;
  const socks: WebSocket[] = [];
  afterEach(async () => {
    for (const s of socks.splice(0)) s.terminate();
    voice?.stop();
    await new Promise((r) => server?.close(r));
  });

  async function ask(a?: Attachment): Promise<Extract<HubToHost, { type: "ask" }>> {
    const db = new HubDb(":memory:");
    const studio = { repo: "o/s", rosterFrom: "studio", accounts: [], triagemasters: [], stack: [], activity: [], source: { ok: true, at: 1, error: null } } as StudioState;
    voice = new VoiceHub({
      chat: db.chat, token: "tok-0123456789abcdef", weekly: () => new Map(), attachmentUrl: url,
      context: (tab, id) => askContext({ hiveName: "h", studioName: "S" }, { state: () => null, studioState: () => studio }, db.chat, tab, id, url),
    });
    server = createServer((_q, r) => r.end("ok"));
    voice.attach(server);
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const ws = new WebSocket(`ws://127.0.0.1:${(server!.address() as AddressInfo).port}/voice/ws`, { headers: { Authorization: "Bearer tok-0123456789abcdef" } });
    socks.push(ws);
    const inbox: HubToHost[] = [];
    ws.on("message", (d) => inbox.push(JSON.parse(String(d)) as HubToHost));
    await new Promise((r, j) => ws.once("open", r).once("error", j));
    ws.send(JSON.stringify({ type: "hello", handle: "tk", version: "t" }));
    for (let i = 0; i < 300 && !inbox.some((m) => m.type === "role"); i++) await new Promise((r) => setTimeout(r, 10));
    voice.submit("sam", "what is this?", "studio", a);
    for (let i = 0; i < 300 && !inbox.some((m) => m.type === "ask"); i++) await new Promise((r) => setTimeout(r, 10));
    return inbox.find((m) => m.type === "ask") as Extract<HubToHost, { type: "ask" }>;
  }

  it("names the file and its member-only link, and says the voice cannot view it", async () => {
    const m = await ask(att);
    expect(m.attachment).toEqual({ name: "shot.png", type: "image/png", size: 10, url: link, viewable: false });
  });

  it("sends no attachment for a plain question", async () => {
    expect(await ask()).not.toHaveProperty("attachment");
  });
});
