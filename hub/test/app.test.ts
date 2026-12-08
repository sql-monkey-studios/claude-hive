import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp, type StoreView } from "../src/server/app.js";
import { signSession, verifySession } from "../src/server/auth.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { VoiceHub } from "../src/server/voice.js";
import type { ProjectState } from "../src/shared/types.js";

const config: HubConfig = { hiveName: "the hive", studioName: "SQL Monkey Studios", projects: [{ id: "pf", name: "Pickfight", repo: "o/pf", topicEnv: "T" }] };
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true, voiceToken: null,
};
const state = { id: "pf", name: "Pickfight" } as ProjectState;
const store: StoreView = {
  projects: () => [{ id: "pf", name: "Pickfight", repo: "o/pf" }],
  state: (id) => (id === "pf" ? state : null),
  onChange: () => () => {},
  allowedHandles: () => new Set(["tk", "sam"]),
  healthFor: (s) => (s === "pf" || s === "studio" ? { level: "green", line: null, reasons: [] } : null),
  studioState: () => ({ repo: "o/studio", rosterFrom: "studio", accounts: [], triagemasters: [], stack: [], activity: [], source: { ok: true, at: 1, error: null } }),
  setActive: async (login, handle, on) => {
    if (handle === "nobody") throw Object.assign(new Error("nobody is not in the roster"), { status: 400 });
    calls.push(`${login} ${handle} ${on}`);
  },
  setOrder: async (login, handles) => {
    calls.push(`${login} ${handles.join(">")}`);
  },
  setStack: async (login, repos) => {
    calls.push(`${login} ${repos.join(",")}`);
  },
  setLimits: async (login, handle, limits) => {
    if (handle !== login) throw Object.assign(new Error("not yours"), { status: 403 });
    calls.push(`${login} limits ${handle} ${limits.fiveHour} ${limits.weekly}${"maxWorkers" in limits ? ` workers=${limits.maxWorkers}` : ""}`);
  },
  refreshAll: async () => {
    calls.push("refresh");
  },
  epicDetail: async (id, n) => (n === 5 ? { number: 5, title: `E ${id}`, url: "u5", tickets: [] } : null),
  decide: async (login, id, n, verdict, reason, option, expect) => {
    if (n === 404) throw Object.assign(new Error("not a suggestion"), { status: 404 });
    calls.push(`${login} ${id} ${n} ${verdict} ${reason ?? "-"}${option === null ? "" : ` option ${option}`}${expect ? ` expect ${expect}` : ""}`);
  },
};
const calls: string[] = [];
const voice = new VoiceHub({
  chat: new HubDb(":memory:").chat,
  token: null,
  weekly: () => new Map(),
  context: () => {
    throw new Error("no host in these tests");
  },
});

describe("sessions", () => {
  it("round-trips and rejects tampering and expiry", () => {
    const c = signSession("tk", "k", 0);
    expect(verifySession(c, "k", 0)).toBe("tk");
    expect(verifySession(c.replace("tk", "xx"), "k", 0)).toBeNull();
    expect(verifySession(c, "other", 0)).toBeNull();
    expect(verifySession(c, "k", 31 * 86400 * 1000)).toBeNull();
  });
});

describe("app", () => {
  const app = createApp({ config, env, store, voice, loginForCode: async (code) => (code === "good" ? "Sam" : "stranger") });
  const cookie = (login: string) => ({ headers: { Cookie: `hub_session=${signSession(login, env.sessionSecret)}` } });

  it("serves the chat transcript to members only, and 404 when there is none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-app-"));
    try {
      const path = join(dir, "chat-transcript.txt");
      writeFileSync(path, "=== a | derelict | tom | id 1\nhello\n\n");
      const withLog = createApp({ config, env, store, voice, transcript: path });
      expect((await withLog.request("/api/chat/transcript")).status).toBe(401);
      const r = await withLog.request("/api/chat/transcript", cookie("tk"));
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toMatch(/^text\/plain/);
      expect(r.headers.get("content-disposition")).toContain("hive-chat-transcript.txt");
      expect(await r.text()).toContain("hello");
      expect((await app.request("/api/chat/transcript", cookie("tk"))).status).toBe(404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires login for the API", async () => {
    expect((await app.request("/api/me")).status).toBe(401);
  });
  it("serves a roster member", async () => {
    const r = await app.request("/api/me", cookie("tk"));
    expect(await r.json()).toEqual({ login: "tk", hiveName: "the hive", studioName: "SQL Monkey Studios" });
    expect((await app.request("/api/projects/pf/state", cookie("tk"))).status).toBe(200);
    expect((await app.request("/api/projects/nope/state", cookie("tk"))).status).toBe(404);
  });
  it("serves the health light per tab, to members only", async () => {
    expect((await app.request("/api/health/pf")).status).toBe(401);
    expect(await (await app.request("/api/health/studio", cookie("tk"))).json()).toEqual({ level: "green", line: null, reasons: [] });
    expect((await app.request("/api/health/nope", cookie("tk"))).status).toBe(404);
  });
  it("refreshes on demand for members only", async () => {
    expect((await app.request("/api/refresh", { method: "POST" })).status).toBe(401);
    const r = await app.request("/api/refresh", { method: "POST", ...cookie("tk") });
    expect(r.status).toBe(204);
    expect(calls).toContain("refresh");
    calls.length = 0;
  });
  it("takes a member's answer to a decision, and bounds what it accepts", async () => {
    const post = (path: string, body?: unknown, login = "sam") =>
      app.request(path, { method: "POST", headers: { ...cookie(login).headers, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    expect((await app.request("/api/projects/pf/decisions/3", { method: "POST", body: JSON.stringify({ verdict: "approve" }) })).status).toBe(401);
    expect((await post("/api/projects/pf/decisions/3", { verdict: "approve" })).status).toBe(204);
    expect((await post("/api/projects/pf/decisions/4", { verdict: "deny", text: "  not our game " })).status).toBe(204);
    expect((await post("/api/projects/pf/decisions/5", { verdict: "approve", text: "yes" })).status).toBe(204);
    expect((await post("/api/projects/pf/decisions/5", { verdict: "maybe" })).status).toBe(400);
    expect((await post("/api/projects/pf/decisions/5")).status).toBe(400);
    expect((await post("/api/projects/pf/decisions/5", { verdict: "approve", text: 7 })).status).toBe(400);
    expect((await post("/api/projects/pf/decisions/5", { verdict: "approve", text: "x".repeat(2001) })).status).toBe(413);
    expect((await post("/api/projects/pf/decisions/abc", { verdict: "approve" })).status).toBe(404);
    expect((await post("/api/projects/pf/decisions/0", { verdict: "approve" })).status).toBe(404);
    expect((await post("/api/projects/pf/decisions/404", { verdict: "approve" })).status).toBe(404);
    // a question's block answer: approve alone is Yes, option is the index of one of its options
    expect((await post("/api/projects/pf/decisions/6", { verdict: "approve", option: 1 })).status).toBe(204);
    expect((await post("/api/projects/pf/decisions/6", { verdict: "approve", option: "1" })).status).toBe(400);
    expect((await post("/api/projects/pf/decisions/6", { verdict: "approve", option: -1 })).status).toBe(400);
    expect((await post("/api/projects/pf/decisions/6", { verdict: "approve", option: 1.5 })).status).toBe(400);
    expect((await post("/api/projects/pf/decisions/6", { verdict: "approve", option: 1, expect: "B" })).status).toBe(204);
    expect((await post("/api/projects/pf/decisions/6", { verdict: "approve", expect: 5 })).status).toBe(400);
    expect(calls).toEqual(["sam pf 3 approve -", "sam pf 4 deny   not our game ", "sam pf 5 approve yes", "sam pf 6 approve - option 1", "sam pf 6 approve - option 1 expect B"]);
    calls.length = 0;
  });
  it("serves an epic's ticket tree, studio included", async () => {
    expect((await app.request("/api/epics/pf/5")).status).toBe(401);
    expect(await (await app.request("/api/epics/pf/5", cookie("tk"))).json()).toMatchObject({ title: "E pf" });
    expect(await (await app.request("/api/epics/studio/5", cookie("tk"))).json()).toMatchObject({ title: "E _studio" });
    expect((await app.request("/api/epics/pf/6", cookie("tk"))).status).toBe(404);
    expect((await app.request("/api/epics/pf/x", cookie("tk"))).status).toBe(404);
  });
  it("drops a valid cookie once its handle leaves the roster", async () => {
    expect((await app.request("/api/me", cookie("gone"))).status).toBe(401);
  });
  it("sends login to GitHub with a state cookie", async () => {
    const r = await app.request("/auth/login");
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize\?client_id=cid&redirect_uri=https%3A%2F%2Fhub\.example%2Fauth%2Fcallback/);
    expect(r.headers.get("set-cookie")).toMatch(/hub_oauth_state=.+; .*HttpOnly; Secure/);
  });
  it("rejects a callback whose state does not match", async () => {
    const r = await app.request("/auth/callback?code=good&state=a", { headers: { Cookie: "hub_oauth_state=b" } });
    expect(r.status).toBe(400);
  });
  it("logs in a roster member case-insensitively and refuses strangers", async () => {
    const ok = await app.request("/auth/callback?code=good&state=x", { headers: { Cookie: "hub_oauth_state=x" } });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("set-cookie")).toMatch(/hub_session=Sam\./);
    const no = await app.request("/auth/callback?code=bad&state=x", { headers: { Cookie: "hub_oauth_state=x" } });
    expect(no.status).toBe(403);
  });

  it("switches accounts and reorders the stack as the logged-in member", async () => {
    const put = (path: string, body: unknown) =>
      app.request(path, { method: "PUT", headers: { ...cookie("sam").headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await put("/api/studio/accounts/tk", { active: false })).status).toBe(200);
    expect((await put("/api/studio/stack", { repos: ["o/b", "o/a"] })).status).toBe(200);
    expect((await put("/api/studio/order", { handles: ["sam", "tk"] })).status).toBe(200);
    expect(calls).toEqual(["sam tk false", "sam o/b,o/a", "sam sam>tk"]);
    expect((await put("/api/studio/order", { handles: "sam" })).status).toBe(400);
    expect((await put("/api/studio/accounts/tk", { active: "no" })).status).toBe(400);
    expect((await put("/api/studio/stack", { repos: [1] })).status).toBe(400);
    expect((await put("/api/studio/accounts/nobody", { active: true })).status).toBe(400);
    expect((await app.request("/api/studio/stack", { method: "PUT", body: "{}" })).status).toBe(401);
  });

  it("sets ticket limits: integers 1-100 or null, and the store's 403 passes through", async () => {
    const put = (path: string, body: unknown) =>
      app.request(path, { method: "PUT", headers: { ...cookie("sam").headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    calls.length = 0;
    expect((await put("/api/studio/accounts/sam/limits", { fiveHour: 90, weekly: null })).status).toBe(200);
    expect((await put("/api/studio/accounts/sam/limits", { fiveHour: 1, weekly: 100 })).status).toBe(200);
    expect(calls).toEqual(["sam limits sam 90 null", "sam limits sam 1 100"]);
    for (const bad of [{ fiveHour: 0, weekly: null }, { fiveHour: 101, weekly: null }, { fiveHour: 50.5, weekly: null }, { fiveHour: "50", weekly: null }, { fiveHour: 50 }, null])
      expect((await put("/api/studio/accounts/sam/limits", bad)).status).toBe(400);
    expect((await put("/api/studio/accounts/tk/limits", { fiveHour: 90, weekly: 70 })).status).toBe(403);
    expect(calls).toHaveLength(2);
    expect((await app.request("/api/studio/accounts/sam/limits", { method: "PUT", body: "{}" })).status).toBe(401);
  });

  it("passes maxWorkers through only when sent: 1-6 or null; autoFile and the settings route are gone", async () => {
    const put = (body: unknown, path = "/api/studio/accounts/sam/limits") =>
      app.request(path, { method: "PUT", headers: { ...cookie("sam").headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    calls.length = 0;
    expect((await put({ fiveHour: 90, weekly: null, maxWorkers: 2 })).status).toBe(200);
    expect((await put({ fiveHour: 90, weekly: null, maxWorkers: null })).status).toBe(200);
    expect((await put({ fiveHour: 90, weekly: null })).status).toBe(200);
    expect(calls).toEqual(["sam limits sam 90 null workers=2", "sam limits sam 90 null workers=null", "sam limits sam 90 null"]);
    for (const maxWorkers of [0, 7, 1.5, "2", {}]) expect((await put({ fiveHour: 90, weekly: null, maxWorkers })).status).toBe(400);
    // a client still sending autoFile has it ignored: the hive config has no such knob
    expect((await put({ fiveHour: 90, weekly: null, autoFile: true })).status).toBe(200);
    expect(calls.at(-1)).toBe("sam limits sam 90 null");
    expect((await put({ resetSpendHours: 12 }, "/api/studio/settings")).status).toBe(404);
  });

  it("takes fiveHour, weekly and maxWorkers; a reserve key an older client still sends is ignored, a bad maxWorkers is a 400", async () => {
    const put = (body: unknown) =>
      app.request("/api/studio/accounts/sam/limits", { method: "PUT", headers: { ...cookie("sam").headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    calls.length = 0;
    expect((await put({ fiveHour: 90, weekly: null, reserve: true })).status).toBe(200);
    expect((await put({ fiveHour: 90, weekly: null })).status).toBe(200);
    expect(calls).toEqual(["sam limits sam 90 null", "sam limits sam 90 null"]);
    expect((await put({ fiveHour: 90, weekly: null, maxWorkers: 9 })).status).toBe(400);
    expect(calls).toHaveLength(2);
  });

  describe("chat", () => {
    const post = (body: unknown, login = "sam") =>
      app.request("/api/chat", {
        method: "POST",
        headers: { ...cookie(login).headers, "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    it("stores a scrubbed message and a queued reply while no host is up", async () => {
      const r = await post({ text: "  my ssn is 123-45-6789  ", tab: "pf" });
      expect(r.status).toBe(200);
      const { message, reply } = await r.json();
      expect(message).toMatchObject({ author: "sam", text: "my ssn is [redacted]", tab: "pf", status: "done", redacted: true });
      expect(reply).toMatchObject({ author: "hive", text: "", tab: "pf", status: "queued", replyTo: message.id, host: null });
      expect(voice.status()).toMatchObject({ state: "asleep", host: null, queued: 1 });
      expect((await post({ text: "hi", tab: "studio" })).status).toBe(200);
    });

    it("limits how many questions one member may ask in a window, since each runs a claude on the TM's machine (#376)", async () => {
      // its own app and voice hub, so the shared ones keep their counts
      const own = createApp({ config, env, store, voice: new VoiceHub({ chat: new HubDb(":memory:").chat, token: null, weekly: () => new Map(), context: () => { throw new Error("no host"); } }), loginForCode: async () => "sam" });
      const postTo = (body: unknown, login: string) => own.request("/api/chat", { method: "POST", headers: { ...cookie(login).headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const ok = [];
      for (let i = 0; i < 20; i++) ok.push((await postTo({ text: `q${i}`, tab: "studio" }, "sam")).status);
      expect(new Set(ok)).toEqual(new Set([200]));
      const over = await postTo({ text: "one more", tab: "studio" }, "sam");
      expect(over.status).toBe(429);
      expect((await over.json()).error).toMatch(/wait a few minutes/);
      // another member is not affected
      expect((await postTo({ text: "hi", tab: "studio" }, "tk")).status).toBe(200);
    });

    it("validates text and tab", async () => {
      expect((await post({ text: "   ", tab: "pf" })).status).toBe(400);
      expect((await post({ text: "", tab: "pf" })).status).toBe(400);
      expect((await post({ text: "x".repeat(8001), tab: "pf" })).status).toBe(400);
      expect((await post({ text: ` ${"x".repeat(8000)} `, tab: "pf" })).status).toBe(200);
      expect((await post({ text: 5, tab: "pf" })).status).toBe(400);
      expect((await post({ text: "hi", tab: "nope" })).status).toBe(400);
      expect((await post({ text: "hi" })).status).toBe(400);
      expect((await post("not json")).status).toBe(400);
      expect((await app.request("/api/chat", { method: "POST", body: JSON.stringify({ text: "hi", tab: "pf" }) })).status).toBe(401);
    });

    it("streams the chat state first, then new messages", async () => {
      const r = await app.request("/api/chat/events", cookie("tk"));
      expect(r.status).toBe(200);
      const reader = r.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      const until = async (re: RegExp) => {
        while (!re.test(buf)) buf += dec.decode((await reader.read()).value);
      };
      await until(/event: chat\ndata: .*\n\n/);
      const first = JSON.parse(/event: chat\ndata: (.*)\n/.exec(buf)![1]);
      expect(first.voice.state).toBe("asleep");
      expect(first.messages.length).toBeGreaterThan(0);
      await post({ text: "anyone there?", tab: "pf" });
      await until(/anyone there\?[\s\S]*event: voice/);
      expect(buf).toMatch(/event: message\ndata: .*"anyone there\?"/);
      await reader.cancel();
    });
  });
});
