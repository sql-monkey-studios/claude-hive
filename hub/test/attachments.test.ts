import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createApp, type StoreView } from "../src/server/app.js";
import { signSession } from "../src/server/auth.js";
import { MAX_ATTACHMENT_BYTES, safeName, sniffImage } from "../src/server/attachments.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { VoiceHub } from "../src/server/voice.js";
import type { ProjectState } from "../src/shared/types.js";

const config: HubConfig = { hiveName: "the hive", studioName: "S", projects: [{ id: "pf", name: "Pickfight", repo: "o/pf", topicEnv: "T" }] };
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true, voiceToken: null,
};
const store = {
  projects: () => [{ id: "pf", name: "Pickfight", repo: "o/pf" }],
  state: () => ({ id: "pf" }) as ProjectState,
  onChange: () => () => {},
  allowedHandles: () => new Set(["tk", "sam"]),
} as unknown as StoreView;

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = new TextEncoder().encode("GIF89a\x01\x00");
const WEBP = new TextEncoder().encode("RIFF\x10\x00\x00\x00WEBPVP8 ");

const dir = mkdtempSync(join(tmpdir(), "hub-att-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const db = new HubDb(":memory:");
const voice = new VoiceHub({ chat: db.chat, token: null, weekly: () => new Map(), context: () => { throw new Error("no host"); } });
const app = createApp({ config, env, store, voice, attachments: { dir: join(dir, "att"), find: (id) => db.chat.attachment(id) } });
const cookie = (login: string) => ({ Cookie: `hub_session=${signSession(login, env.sessionSecret)}` });

const upload = (bytes: Uint8Array | null, name = "shot.png", extra: Record<string, string> = { tab: "pf" }, login = "tk") => {
  const f = new FormData();
  if (bytes) f.set("file", new File([bytes], name, { type: "image/png" }));
  for (const [k, v] of Object.entries(extra)) f.set(k, v);
  return app.request("/api/chat/attachments", { method: "POST", headers: cookie(login), body: f });
};

describe("image sniffing", () => {
  it("knows png, jpeg, gif and webp by their bytes, and nothing else", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(JPG)).toBe("image/jpeg");
    expect(sniffImage(GIF)).toBe("image/gif");
    expect(sniffImage(WEBP)).toBe("image/webp");
    expect(sniffImage(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("<html><script>alert(1)</script>"))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });
  it("makes a display name with no path or control characters", () => {
    expect(safeName("..\\..\\evil/../shot.png")).toBe("shot.png");
    expect(safeName("a\u0000b\nc<d>.png")).toBe("abcd.png");
    expect(safeName("")).toBe("image");
    expect(safeName("x".repeat(500)).length).toBe(100);
  });
});

describe("chat attachments", () => {
  it("accepts each image type, stores it under a server-made name and keeps the reference with the message", async () => {
    for (const [bytes, type, ext] of [[PNG, "image/png", "png"], [JPG, "image/jpeg", "jpg"], [GIF, "image/gif", "gif"], [WEBP, "image/webp", "webp"]] as const) {
      const r = await upload(bytes, "../../etc/passwd");
      expect(r.status).toBe(200);
      const { message } = (await r.json()) as { message: { id: string; author: string; attachment: { id: string; name: string; type: string; size: number } } };
      expect(message.author).toBe("tk");
      expect(message.attachment).toMatchObject({ name: "passwd", type, size: bytes.length });
      expect(message.attachment.id).toMatch(/^[a-f0-9]{32}$/);
      expect(existsSync(join(dir, "att", `${message.attachment.id}.${ext}`))).toBe(true);
      expect(db.chat.get(message.id)?.attachment).toEqual(message.attachment);
    }
    expect(readdirSync(join(dir, "att"))).toHaveLength(4);
  });

  it("keeps the caption, or names the file when there is none", async () => {
    const a = (await (await upload(PNG, "s.png", { tab: "pf", text: " look at this " })).json()) as { message: { text: string } };
    expect(a.message.text).toBe("look at this");
    const b = (await (await upload(PNG, "s.png")).json()) as { message: { text: string } };
    expect(b.message.text).toBe("Attached s.png");
  });

  it("rejects a file that is not a supported image, whatever its name or content type", async () => {
    for (const body of [new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), new TextEncoder().encode("MZ binary"), new Uint8Array()]) {
      const r = await upload(body, "pic.png");
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toMatch(/png, jpg, gif and webp|empty/);
    }
  });

  it("rejects a file over the size limit with a clear error, and stores nothing", async () => {
    const before = readdirSync(join(dir, "att")).length;
    const big = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
    big.set(PNG);
    const r = await upload(big);
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: string }).error).toMatch(/too large: 5 MB at most/);
    expect(readdirSync(join(dir, "att")).length).toBe(before);
    const ok = new Uint8Array(MAX_ATTACHMENT_BYTES);
    ok.set(PNG);
    expect((await upload(ok)).status).toBe(200);
  });

  it("rejects a missing file, a bad tab and a non-multipart body", async () => {
    expect((await upload(null)).status).toBe(400);
    expect((await upload(PNG, "a.png", { tab: "nope" })).status).toBe(400);
    const r = await app.request("/api/chat/attachments", { method: "POST", headers: { ...cookie("tk"), "Content-Type": "application/json" }, body: "{}" });
    expect(r.status).toBe(400);
  });

  it("needs a login to upload, and 404s when attachments are off", async () => {
    const f = new FormData();
    f.set("file", new File([PNG], "a.png"));
    f.set("tab", "pf");
    expect((await app.request("/api/chat/attachments", { method: "POST", body: f })).status).toBe(401);
    expect((await upload(PNG, "a.png", { tab: "pf" }, "stranger")).status).toBe(401);
    const off = createApp({ config, env, store, voice });
    const g = new FormData();
    g.set("file", new File([PNG], "a.png"));
    g.set("tab", "pf");
    expect((await off.request("/api/chat/attachments", { method: "POST", headers: cookie("tk"), body: g })).status).toBe(404);
  });

  it("serves the file only to a logged-in member, with safe headers", async () => {
    const { message } = (await (await upload(PNG)).json()) as { message: { attachment: { id: string } } };
    const url = `/api/chat/attachments/${message.attachment.id}`;
    expect((await app.request(url)).status).toBe(401);
    expect((await app.request(url, { headers: cookie("stranger") })).status).toBe(401);
    const r = await app.request(url, { headers: cookie("sam") });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toMatch(/^private/);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(PNG);
  });

  it("will not serve anything a message does not refer to, nor a path", async () => {
    for (const id of ["0".repeat(32), "../hub", "..%2F..%2Fetc%2Fpasswd", "x"])
      expect((await app.request(`/api/chat/attachments/${id}`, { headers: cookie("tk") })).status).toBe(404);
  });

  it("lists the attachment in the chat state, so history keeps it", async () => {
    const { message } = (await (await upload(JPG, "h.jpg")).json()) as { message: { id: string } };
    const m = voice.chatState(500).messages.find((x) => x.id === message.id);
    expect(m?.attachment).toMatchObject({ name: "h.jpg", type: "image/jpeg" });
  });
});

describe("persistence", () => {
  it("survives a hub restart: the reference in the database and the file on disk", async () => {
    const d = mkdtempSync(join(tmpdir(), "hub-att-persist-"));
    try {
      const dbPath = join(d, "hub.db");
      const db1 = new HubDb(dbPath);
      expect(db1.attachmentsDir).toBe(join(d, "chat-attachments"));
      const v1 = new VoiceHub({ chat: db1.chat, token: null, weekly: () => new Map(), context: () => { throw new Error("no host"); } });
      const app1 = createApp({ config, env, store, voice: v1, attachments: { dir: db1.attachmentsDir!, find: (id) => db1.chat.attachment(id) } });
      const f = new FormData();
      f.set("file", new File([PNG], "keep.png"));
      f.set("tab", "pf");
      const { message } = (await (await app1.request("/api/chat/attachments", { method: "POST", headers: cookie("tk"), body: f })).json()) as { message: { id: string; attachment: { id: string } } };
      db1.close();

      const db2 = new HubDb(dbPath);
      const v2 = new VoiceHub({ chat: db2.chat, token: null, weekly: () => new Map(), context: () => { throw new Error("no host"); } });
      const app2 = createApp({ config, env, store, voice: v2, attachments: { dir: db2.attachmentsDir!, find: (id) => db2.chat.attachment(id) } });
      expect(db2.chat.get(message.id)?.attachment?.name).toBe("keep.png");
      const r = await app2.request(`/api/chat/attachments/${message.attachment.id}`, { headers: cookie("tk") });
      expect(r.status).toBe(200);
      expect(new Uint8Array(await r.arrayBuffer())).toEqual(PNG);
      db2.close();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("adds the column to a database from before attachments", () => {
    const d = mkdtempSync(join(tmpdir(), "hub-att-old-"));
    try {
      const dbPath = join(d, "old.db");
      const first = new HubDb(dbPath);
      first.raw.exec("ALTER TABLE chat DROP COLUMN attachment");
      first.close();
      const again = new HubDb(dbPath);
      again.chat.add({ id: "1", time: 1, author: "tk", text: "hi", tab: "pf", status: "done", replyTo: null, host: null, redacted: false });
      expect(again.chat.get("1")).not.toHaveProperty("attachment");
      again.close();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
