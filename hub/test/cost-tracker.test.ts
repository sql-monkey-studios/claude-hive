// The cost tracker address (#607): a studio member sets it on the site, it is a commit to hive.json, and it survives a
// hub restart. It is private: only a signed-in member's studio state carries it; no commit message, announcement, chat
// context or unauthenticated response does.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type VoiceView } from "../src/server/app.js";
import { signSession } from "../src/server/auth.js";
import { askContext } from "../src/server/chat.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import type { GitHub } from "../src/server/github.js";
import { Decisions, readDecisions } from "../src/server/hives/decisions.js";
import { HiveGitHub, Membership } from "../src/server/hives/github.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { HiveProtocol } from "../src/server/hives/protocol.js";
import { ConfigWriter } from "../src/server/hives/writes.js";
import { SiteHive, siteProjects } from "../src/server/sitehive.js";
import { HubStore } from "../src/server/store.js";

const HIVE = "acme/acme-hive";
const URL_ = "https://example.com/cost-tracker?key=s3cret";
const config: HubConfig = { hiveName: "the hive", studioName: "Acme", projects: [{ id: "game", name: "Game", repo: "acme/game", topicEnv: "T1" }], hives: [HIVE] };
const env: HubEnv = { githubClientId: "cid", githubClientSecret: "s", sessionSecret: "k".repeat(32), baseUrl: "https://hub.example", githubToken: "t" } as HubEnv;

/** the config repo as GitHub serves it: files with blob shas, `ann` its one collaborator */
class ConfigRepo {
  files = new Map<string, string>();
  shas = new Map<string, number>();
  messages: string[] = [];
  private n = 1;

  set(path: string, value: unknown) {
    this.files.set(path, `${JSON.stringify(value, null, 2)}\n`);
    this.shas.set(path, this.n++);
  }
  hive(): Record<string, unknown> {
    return JSON.parse(this.files.get("hive.json")!) as Record<string, unknown>;
  }

  fetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = decodeURIComponent(new URL(String(input)).pathname);
    const m = /^\/repos\/acme\/acme-hive\/contents\/(.+)$/.exec(path);
    if (m) {
      const p = m[1]!;
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { message: string; content: string };
        this.files.set(p, Buffer.from(body.content, "base64").toString("utf8"));
        this.shas.set(p, this.n++);
        this.messages.push(body.message);
        return new Response("{}", { status: 201 });
      }
      const text = this.files.get(p);
      if (text === undefined) return new Response("", { status: 404 });
      if (new Headers(init?.headers).get("Accept")?.includes("raw")) return new Response(text);
      return Response.json({ content: Buffer.from(text, "utf8").toString("base64"), sha: String(this.shas.get(p)), encoding: "base64" });
    }
    const c = /^\/repos\/acme\/acme-hive\/collaborators\/(.+)$/.exec(path);
    if (c) return new Response(null, { status: c[1]!.toLowerCase() === "ann" ? 204 : 404 });
    if (path.startsWith("/users/")) return Response.json({ id: 7 });
    return new Response("", { status: 404 });
  }) as typeof fetch;
}

let repo: ConfigRepo;
const running: HubStore[] = [];

/** a hub started on the config repo, as after a restart: nothing kept from any earlier one */
async function hub(db = new HubDb(":memory:")) {
  const gh = new HiveGitHub("t", repo.fetch);
  const membership = new Membership(gh);
  const decisions = new Decisions((h) => readDecisions(gh, h));
  const protocol = new HiveProtocol({ hives: [HIVE], store: new LiveStore(db.raw), membership, decisions });
  const writer = new ConfigWriter({
    gh,
    membership,
    failed: (h, p, login, error) => protocol.writeFailed(h, p, login, error),
    succeeded: (h, p) => protocol.writeSucceeded(h, p),
    written: (h) => decisions.invalidate(h),
  });
  const site = new SiteHive({ hive: HIVE, view: (h) => protocol.view(h), recentFires: () => [], decisions, db: db.raw });
  const github = { roster: async () => [], openIssues: async () => [], epics: async () => [], recentMerges: async () => [], file: async () => null, issue: async () => null } as unknown as GitHub;
  let store: HubStore;
  const read = async () => {
    const s = await site.refresh();
    store.syncProjects(siteProjects(config, s.decisions));
    store.siteChanged();
  };
  store = new HubStore({ config, db, github, topics: {}, site, siteWriter: () => writer, siteRefresh: read });
  running.push(store);
  await read();
  await store.start();
  const app = createApp({ config, env, store, voice: {} as VoiceView, hives: { membership }, siteHive: HIVE });
  const as = (login: string) => ({ Cookie: `hub_session=${signSession(login, env.sessionSecret)}` });
  const save = (costTrackerUrl: unknown, login: string | null = "ann") =>
    app.request("/api/studio/hive", { method: "PUT", headers: { "Content-Type": "application/json", ...(login ? as(login) : {}) }, body: JSON.stringify({ costTrackerUrl }) });
  const shown = async () => ((await (await app.request("/api/studio", { headers: as("ann") })).json()) as { hive: { costTrackerUrl?: string } }).hive.costTrackerUrl;
  return { app, store, db, writer, as, save, shown };
}

beforeEach(() => {
  repo = new ConfigRepo();
  repo.set("hive.json", { name: "Acme", hubUrl: "https://hub.example", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null, extra: "kept" });
  repo.set("projects.json", [{ repo: "acme/game" }]);
});
afterEach(() => {
  for (const s of running.splice(0)) s.stop();
});

describe("the cost tracker address: the config-repo write (#607)", () => {
  it("keeps it in hive.json, trimmed, removes it when empty, and never names it in the commit message", async () => {
    const { writer } = await hub();
    expect((await writer.updateSettings(HIVE, "ann", { costTrackerUrl: `  ${URL_}\n` })).ok).toBe(true);
    expect(repo.hive()).toMatchObject({ costTrackerUrl: URL_, release: "v2.0.0", extra: "kept" });
    expect((await writer.updateSettings(HIVE, "ann", { costTrackerUrl: "   ", autoUpgrade: true })).ok).toBe(true);
    expect(repo.hive()).not.toHaveProperty("costTrackerUrl");
    expect(repo.hive()).toMatchObject({ autoUpgrade: true });
    expect(repo.messages).toEqual(["hub: ann set the cost tracker address", "hub: ann removed the cost tracker address, set autoUpgrade=true"]);
  });

  it("refuses anything but a plain https address, committing nothing and not echoing it", async () => {
    const { writer } = await hub();
    for (const bad of ["http://example.com/s3cret", "https://u:s3cret@example.com", "s3cret", "https://example.com/a s3cret", `https://example.com/${"a".repeat(500)}`, null, 7]) {
      const r = await writer.updateSettings(HIVE, "ann", { costTrackerUrl: bad });
      expect(r, JSON.stringify(bad)).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("https://") });
      expect((r as { error: string }).error).not.toContain("s3cret");
    }
    expect(repo.messages).toEqual([]);
  });
});

describe("the cost tracker address on the site (#607)", () => {
  it("a member saves it; a hub started afresh reads it from the config repo; emptying it removes it", async () => {
    const first = await hub();
    expect(await first.shown()).toBeUndefined();
    const r = await first.save(URL_);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ hive: { costTrackerUrl: URL_ } });
    const restarted = await hub();
    expect(await restarted.shown()).toBe(URL_);
    expect((await restarted.save("")).status).toBe(200);
    expect(await restarted.shown()).toBeUndefined();
    expect(repo.hive()).not.toHaveProperty("costTrackerUrl");
  });

  it("a refused address answers 400 with a message and keeps the one already saved", async () => {
    const { save, shown } = await hub();
    await save(URL_);
    const r = await save("http://example.com/cost-tracker");
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "the cost tracker address must be an https:// address" });
    expect(await shown()).toBe(URL_);
    expect(repo.messages).toHaveLength(1);
  });

  it("announces that it was set or removed, never the address", async () => {
    const { save, store } = await hub();
    await save(URL_);
    await save(" ");
    expect(store.studioState().activity.map((m) => `${m.from} ${m.text}`)).toEqual(["ann set the cost tracker address", "ann removed the cost tracker address"]);
    expect(repo.messages.join("\n")).not.toContain("example.com");
  });

  it("gives someone who is not signed in as a member nothing, and takes nothing from them", async () => {
    const { app, save, as } = await hub();
    await save(URL_);
    for (const path of ["/api/studio", "/api/studio/events"])
      for (const headers of [{}, as("mallory"), { Cookie: "hub_session=ann.forged" }] as Record<string, string>[]) {
        const r = await app.request(path, { headers });
        expect(r.status, path).toBe(401);
        expect(await r.text()).not.toContain("example.com");
      }
    expect((await save("https://evil.example.org", null)).status).toBe(401);
    expect((await save("https://evil.example.org", "mallory")).status).toBe(401);
    expect(repo.hive().costTrackerUrl).toBe(URL_);
  });

  // the chat is answered by a model on the triagemaster's machine, whose words can end up outside the site
  it("is left out of what a chat ask carries", async () => {
    const { save, store, db } = await hub();
    await save(URL_);
    for (const tab of ["studio", "game"]) {
      const ctx = askContext({ hiveName: "h", studioName: "s" }, store, db.chat, tab, "r");
      expect(ctx.studio.hive).toMatchObject({ release: "v2.0.0" });
      expect(JSON.stringify(ctx)).not.toContain("example.com");
    }
    expect(store.studioState().hive!.costTrackerUrl).toBe(URL_);
  });
});
