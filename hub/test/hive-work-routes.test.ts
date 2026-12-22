// GET /hives/:owner/:repo/board and /available (#493): signed in with a member's own GitHub token (no cookie), the same
// caller check as every hive route, and served only for the hive the site shows.
import { describe, expect, it } from "vitest";
import { createApp, type StoreView, type VoiceView } from "../src/server/app.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { fireEntry } from "../src/server/sitehive.js";
import { CallerAuth } from "../src/server/hives/caller.js";
import type { Parsed } from "../src/shared/core/protocol.js";

const HIVE = "acme/acme-hive";
const config: HubConfig = { hiveName: "the hive", studioName: "S", projects: [], hives: [HIVE] };
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true, voiceToken: null,
};

function make(opts: { members?: string[]; githubDown?: boolean; hiveCaller?: boolean; siteHive?: string | null } = {}) {
  const asked: (string | undefined)[] = [];
  const store = {
    allowedHandles: () => new Set<string>(),
    work: (project?: string) => {
      asked.push(project);
      return { hive: HIVE, board: [{ number: 1 }], available: [{ number: 2 }], unread: ["o/down"] };
    },
    fires: () => ({ hive: HIVE, fires: [{ id: 1 }] }),
  } as unknown as StoreView;
  const members = new Set(opts.members ?? ["ann"]);
  const hiveCaller = new CallerAuth({
    verify: async (t) => (t === "bad" ? null : t.replace(/^tok-/, "")),
    isMember: async (login): Promise<Parsed<boolean>> => (opts.githubDown ? { ok: false, error: "GitHub answered 502" } : { ok: true, value: members.has(login) }),
  });
  const app = createApp({
    config, env, store, voice: {} as VoiceView,
    siteHive: opts.siteHive === undefined ? HIVE : opts.siteHive,
    hives: { membership: { isMember: async () => ({ ok: true, value: true }) } },
    ...(opts.hiveCaller === false ? {} : { hiveCaller }),
  });
  return { app, asked };
}
const withToken = (t: string) => ({ headers: { Authorization: `GitHub ${t}` } });

describe("the hive board and available routes (#493)", () => {
  it("serve the board and the available list to a member with their own GitHub token", async () => {
    const { app, asked } = make();
    const board = await app.request(`/hives/${HIVE}/board`, withToken("tok-ann"));
    expect(board.status).toBe(200);
    expect(await board.json()).toEqual({ hive: HIVE, board: [{ number: 1 }], unread: ["o/down"] });
    const av = await app.request(`/hives/${HIVE}/available?project=o%2Fpf`, { headers: { Authorization: "Bearer tok-ann" } });
    expect(await av.json()).toEqual({ hive: HIVE, available: [{ number: 2 }], unread: ["o/down"] });
    expect(asked).toEqual([undefined, "o/pf"]);
  });

  it("serve the FIREs to a member only (#599)", async () => {
    const { app } = make();
    const ok = await app.request(`/hives/${HIVE}/fires`, withToken("tok-ann"));
    expect(await ok.json()).toEqual({ hive: HIVE, fires: [{ id: 1 }] });
    expect((await app.request(`/hives/${HIVE}/fires`)).status).toBe(401);
    expect((await app.request(`/hives/${HIVE}/fires`, withToken("tok-mallory"))).status).toBe(403);
    expect((await app.request(`/hives/other/hive/fires`, withToken("tok-ann"))).status).toBe(404);
  });

  it("refuse no token, a token GitHub rejects, and a login that is not a member of the hive", async () => {
    const { app } = make();
    expect((await app.request(`/hives/${HIVE}/board`)).status).toBe(401);
    expect((await app.request(`/hives/${HIVE}/board`, withToken("bad"))).status).toBe(401);
    const no = await app.request(`/hives/${HIVE}/available`, withToken("tok-mallory"));
    expect(no.status).toBe(403);
    expect(await no.json()).toEqual({ error: "mallory is not a member of the hive" });
  });

  it("answer 503, never a yes, when GitHub cannot say whether the caller is a member", async () => {
    expect((await make({ githubDown: true }).app.request(`/hives/${HIVE}/board`, withToken("tok-ann"))).status).toBe(503);
  });

  it("are not served for a hive the site does not show, or without a site hive or caller check", async () => {
    expect((await make().app.request(`/hives/other/hive/board`, withToken("tok-ann"))).status).toBe(404);
    expect((await make({ siteHive: null }).app.request(`/hives/${HIVE}/board`, withToken("tok-ann"))).status).toBe(404);
    expect((await make({ hiveCaller: false }).app.request(`/hives/${HIVE}/board`, withToken("tok-ann"))).status).toBe(404);
  });

  it("are not reachable with the site's session cookie alone", async () => {
    const { app } = make();
    expect((await app.request(`/hives/${HIVE}/board`, { headers: { Cookie: "hub_session=whatever" } })).status).toBe(401);
  });
});

describe("recentFires (#599)", () => {
  const store = () => new LiveStore(new HubDb(":memory:").raw);

  it("gives the open FIREs oldest first, then the ones cleared since the cut, newest first", () => {
    const s = store();
    const add = (key: string, raised: number, cleared: number | null) => {
      s.raiseFire("h", key, key === "a" ? "machine:tk" : "hub", key, raised);
      if (cleared !== null) s.clearFire("h", key, cleared);
    };
    add("b", 30, null);
    add("a", 10, null);
    add("c", 5, 100);
    add("d", 5, 200);
    add("old", 5, 99);
    const got = s.recentFires("h", 100);
    expect(got.map((f) => f.key)).toEqual(["a", "b", "d", "c"]);
    expect(fireEntry(got[0]!)).toEqual({ id: 2, from: "tk", text: "a", raisedAt: 10, clearedAt: null });
  });

  it("keeps a long-running FIRE cleared just now when more than 50 newer ones exist", () => {
    const s = store();
    s.raiseFire("h", "long", "hub", "long", 1);
    for (let i = 0; i < 60; i++) {
      s.raiseFire("h", `k${i}`, "hub", "x", 10 + i);
      s.clearFire("h", `k${i}`, 100 + i);
    }
    s.clearFire("h", "long", 500);
    const got = s.recentFires("h", 100);
    expect(got).toHaveLength(61);
    expect(got[0]!.key).toBe("long");
  });

  it("does not call a FIRE cleared while the same problem is burning under new words", () => {
    const s = store();
    s.raiseFire("h", "release", "hub", "first words", 1);
    s.clearFire("h", "release", 100);
    s.raiseFire("h", "release", "hub", "new words", 100);
    s.raiseFire("other", "k", "hub", "another hive", 100);
    expect(s.recentFires("h", 50).map((f) => f.text)).toEqual(["new words"]);
  });
});
