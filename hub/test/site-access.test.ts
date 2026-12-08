// Who may sign in and use the site (issue #326, #369): a collaborator on the site's hive's config repo may use / and
// /api/*, checked on every request through the membership cache (5 minutes, a failed check is never cached and never a
// yes). The old roster still gets in without asking GitHub. Anyone else is refused at sign-in.
import { beforeEach, describe, expect, it } from "vitest";
import { createApp, type StoreView, type VoiceView } from "../src/server/app.js";
import { signSession } from "../src/server/auth.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { Membership } from "../src/server/hives/github.js";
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
  return createApp({ config, env, store, voice, hives: { membership }, loginForCode: async (code) => code, ...(siteHive ? { siteHive } : {}) });
}

const as = (login: string) => ({ headers: { Cookie: `hub_session=${signSession(login, env.sessionSecret)}` } });

beforeEach(() => {
  collaborators = new Set(["ann", "tk"]);
  githubDown = false;
  calls = 0;
  now = 1_000_000_000_000;
});

const callback = async (app: ReturnType<typeof makeApp>, login: string) => {
  const res = await app.request(`/auth/callback?code=${login}&state=s1`, { headers: { Cookie: "hub_oauth_state=s1" } });
  return { status: res.status, location: res.headers.get("location"), cookie: res.headers.get("set-cookie") ?? "", text: res.status >= 400 ? await res.text() : "" };
};

describe("sign-in without a site hive", () => {
  it("still signs in an old roster member to / and refuses everyone else, a hive member included", async () => {
    const app = makeApp();
    expect(await callback(app, "tk")).toMatchObject({ status: 302, location: "/" });
    const no = await callback(app, "mallory");
    expect(no.status).toBe(403);
    expect(no.text).toBe("mallory is not a member of this hive (no collaborator access to its config repo).");
    // a collaborator on a hive this hub serves is refused too: there is no page for it any more (the /h/ page is gone)
    const ann = await callback(app, "ann");
    expect(ann.status).toBe(403);
    expect(ann.cookie).not.toMatch(/hub_session=/);
    expect(calls).toBe(0);
  });
});

describe("the site's hive", () => {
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

  it("answers 503 at sign-in when GitHub cannot say whether a non-roster login is a member, and signs no one in", async () => {
    const app = makeApp(HIVE);
    githubDown = true;
    const r = await callback(app, "ann");
    expect(r.status).toBe(503);
    expect(r.cookie).not.toMatch(/hub_session=/);
    expect(r.text).toBe("Could not check your hive membership with GitHub. Go back and try again.");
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
