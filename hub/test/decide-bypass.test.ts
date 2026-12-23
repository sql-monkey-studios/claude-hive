// Answers given in bypass permissions mode without the prompt (#642): always allowed (ADR 0008), and the mark they carry.
import { describe, expect, it } from "vitest";
import { createApp, type StoreView, type VoiceView } from "../src/server/app.js";
import { SESSION_COOKIE, signSession } from "../src/server/auth.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { CallerAuth } from "../src/server/hives/caller.js";

const HIVE = "acme/acme-hive";
const config: HubConfig = { hiveName: "the hive", studioName: "S", projects: [], hives: [HIVE] };
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true, voiceToken: "voice-tok",
};
const MEMBERS = new Set(["ann", "bob"]);

function make() {
  const decided: unknown[][] = [];
  const store = {
    allowedHandles: () => new Set<string>(),
    decisions: () => ({ hive: HIVE, id: "alpha-id", repo: "acme/alpha", decisions: [], unread: false }),
    decide: async (...a: unknown[]) => void decided.push(a),
  } as unknown as StoreView;
  const isMember = async (login: string) => ({ ok: true as const, value: MEMBERS.has(login.toLowerCase()) });
  const app = createApp({
    config, env, store, voice: {} as VoiceView, siteHive: HIVE,
    hives: { membership: { isMember: async (_hive, login) => isMember(login) } },
    hiveCaller: new CallerAuth({ verify: async (t) => t.replace(/^tok-/, ""), isMember }),
  });
  return { app, decided };
}

const MINE = "/api/me/decide-bypass";
const TERMINAL = `/hives/${HIVE}/decide-bypass`;
const cookie = (login: string) => ({ Cookie: `${SESSION_COOKIE}=${signSession(login, env.sessionSecret)}` });
const token = (login: string) => ({ Authorization: `GitHub tok-${login}` });
const send = (method: string, body: unknown, headers: Record<string, string>) => ({ method, headers: { ...headers, "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("the route an older release's hook asks first", () => {
  it("always says on, to a member only, and takes no write", async () => {
    const { app } = make();
    for (const login of ["ann", "bob"]) expect(await (await app.request(TERMINAL, { headers: token(login) })).json()).toEqual({ on: true });
    expect((await app.request(TERMINAL)).status).toBe(401);
    expect((await app.request(TERMINAL, { headers: token("mallory") })).status).toBe(403);
    expect((await app.request("/hives/other/hive/decide-bypass", { headers: token("ann") })).status).toBe(404);
    for (const method of ["PUT", "POST", "PATCH", "DELETE"]) expect((await app.request(TERMINAL, send(method, { on: false }, token("ann")))).status).toBe(404);
  });

  it("the site has no setting to read or write", async () => {
    const { app } = make();
    expect((await app.request(MINE, { headers: cookie("ann") })).status).toBe(404);
    expect((await app.request(MINE, send("PUT", { on: false }, cookie("ann")))).status).toBe(404);
  });
});

describe("an answer given without a prompt (#642)", () => {
  const DECIDE = `/hives/${HIVE}/decisions/5?project=acme%2Falpha`;

  it("is still refused from somebody who is not a member", async () => {
    const { app, decided } = make();
    expect((await app.request(DECIDE, send("POST", { verdict: "approve", unprompted: true }, token("mallory")))).status).toBe(403);
    expect(decided).toEqual([]);
  });

  it("the terminal's route passes the mark on, and only a plain true", async () => {
    const { app, decided } = make();
    for (const body of [{ verdict: "approve", unprompted: true }, { verdict: "approve" }, { verdict: "approve", unprompted: "yes" }])
      expect((await app.request(DECIDE, send("POST", body, token("ann")))).status).toBe(204);
    const plain = ["ann", "alpha-id", 5, "approve", null, null, null];
    expect(decided).toEqual([[...plain, true], plain, plain]);
  });

  it("an answer on the site is never marked", async () => {
    const { app, decided } = make();
    expect((await app.request("/api/projects/alpha-id/decisions/5", send("POST", { verdict: "approve", unprompted: true }, cookie("ann")))).status).toBe(204);
    expect(decided).toEqual([["ann", "alpha-id", 5, "approve", null, null, null]]);
  });
});
