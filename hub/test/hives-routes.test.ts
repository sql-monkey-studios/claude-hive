// Isolation on the multi-hive routes (issue #326): /h/<owner>/<config-repo>/ answers only collaborators on that config
// repo. Anyone else, signed out or signed in, gets the same 404 a hive that does not exist gets: not even its name.
import { beforeEach, describe, expect, it } from "vitest";
import { createApp, type StoreView, type VoiceView } from "../src/server/app.js";
import { signSession } from "../src/server/auth.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { Membership } from "../src/server/hives/github.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { HiveProtocol } from "../src/server/hives/protocol.js";
import type { Parsed } from "../src/shared/core/protocol.js";

const HIVE = "acme/acme-hive";
const config: HubConfig = { hiveName: "the hive", studioName: "Old Studio", projects: [{ id: "pf", name: "Pickfight", repo: "o/pf", topicEnv: "T" }], hives: [HIVE] };
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true, voiceToken: null,
};
const store = {
  allowedHandles: () => new Set(["tk"]),
  projects: () => [],
} as unknown as StoreView;
const voice = {} as VoiceView;

let collaborators: Set<string>;
let githubDown: boolean;
let calls: number;
let now: number;

function makeApp(siteHive?: string) {
  const membership = new Membership(
    {
      isCollaborator: async (hive, login): Promise<Parsed<boolean>> => {
        calls++;
        if (githubDown) return { ok: false, error: "GitHub answered 502" };
        return { ok: true, value: hive.toLowerCase() === HIVE && collaborators.has(login.toLowerCase()) };
      },
    },
    () => now,
  );
  const protocol = new HiveProtocol({
    hives: [HIVE],
    store: new LiveStore(new HubDb(":memory:").raw),
    membership,
    now: () => now,
    decisions: { get: async () => ({ decisions: { name: "Acme Secret Project", release: "v2.0.0", ntfyTopic: null, projects: [], accounts: {} }, error: null }) },
  });
  return createApp({ config, env, store, voice, hives: { protocol, membership }, loginForCode: async (code) => code, ...(siteHive ? { siteHive } : {}) });
}

const as = (login: string) => ({ headers: { Cookie: `hub_session=${signSession(login, env.sessionSecret)}` } });

beforeEach(() => {
  collaborators = new Set(["ann", "tk"]);
  githubDown = false;
  calls = 0;
  now = 1_000_000_000_000;
});

describe("/h/<owner>/<config-repo>/ isolation", () => {
  it("shows a member the hive, its name included", async () => {
    const app = makeApp();
    const res = await app.request(`/h/${HIVE}/api/hive`, as("ann"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ hive: HIVE, name: "Acme Secret Project", tm: null, machines: [], fires: [] });
    expect(await (await app.request(`/h/${HIVE}/api/me`, as("ann"))).json()).toEqual({ login: "ann", hive: HIVE });
  });

  it("gives a non-member the same 404 as a hive that does not exist, on every path, without the name", async () => {
    const app = makeApp();
    const ghost = await app.request("/h/no/such-hive/api/hive", as("mallory"));
    const ghostBody = await ghost.text();
    expect(ghost.status).toBe(404);
    for (const path of [`/h/${HIVE}`, `/h/${HIVE}/`, `/h/${HIVE}/api/hive`, `/h/${HIVE}/api/live`, `/h/${HIVE}/api/me`, `/h/${HIVE}/anything`]) {
      const res = await app.request(path, as("mallory"));
      expect(res.status, path).toBe(404);
      const body = await res.text();
      expect(body, path).toBe(ghostBody);
      expect(body).not.toMatch(/Acme Secret Project/);
    }
    // a member of the old roster is no member of this hive either
    expect((await app.request(`/h/${HIVE}/api/hive`, as("sam"))).status).toBe(404);
  });

  it("gives a signed-out caller and a forged cookie the same 404", async () => {
    const app = makeApp();
    expect((await app.request(`/h/${HIVE}/api/hive`)).status).toBe(404);
    expect((await app.request(`/h/${HIVE}/api/hive`, { headers: { Cookie: "hub_session=ann.9999999999.forged" } })).status).toBe(404);
    expect(calls).toBe(0);
  });

  it("matches the hive name case-insensitively, as GitHub does", async () => {
    const app = makeApp();
    expect((await app.request("/h/ACME/Acme-Hive/api/hive", as("ann"))).status).toBe(200);
  });

  it("checks membership on every request, cached 5 minutes, so a removed collaborator loses access", async () => {
    const app = makeApp();
    expect((await app.request(`/h/${HIVE}/api/hive`, as("ann"))).status).toBe(200);
    expect((await app.request(`/h/${HIVE}/api/live`, as("ann"))).status).toBe(200);
    expect(calls).toBe(1);
    collaborators.delete("ann");
    now += 5 * 60_000 - 1;
    expect((await app.request(`/h/${HIVE}/api/hive`, as("ann"))).status).toBe(200);
    now += 1;
    expect((await app.request(`/h/${HIVE}/api/hive`, as("ann"))).status).toBe(404);
    expect(calls).toBe(2);
  });

  it("answers 503 when GitHub cannot say, never a yes, and does not cache the failure", async () => {
    const app = makeApp();
    githubDown = true;
    const res = await app.request(`/h/${HIVE}/api/hive`, as("ann"));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toMatch(/Acme/);
    githubDown = false;
    expect((await app.request(`/h/${HIVE}/api/hive`, as("ann"))).status).toBe(200);
  });

  it("lists only the hives the signed-in login is a member of", async () => {
    const app = makeApp();
    expect(await (await app.request("/h", as("ann"))).json()).toEqual({ login: "ann", hives: [HIVE] });
    expect(await (await app.request("/h", as("mallory"))).json()).toEqual({ login: "mallory", hives: [] });
    expect((await app.request("/h")).status).toBe(404);
  });
});

describe("sign-in for hive members", () => {
  const callback = async (app: ReturnType<typeof makeApp>, login: string) => {
    const res = await app.request(`/auth/callback?code=${login}&state=s1`, { headers: { Cookie: "hub_oauth_state=s1" } });
    return { status: res.status, location: res.headers.get("location"), cookie: res.headers.get("set-cookie") ?? "", text: res.status >= 400 ? await res.text() : "" };
  };

  it("signs in a hive member who is not on the old roster and sends them to their hive's page, but the old API stays roster-only", async () => {
    const app = makeApp();
    const r = await callback(app, "ann");
    expect(r.status).toBe(302);
    expect(r.location).toBe(`/h/${HIVE}/`);
    expect(r.cookie).toMatch(/hub_session=ann\./);
    expect((await app.request("/api/me", as("ann"))).status).toBe(401);
  });

  it("still signs in an old roster member to / and still refuses everyone else", async () => {
    const app = makeApp();
    expect(await callback(app, "tk")).toMatchObject({ status: 302, location: "/" });
    const no = await callback(app, "mallory");
    expect(no.status).toBe(403);
    expect(no.text).toBe("mallory is not a member of this hive (no collaborator access to its config repo).");
    githubDown = true;
    expect((await callback(app, "ann")).status).toBe(503);
  });

  it("lets a member of the site's hive use / and /api/*, landing on /, with the old roster as a fallback", async () => {
    const app = makeApp(HIVE);
    expect(await callback(app, "ann")).toMatchObject({ status: 302, location: "/" });
    expect((await app.request("/api/me", as("ann"))).status).toBe(200);
    expect((await app.request("/api/me", as("mallory"))).status).toBe(401);
    expect((await callback(app, "mallory")).status).toBe(403);
    // the old roster still gets in, without asking GitHub, even while GitHub is down
    githubDown = true;
    expect((await app.request("/api/me", as("tk"))).status).toBe(200);
  });

  it("caches the site membership check briefly, never caches a failure, and drops a removed collaborator", async () => {
    const app = makeApp(HIVE);
    expect((await app.request("/api/me", as("ann"))).status).toBe(200);
    const asked = calls;
    expect((await app.request("/api/projects", as("ann"))).status).toBe(200);
    expect(calls).toBe(asked);
    collaborators.delete("ann");
    now += 5 * 60_000 + 1;
    githubDown = true;
    expect((await app.request("/api/me", as("ann"))).status).toBe(503);
    githubDown = false;
    expect((await app.request("/api/me", as("ann"))).status).toBe(401);
  });
});
