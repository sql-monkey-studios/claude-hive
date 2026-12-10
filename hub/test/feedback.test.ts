import { describe, expect, it } from "vitest";
import { CLIENT_WINDOW_MS, FILE_RETRY_MS, Feedback, MAX_BODY_BYTES, MAX_CONTEXT, PER_CLIENT, PER_PROJECT, discordText, parseReport } from "../src/server/feedback.js";
import { IntakeLedger, type DiscordApi, type DiscordChannel } from "../src/server/discord.js";
import { createApp, type StoreView } from "../src/server/app.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { VoiceHub } from "../src/server/voice.js";
import { decisionItems } from "../src/server/state.js";
import type { GhIssue } from "../src/server/github.js";

const GUILD = "1000000000000000001";
const PROJECTS = [{ id: "match3", repo: "tkneeland/match3" }];
const report = (extra: Record<string, unknown> = {}) => ({ game: "match3", type: "Bug", text: "the shop froze", name: "Dana", version: "0.256", context: "Build: 0.256\nGold: 4", ...extra });

function setup(channels: DiscordChannel[] = [{ id: "2000000000000000001", name: "match3-bugs", type: 0 }]) {
  const posts: { channelId: string; text: string }[] = [];
  const created: string[] = [];
  const issues: { repo: string; title: string; body: string; labels: string[] }[] = [];
  const f = { failPost: false, failIssue: false, failChannels: false, clock: 1_000_000 };
  const api: DiscordApi = {
    channels: async () => {
      if (f.failChannels) throw new Error("Discord 403");
      return channels;
    },
    latestMessageId: async () => null,
    messagesAfter: async () => [],
    reply: async () => "0",
    message: async () => null,
    post: async (channelId, text) => {
      if (f.failPost) throw new Error("Discord 500");
      posts.push({ channelId, text });
      return `300000000000000000${posts.length}`;
    },
    createChannel: async (_g, name) => {
      created.push(name);
      const ch = { id: "2000000000000000009", name, type: 0 };
      channels.push(ch);
      return ch;
    },
  };
  const github = {
    createIssue: async (repo: string, title: string, body: string, labels: string[]) => {
      if (f.failIssue) throw new Error("GitHub 422");
      issues.push({ repo, title, body, labels });
      return { number: 100 + issues.length, html_url: "u" };
    },
  };
  const ledger = new IntakeLedger(new HubDb(":memory:").raw);
  const logs: string[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const later = (fn: () => void, ms: number) => void timers.push({ fn, ms });
  const make = (over: { api?: DiscordApi | null; guildId?: string | null } = {}) =>
    new Feedback({ api: "api" in over ? over.api! : api, guildId: "guildId" in over ? over.guildId! : GUILD, projects: () => PROJECTS, ledger, github, now: () => f.clock, later, log: (l) => logs.push(l) });
  /** runs the next pending retry and lets its promise settle */
  const tick = async () => {
    timers.shift()!.fn();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { feedback: make(), make, posts, created, issues, ledger, logs, f, channels, timers, tick };
}

describe("parseReport", () => {
  it("accepts a normal report and trims and scrubs it", () => {
    const r = parseReport(report({ text: "  my card 4111 1111 1111 1111 broke  ", name: " Dana " }), "match3");
    expect(r).toMatchObject({ type: "Bug", name: "Dana", version: "0.256" });
    expect((r as { text: string }).text).toContain("[redacted]");
    expect((r as { text: string }).text).not.toContain("4111");
  });
  it("keeps the name and version on one line", () => {
    const r = parseReport(report({ name: "Dana\n**@everyone**", version: "0.1\n2" }), "match3") as { name: string; version: string };
    expect(r.name).toBe("Dana **@everyone**");
    expect(r.version).toBe("0.1 2");
  });
  it("refuses a bad shape, type, game or length", () => {
    expect(parseReport([], "match3")).toMatch(/JSON object/);
    expect(parseReport(report({ type: "Spam" }), "match3")).toMatch(/type must be one of/);
    expect(parseReport(report({ game: "pickfight" }), "match3")).toMatch(/game must be/);
    expect(parseReport(report({ text: "   " }), "match3")).toMatch(/empty/);
    expect(parseReport(report({ text: "x".repeat(1001) }), "match3")).toMatch(/longer than/);
    expect(parseReport(report({ name: "n".repeat(41) }), "match3")).toMatch(/name is longer/);
    expect(parseReport(report({ text: 5 }), "match3")).toMatch(/must be strings/);
  });
  it("trims an over-long context instead of refusing the report", () => {
    const r = parseReport(report({ context: "c".repeat(5000) }), "match3");
    expect((r as { context: string }).context.length).toBe(MAX_CONTEXT);
  });
});

describe("discordText", () => {
  it("stays under Discord's limit, splits @ and keeps a fence in the context from breaking out", () => {
    const t = discordText({ type: "Bug", text: "hi @everyone " + "y".repeat(1000), name: "", version: "1", context: "a ``` @here b ".repeat(80) });
    expect(t.length).toBeLessThanOrEqual(2000);
    expect(t).not.toContain("@everyone");
    expect(t).toContain("**Bug** from anonymous, build 1");
    expect((t.match(/```/g) ?? []).length).toBeLessThanOrEqual(2);
  });
});

describe("Feedback.submit", () => {
  it("posts to the project's bugs channel, files a needs-triage issue linking it, and shows up as a decision", async () => {
    const s = setup();
    const r = await s.feedback.submit("match3", report(), "1.2.3.4");
    expect(r).toEqual({ status: 200, body: { ok: true, issue: 101 } });
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]!.channelId).toBe("2000000000000000001");
    expect(s.posts[0]!.text).toContain("the shop froze");
    expect(s.issues[0]).toMatchObject({ repo: "tkneeland/match3", labels: ["needs-triage"] });
    expect(s.issues[0]!.body).toContain("Discord message: 3000000000000000001");
    expect(s.issues[0]!.body).toContain("Source: Dana in #match3-bugs, https://discord.com/channels/" + GUILD);
    // a person's reply to the report in Discord is added to the issue (the ledger knows the message)
    expect(s.ledger.reportFor("3000000000000000001")).toEqual({ messageId: "3000000000000000001", project: "match3", issue: 101 });
    // the hub's decisions reader picks it up as a suggestion from the channel, by the player's handle
    const issue = { number: 101, title: s.issues[0]!.title, html_url: "x", body: s.issues[0]!.body, labels: [{ name: "needs-triage" }], assignees: [], user: null, state: "open" } as GhIssue;
    const items = decisionItems([issue]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ number: 101, kind: "suggestion", author: "Dana", channel: "match3-bugs", discordId: "3000000000000000001" });
  });

  it("creates the channel when the server has none, and says so when it cannot", async () => {
    const s = setup([]);
    expect((await s.feedback.submit("match3", report(), "a")).status).toBe(200);
    expect(s.created).toEqual(["match3-bugs"]);
    const bad = setup([]);
    bad.f.failChannels = true;
    expect((await bad.feedback.submit("match3", report(), "a")).status).toBe(503);
    expect(bad.issues).toHaveLength(0);
  });

  it("is a 503 when the bot is not set up and a 404 for an unknown project", async () => {
    const s = setup();
    expect((await s.make({ api: null }).submit("match3", report(), "a")).status).toBe(503);
    expect((await s.make({ guildId: null }).submit("match3", report(), "a")).status).toBe(503);
    expect((await s.feedback.submit("nope", report({ game: "nope" }), "a")).status).toBe(404);
    expect(s.posts).toHaveLength(0);
  });

  it("answers an identical retry without posting twice", async () => {
    const s = setup();
    await s.feedback.submit("match3", report(), "a");
    const again = await s.feedback.submit("match3", report(), "a");
    expect(again).toEqual({ status: 200, body: { ok: true, issue: 101 } });
    expect(s.posts).toHaveLength(1);
    // another sender's identical text is its own report
    await s.feedback.submit("match3", report(), "b");
    expect(s.posts).toHaveLength(2);
  });

  it("rate-limits one client, then the whole project, and lets the client back after the window", async () => {
    const s = setup();
    for (let i = 0; i < PER_CLIENT; i++) expect((await s.feedback.submit("match3", report({ text: `bug ${i}` }), "a")).status).toBe(200);
    const limited = await s.feedback.submit("match3", report({ text: "one more" }), "a");
    expect(limited.status).toBe(429);
    expect((limited as { retryAfter: number }).retryAfter).toBeGreaterThan(0);
    expect(s.posts).toHaveLength(PER_CLIENT);
    s.f.clock += CLIENT_WINDOW_MS;
    expect((await s.feedback.submit("match3", report({ text: "later" }), "a")).status).toBe(200);

    const p = setup();
    for (let i = 0; i < PER_PROJECT; i++) expect((await p.feedback.submit("match3", report({ text: `bug ${i}` }), `c${i}`)).status).toBe(200);
    expect((await p.feedback.submit("match3", report({ text: "overflow" }), "fresh")).status).toBe(429);
  });

  it("counts a failed delivery against the limit and reports the failure", async () => {
    const s = setup();
    s.f.failPost = true;
    for (let i = 0; i < PER_CLIENT; i++) expect((await s.feedback.submit("match3", report({ text: `bug ${i}` }), "a")).status).toBe(502);
    s.f.failPost = false;
    expect((await s.feedback.submit("match3", report({ text: "again" }), "a")).status).toBe(429);
  });

  it("a report in Discord is received even when GitHub fails: no 502, a resend is not reposted, the issue is filed on retry", async () => {
    const s = setup();
    s.f.failIssue = true;
    expect(await s.feedback.submit("match3", report(), "a")).toEqual({ status: 200, body: { ok: true, issue: null } });
    expect(s.posts).toHaveLength(1);
    expect(s.logs.join("\n")).toContain("stays");
    // the tester resends: answered, not posted to Discord a second time
    expect((await s.feedback.submit("match3", report(), "a")).status).toBe(200);
    expect(s.posts).toHaveLength(1);
    // GitHub is still down for the first retry, back for the second
    expect(s.timers[0]!.ms).toBe(FILE_RETRY_MS[0]);
    await s.tick();
    expect(s.issues).toHaveLength(0);
    s.f.failIssue = false;
    await s.tick();
    expect(s.issues).toHaveLength(1);
    expect(s.ledger.reportFor("3000000000000000001")).toMatchObject({ issue: 101 });
    expect(await s.feedback.submit("match3", report(), "a")).toEqual({ status: 200, body: { ok: true, issue: 101 } });
    expect(s.timers).toHaveLength(0);
  });

  it("gives up after the last retry and says the Discord message needs filing by hand", async () => {
    const s = setup();
    s.f.failIssue = true;
    await s.feedback.submit("match3", report(), "a");
    for (let i = 0; i < FILE_RETRY_MS.length; i++) await s.tick();
    expect(s.timers).toHaveLength(0);
    expect(s.issues).toHaveLength(0);
    expect(s.logs.join("\n")).toContain("needs filing by hand");
  });
});

describe("POST /feedback/:project", () => {
  const config: HubConfig = { hiveName: "h", studioName: "s", projects: [] };
  const env: HubEnv = { port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "c", githubClientSecret: "s", sessionSecret: "k", devUser: null, production: true, voiceToken: null };
  const mkApp = (feedback = setup().feedback) =>
    createApp({
      config,
      env,
      store: {} as StoreView,
      voice: new VoiceHub({ chat: new HubDb(":memory:").chat, token: null, weekly: () => new Map(), context: () => { throw new Error("none"); } }),
      feedback,
    });
  const post = (app: ReturnType<typeof mkApp>, body: string, headers: Record<string, string> = {}) =>
    app.request("/feedback/match3", { method: "POST", body, headers: { "Content-Type": "application/json", ...headers } });

  it("needs no login, answers the CORS preflight and sets CORS on the answer", async () => {
    const app = mkApp();
    const pre = await app.request("/feedback/match3", { method: "OPTIONS", headers: { Origin: "https://x.itch.zone", "Access-Control-Request-Method": "POST" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-headers")).toContain("Content-Type");
    const ok = await post(app, JSON.stringify(report()), { "fly-client-ip": "9.9.9.9" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("*");
    expect(await ok.json()).toEqual({ ok: true, issue: 101 });
  });

  it("answers 400 for bad JSON, 413 for a huge body, 429 with Retry-After, all with CORS", async () => {
    const app = mkApp();
    const bad = await post(app, "{nope");
    expect(bad.status).toBe(400);
    expect(bad.headers.get("access-control-allow-origin")).toBe("*");
    const big = await post(app, JSON.stringify(report({ text: "x".repeat(MAX_BODY_BYTES) })), { "Content-Length": String(MAX_BODY_BYTES + 1000) });
    expect(big.status).toBe(413);
    expect(big.headers.get("access-control-allow-origin")).toBe("*");
    let last: Response | null = null;
    for (let i = 0; i <= PER_CLIENT; i++) last = await post(app, JSON.stringify(report({ text: `bug ${i}` })), { "fly-client-ip": "7.7.7.7" });
    expect(last!.status).toBe(429);
    expect(Number(last!.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(last!.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("is 404 when the hub has no feedback set up, and the rest of /api still needs a login", async () => {
    const app = createApp({ config, env, store: {} as StoreView, voice: new VoiceHub({ chat: new HubDb(":memory:").chat, token: null, weekly: () => new Map(), context: () => { throw new Error("none"); } }) });
    expect((await post(app, "{}")).status).toBe(404);
    expect((await app.request("/api/me")).status).toBe(401);
  });
});
