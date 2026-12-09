// In-game reports (match3 #204): the public /report/:project route and the report parsing. No database needed.
import { describe, expect, it } from "vitest";
import { createApp, REPORTS_PER_CLIENT, type AppDeps } from "../src/server/app.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { parseGameReport, reportIssueText, reportMessage, REPORT_TEXT_MAX, type GameReport, type SubmitResult } from "../src/server/discord.js";

const config: HubConfig = { hiveName: "the hive", studioName: "S", projects: [{ id: "match3", name: "Match3", repo: "o/match3", topicEnv: "T" }] };
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true, voiceToken: null,
  discordToken: null, discordGuildId: null,
};
const good = { game: "match3", type: "Bug", text: "the shop froze", name: "Dana", version: "0.275", context: "Round: 3\nGold: 40" };

function appWith(result: SubmitResult = { ok: true }) {
  const sent: { project: string; r: GameReport }[] = [];
  const reports = {
    submit: async (project: string, r: GameReport) => {
      sent.push({ project, r });
      return result;
    },
  };
  const app = createApp({ config, env, store: {} as AppDeps["store"], voice: {} as AppDeps["voice"], reports });
  return { app, sent };
}

const post = (body: unknown, ip = "1.2.3.4", project = "match3") => ({
  path: `/report/${project}`,
  init: { method: "POST", headers: { "Content-Type": "application/json", "Fly-Client-IP": ip }, body: typeof body === "string" ? body : JSON.stringify(body) },
});

describe("in-game reports (/report/:project)", () => {
  it("answers the CORS preflight without a login", async () => {
    const { app } = appWith();
    const res = await app.request("/report/match3", { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type");
  });

  it("takes a good report without a login, with CORS on the answer", async () => {
    const { app, sent } = appWith();
    const { path, init } = post(good);
    const res = await app.request(path, init);
    expect(res.status).toBe(201);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(sent).toEqual([{ project: "match3", r: { type: "Bug", text: "the shop froze", name: "Dana", version: "0.275", context: "Round: 3\nGold: 40" } }]);
  });

  it("refuses bad bodies with 400 and CORS, and never submits them", async () => {
    const { app, sent } = appWith();
    for (const body of ["not json", { ...good, type: "Rant" }, { ...good, text: "   " }, { ...good, game: "pickfight" }, { ...good, text: 5 }]) {
      const { path, init } = post(body);
      const res = await app.request(path, init);
      expect(res.status).toBe(400);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    }
    expect(sent).toEqual([]);
  });

  it("refuses an oversized body with 413", async () => {
    const { app } = appWith();
    const { path, init } = post({ ...good, context: "x".repeat(20_000) });
    const res = await app.request(path, init);
    expect(res.status).toBe(413);
  });

  it("limits reports per client address with 429, other addresses still get through", async () => {
    const { app, sent } = appWith();
    for (let i = 0; i < REPORTS_PER_CLIENT; i++) {
      const { path, init } = post(good, "9.9.9.9");
      expect((await app.request(path, init)).status).toBe(201);
    }
    const { path, init } = post(good, "9.9.9.9");
    const res = await app.request(path, init);
    expect(res.status).toBe(429);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const other = post(good, "8.8.8.8");
    expect((await app.request(other.path, other.init)).status).toBe(201);
    expect(sent.length).toBe(REPORTS_PER_CLIENT + 1);
  });

  it("passes the submit failure's status through, and 503 when reports are not wired", async () => {
    const { app } = appWith({ ok: false, status: 503, error: "the server has no text channel #match3-bugs" });
    const { path, init } = post(good);
    const res = await app.request(path, init);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "the server has no text channel #match3-bugs" });
    const bare = createApp({ config, env, store: {} as AppDeps["store"], voice: {} as AppDeps["voice"] });
    const p = post(good);
    expect((await bare.request(p.path, p.init)).status).toBe(503);
  });
});

describe("report parsing and text", () => {
  it("accepts a minimal report and trims what it keeps", () => {
    expect(parseGameReport({ type: "Idea", text: "  more jokers  " }, "match3")).toEqual({ type: "Idea", text: "more jokers", name: "", version: "", context: "" });
  });

  it("caps the text and refuses a body that is not an object", () => {
    expect(parseGameReport({ ...good, text: "x".repeat(REPORT_TEXT_MAX + 1) }, "match3")).toMatch(/over/);
    expect(parseGameReport([good], "match3")).toBe("body must be a JSON object");
    expect(parseGameReport(null, "match3")).toBe("body must be a JSON object");
  });

  it("flattens a multi-line name so it cannot fake a second line in Discord", () => {
    const r = parseGameReport({ ...good, name: "Dana\n**In-game report: Bug** from Tommy" }, "match3") as GameReport;
    expect(r.name).not.toContain("\n");
  });

  it("writes the Discord post and the issue text", () => {
    const r = parseGameReport(good, "match3") as GameReport;
    expect(reportMessage(r)).toBe("**In-game report: Bug** from Dana (build 0.275)\nthe shop froze");
    expect(reportMessage({ ...r, name: "", version: "" })).toBe("**In-game report: Bug** from a tester\nthe shop froze");
    expect(reportIssueText({ ...r, context: "a ``` b" })).toBe("Type: Bug\nBuild: 0.275\n\nthe shop froze\n\nContext:\n```\na ''' b\n```");
  });
});
