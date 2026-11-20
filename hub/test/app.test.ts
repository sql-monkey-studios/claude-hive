import { describe, expect, it } from "vitest";
import { createApp, type StoreView } from "../src/server/app.js";
import { signSession, verifySession } from "../src/server/auth.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import type { ProjectState } from "../src/shared/types.js";

const config: HubConfig = { hiveName: "the SQL Monkey", studioName: "SQL Monkey Studios", projects: [{ id: "pf", name: "Pickfight", repo: "o/pf", topicEnv: "T" }] };
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true,
};
const state = { id: "pf", name: "Pickfight" } as ProjectState;
const store: StoreView = {
  projects: () => [{ id: "pf", name: "Pickfight", repo: "o/pf" }],
  state: (id) => (id === "pf" ? state : null),
  onChange: () => () => {},
  allowedHandles: () => new Set(["tk", "sam"]),
  studioState: () => ({ repo: "o/studio", rosterFrom: "studio", accounts: [], stack: [], activity: [], source: { ok: true, at: 1, error: null } }),
  setActive: async (login, handle, on) => {
    if (handle === "nobody") throw Object.assign(new Error("nobody is not in the roster"), { status: 400 });
    calls.push(`${login} ${handle} ${on}`);
  },
  setStack: async (login, repos) => {
    calls.push(`${login} ${repos.join(",")}`);
  },
};
const calls: string[] = [];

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
  const app = createApp({ config, env, store, loginForCode: async (code) => (code === "good" ? "Sam" : "stranger") });
  const cookie = (login: string) => ({ headers: { Cookie: `hub_session=${signSession(login, env.sessionSecret)}` } });

  it("requires login for the API", async () => {
    expect((await app.request("/api/me")).status).toBe(401);
  });
  it("serves a roster member", async () => {
    const r = await app.request("/api/me", cookie("tk"));
    expect(await r.json()).toEqual({ login: "tk", hiveName: "the SQL Monkey", studioName: "SQL Monkey Studios" });
    expect((await app.request("/api/projects/pf/state", cookie("tk"))).status).toBe(200);
    expect((await app.request("/api/projects/nope/state", cookie("tk"))).status).toBe(404);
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
    expect(calls).toEqual(["sam tk false", "sam o/b,o/a"]);
    expect((await put("/api/studio/accounts/tk", { active: "no" })).status).toBe(400);
    expect((await put("/api/studio/stack", { repos: [1] })).status).toBe(400);
    expect((await put("/api/studio/accounts/nobody", { active: true })).status).toBe(400);
    expect((await app.request("/api/studio/stack", { method: "PUT", body: "{}" })).status).toBe(401);
  });
});
