// A member's own setting (#642): whether their session may answer decisions in bypass permissions mode without the prompt.
// Written only by a signed-in browser session on the site, for that signed-in member; read by their terminal with their GitHub
// token. And the mark an answer given that way carries.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createApp, type StoreView, type VoiceView } from "../src/server/app.js";
import { SESSION_COOKIE, signSession } from "../src/server/auth.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { CallerAuth } from "../src/server/hives/caller.js";
import { BypassSetting } from "../src/web/App";

const HIVE = "acme/acme-hive";
const config: HubConfig = { hiveName: "the hive", studioName: "S", projects: [], hives: [HIVE] };
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true, voiceToken: "voice-tok",
};
const MEMBERS = new Set(["ann", "bob"]);

function make(db = new HubDb(":memory:"), settings = true) {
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
    ...(settings ? { memberSettings: db } : {}),
  });
  return { app, db, decided };
}

const MINE = "/api/me/decide-bypass";
const TERMINAL = `/hives/${HIVE}/decide-bypass`;
const cookie = (login: string) => ({ Cookie: `${SESSION_COOKIE}=${signSession(login, env.sessionSecret)}` });
const token = (login: string) => ({ Authorization: `GitHub tok-${login}` });
const send = (method: string, body: unknown, headers: Record<string, string>) => ({ method, headers: { ...headers, "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
type App = ReturnType<typeof make>["app"];
const onSite = async (app: App, login: string) => (await app.request(MINE, { headers: cookie(login) })).json();
const onTerminal = async (app: App, login: string) => (await app.request(TERMINAL, { headers: token(login) })).json();

describe("the setting (#642)", () => {
  it("is off until the member turns it on, and each member's is their own", async () => {
    const { app } = make();
    expect(await onSite(app, "ann")).toEqual({ on: false });
    expect(await onTerminal(app, "ann")).toEqual({ on: false });
    const r = await app.request(MINE, send("PUT", { on: true }, cookie("ann")));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ on: true });
    expect(await onSite(app, "ann")).toEqual({ on: true });
    expect(await onTerminal(app, "Ann")).toEqual({ on: true });
    expect(await onSite(app, "bob")).toEqual({ on: false });
    expect(await onTerminal(app, "bob")).toEqual({ on: false });
    await app.request(MINE, send("PUT", { on: false }, cookie("ann")));
    expect(await onTerminal(app, "ann")).toEqual({ on: false });
  });

  it("survives a hub restart", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "hub-bypass-")), "hub.db");
    await make(new HubDb(path)).app.request(MINE, send("PUT", { on: true }, cookie("ann")));
    expect(await onTerminal(make(new HubDb(path)).app, "ann")).toEqual({ on: true });
  });

  it.each<[string, unknown]>([
    ["names another member", { on: true, login: "bob" }],
    ["names another member instead", { login: "bob" }],
    ["is not a yes or a no", { on: "true" }],
    ["is empty", {}],
    ["is a list", [true]],
    ["is not JSON", "on"],
  ])("refuses a write whose body %s, and changes nobody's", async (_what, body) => {
    const { app, db } = make();
    expect((await app.request(MINE, send("PUT", body, cookie("ann")))).status).toBe(400);
    expect([db.decideBypass("ann"), db.decideBypass("bob")]).toEqual([false, false]);
  });

  it.each<[string, Record<string, string>, number]>([
    ["an unsigned request", {}, 401],
    ["a member's GitHub token, as their machines and terminal sign in", token("ann"), 401],
    ["the same token as a bearer", { Authorization: "Bearer tok-ann" }, 401],
    ["the voice hosts' token", { Authorization: "Bearer voice-tok" }, 401],
    ["a cookie signed with another secret", { Cookie: `${SESSION_COOKIE}=${signSession("ann", "not-it")}` }, 401],
    ["the signed cookie of somebody who is not a member", cookie("mallory"), 401],
  ])("refuses %s", async (_what, headers, status) => {
    const { app, db } = make();
    expect((await app.request(MINE, send("PUT", { on: true }, headers))).status).toBe(status);
    expect((await app.request(MINE, { headers })).status).toBe(status);
    expect(db.decideBypass("ann")).toBe(false);
  });

  it("the terminal's route only reads: no write exists there, and it needs the member's own token", async () => {
    const { app, db } = make();
    for (const method of ["PUT", "POST", "PATCH", "DELETE"]) expect((await app.request(TERMINAL, send(method, { on: true }, { ...token("ann"), ...cookie("ann") }))).status).toBe(404);
    expect(db.decideBypass("ann")).toBe(false);
    expect((await app.request(TERMINAL)).status).toBe(401);
    expect((await app.request(TERMINAL, { headers: cookie("ann") })).status).toBe(401);
    expect((await app.request(TERMINAL, { headers: token("mallory") })).status).toBe(403);
    expect((await app.request("/hives/other/hive/decide-bypass", { headers: token("ann") })).status).toBe(404);
  });
});

describe("an answer given without a prompt (#642)", () => {
  const DECIDE = `/hives/${HIVE}/decisions/5?project=acme%2Falpha`;

  it.each<[string, (app: App) => Promise<unknown>]>([
    ["the member never turned it on", async () => {}],
    ["the member turned it off again", async (app) => {
      await app.request(MINE, send("PUT", { on: true }, cookie("ann")));
      await app.request(MINE, send("PUT", { on: false }, cookie("ann")));
    }],
    ["only another member turned it on", async (app) => app.request(MINE, send("PUT", { on: true }, cookie("bob")))],
  ])("is refused with 403, recording nothing, when %s", async (_what, set) => {
    const { app, decided } = make();
    await set(app);
    const r = await app.request(DECIDE, send("POST", { verdict: "approve", unprompted: true }, token("ann")));
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toContain("without a prompt");
    expect(decided).toEqual([]);
  });

  it("is refused with 403 when member settings are unavailable; a prompted answer still goes through", async () => {
    const { app, decided } = make(undefined, false);
    expect((await app.request(DECIDE, send("POST", { verdict: "approve", unprompted: true }, token("ann")))).status).toBe(403);
    expect(decided).toEqual([]);
    expect((await app.request(DECIDE, send("POST", { verdict: "approve" }, token("ann")))).status).toBe(204);
    expect(decided).toHaveLength(1);
  });

  it("the terminal's route passes the mark on, and only a plain true", async () => {
    const { app, decided } = make();
    await app.request(MINE, send("PUT", { on: true }, cookie("ann")));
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

describe("the Settings page control (#642)", () => {
  const html = (on: boolean | null, busy = false) => renderToStaticMarkup(createElement(BypassSetting, { on, busy, onChange: () => {} }));

  it("shows the member's own setting by name, off or on, and says what turning it on accepts", () => {
    expect(html(false)).toContain("Answer decisions in bypass permissions mode");
    expect(html(false)).not.toContain('checked=""');
    expect(html(true)).toContain('checked=""');
    expect(html(false)).toMatch(/ticket or Discord/);
  });

  it("cannot be flipped before it has loaded or while it saves", () => {
    expect(html(null)).toContain('disabled=""');
    expect(html(false, true)).toContain('disabled=""');
    expect(html(false)).not.toContain('disabled=""');
  });
});
