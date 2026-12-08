// Writes to a hive's config repo (issue #327), end to end through the /h/ routes against a fake GitHub: projects (add,
// remove, order, pause, ticket-maker), account settings, the release pin, auto-upgrade and the ntfy topic. Each lands
// as one commit authored by the signed-in member; a bad request commits nothing; a write GitHub refuses is a FIRE the
// page can show, and it clears on the next good write.
import { beforeEach, describe, expect, it } from "vitest";
import { createApp, type StoreView, type VoiceView } from "../src/server/app.js";
import { signSession } from "../src/server/auth.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { Decisions, readDecisions } from "../src/server/hives/decisions.js";
import { HiveGitHub, Membership } from "../src/server/hives/github.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { HiveProtocol } from "../src/server/hives/protocol.js";
import { ConfigWriter, addProject, orderProjects, updateAccount, updateProject, updateSettings } from "../src/server/hives/writes.js";
import { hiveFromPath, hiveWrite, moveProject, openFires, reserveBody, WriteFailed } from "../src/web/hive-logic.js";

const HIVE = "acme/acme-hive";
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true, voiceToken: null,
};
const config: HubConfig = { hiveName: "h", studioName: "s", projects: [{ id: "pf", name: "P", repo: "o/pf", topicEnv: "T" }], hives: [HIVE] };

/** an in-memory GitHub: one config repo's files with blob shas, collaborators, user ids and visible repos */
class FakeGitHub {
  files = new Map<string, string>();
  shas = new Map<string, number>();
  commits: { path: string; message: string; author: { name: string; email: string } }[] = [];
  collaborators = new Set(["ann", "tk", "bo"]);
  visible = new Set(["acme/game", "acme/web", "acme/new-game"]);
  /** the next PUTs answer this status instead of committing */
  failPuts: number[] = [];
  /** someone else commits to this path just before the next PUT lands */
  raceOn: string | null = null;
  private n = 1;

  set(path: string, value: unknown) {
    this.files.set(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
    this.shas.set(path, this.n++);
  }
  json(path: string): unknown {
    return JSON.parse(this.files.get(path)!);
  }

  fetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname);
    const method = init?.method ?? "GET";
    const accept = new Headers(init?.headers).get("Accept") ?? "";
    let m = /^\/repos\/acme\/acme-hive\/contents\/(.+)$/.exec(path);
    if (m) {
      const p = m[1]!;
      if (method === "PUT") {
        const fail = this.failPuts.shift();
        if (fail) return new Response(JSON.stringify({ message: "nope" }), { status: fail });
        if (this.raceOn === p) {
          this.raceOn = null;
          this.set(p, this.files.get(p) ?? "{}");
        }
        const body = JSON.parse(String(init!.body)) as { message: string; content: string; sha?: string; author: { name: string; email: string } };
        const cur = this.shas.get(p);
        if (cur !== undefined && body.sha !== String(cur)) return new Response("{}", { status: 409 });
        if (cur === undefined && body.sha) return new Response("{}", { status: 409 });
        this.set(p, Buffer.from(body.content, "base64").toString("utf8"));
        this.commits.push({ path: p, message: body.message, author: body.author });
        return new Response(JSON.stringify({ content: { sha: String(this.shas.get(p)) } }), { status: 201 });
      }
      if (p === "accounts") {
        const names = [...this.files.keys()].filter((k) => k.startsWith("accounts/")).map((k) => k.slice(9));
        return names.length ? Response.json(names.map((name) => ({ type: "file", name }))) : new Response("", { status: 404 });
      }
      const text = this.files.get(p);
      if (text === undefined) return new Response("", { status: 404 });
      if (accept.includes("raw")) return new Response(text, { status: 200 });
      return Response.json({ content: Buffer.from(text, "utf8").toString("base64"), sha: String(this.shas.get(p)), encoding: "base64" });
    }
    m = /^\/repos\/acme\/acme-hive\/collaborators\/(.+)$/.exec(path);
    if (m) return new Response(null, { status: this.collaborators.has(m[1]!.toLowerCase()) ? 204 : 404 });
    m = /^\/users\/(.+)$/.exec(path);
    if (m) return Response.json({ login: m[1], id: 1000 + m[1]!.length });
    m = /^\/repos\/([^/]+\/[^/]+)$/.exec(path);
    if (m) return new Response("{}", { status: this.visible.has(m[1]!.toLowerCase()) ? 200 : 404 });
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
}

let gh: FakeGitHub;
let app: ReturnType<typeof createApp>;
let store: LiveStore;

beforeEach(() => {
  gh = new FakeGitHub();
  gh.set("hive.json", { name: "Acme", hubUrl: "https://hub.example", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null, extra: "kept" });
  gh.set("projects.json", [{ repo: "acme/game", paused: false, ticketMaker: "suggestions", rules: { style: "terse" } }, { repo: "acme/web", paused: false }]);
  gh.set("accounts/TK.json", { succession: 1, paused: false, limits: { weekly: 80 } });
  const github = new HiveGitHub("t", gh.fetch);
  const membership = new Membership(github);
  const decisions = new Decisions((h) => readDecisions(github, h));
  store = new LiveStore(new HubDb(":memory:").raw);
  const protocol = new HiveProtocol({ hives: [HIVE], store, membership, decisions });
  const writer = new ConfigWriter({
    gh: github,
    membership,
    failed: (h, path, login, error) => protocol.writeFailed(h, path, login, error),
    succeeded: (h, path) => protocol.writeSucceeded(h, path),
    written: (h) => decisions.invalidate(h),
  });
  app = createApp({ config, env, store: { allowedHandles: () => new Set<string>(), projects: () => [] } as unknown as StoreView, voice: {} as VoiceView, hives: { protocol, membership, decisions, writer } });
});

const send = (method: string, path: string, body: unknown, login = "ann") =>
  app.request(`/h/${HIVE}/api/${path}`, { method, headers: { Cookie: `hub_session=${signSession(login, env.sessionSecret)}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
const get = async (path: string, login = "ann") => (await app.request(`/h/${HIVE}/api/${path}`, { headers: { Cookie: `hub_session=${signSession(login, env.sessionSecret)}` } })).json() as Promise<Record<string, unknown>>;
const repos = () => (gh.json("projects.json") as { repo: string }[]).map((p) => p.repo);

describe("config-repo writes through the hub", () => {
  it("adds a project as one commit authored by the signed-in member, and the next read has it", async () => {
    const res = await send("POST", "projects", { repo: "acme/new-game" });
    expect(res.status).toBe(200);
    expect(repos()).toEqual(["acme/game", "acme/web", "acme/new-game"]);
    expect((gh.json("projects.json") as unknown[])[2]).toEqual({ repo: "acme/new-game", paused: false, ticketMaker: "suggestions", rules: {} });
    expect(gh.commits).toEqual([{ path: "projects.json", message: "hub: ann added project acme/new-game", author: { name: "ann", email: "1003+ann@users.noreply.github.com" } }]);
    const cfg = (await get("config")) as { decisions: { projects: { repo: string }[] } };
    expect(cfg.decisions.projects.map((p) => p.repo)).toContain("acme/new-game");
  });

  it("refuses a project the hub cannot see, a duplicate and a malformed name, committing nothing", async () => {
    for (const [repo, want] of [["acme/ghost", /cannot see acme\/ghost/], ["ACME/Game", /already a project/], ["nope", /owner\/name/]] as const) {
      const res = await send("POST", "projects", { repo });
      expect(res.status, repo).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(want);
    }
    expect(gh.commits).toEqual([]);
  });

  it("removes, reorders, pauses and sets a project's ticket-maker, keeping fields it does not own", async () => {
    expect((await send("PUT", "projects/order", { order: ["acme/web", "acme/game"] })).status).toBe(200);
    expect(repos()).toEqual(["acme/web", "acme/game"]);
    expect((await send("PATCH", "projects", { repo: "acme/game", paused: true, ticketMaker: "off" })).status).toBe(200);
    expect((gh.json("projects.json") as unknown[])[1]).toEqual({ repo: "acme/game", paused: true, ticketMaker: "off", rules: { style: "terse" } });
    expect((await send("DELETE", "projects", { repo: "acme/web" })).status).toBe(200);
    expect(repos()).toEqual(["acme/game"]);
    expect(gh.commits.map((c) => c.message)).toEqual([
      "hub: ann reordered projects",
      'hub: ann set acme/game paused=true ticketMaker="off"',
      "hub: ann removed project acme/web",
    ]);
  });

  it("refuses an order that is not exactly the current list (409: reload)", async () => {
    expect((await send("PUT", "projects/order", { order: ["acme/web"] })).status).toBe(409);
    expect((await send("PUT", "projects/order", { order: ["acme/web", "acme/web"] })).status).toBe(409);
    expect((await send("PUT", "projects/order", { order: ["acme/web", "acme/other"] })).status).toBe(409);
    expect(gh.commits).toEqual([]);
  });

  it("sets an account's settings in its existing file, whatever its case, and creates one for a member without", async () => {
    expect((await send("PUT", "accounts/tk", { succession: 3, paused: true })).status).toBe(200);
    expect(gh.json("accounts/TK.json")).toEqual({ succession: 3, paused: true, limits: { weekly: 80 } });
    expect(gh.files.has("accounts/tk.json")).toBe(false);
    expect((await send("PUT", "accounts/bo", { maxWorkers: 2 })).status).toBe(200);
    expect(gh.json("accounts/bo.json")).toEqual({ succession: null, paused: false, maxWorkers: 2, limits: {} });
    const res = await send("PUT", "accounts/mallory", { succession: 1 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/not a member/);
    expect((await send("PUT", "accounts/bo", { succession: -1 })).status).toBe(400);
    expect((await send("PUT", "accounts/bo", { owner: true })).status).toBe(400);
  });

  it("sets the release pin, auto-upgrade and the ntfy topic, keeping every other hive.json field", async () => {
    expect((await send("PUT", "settings", { release: "v2.1.0", autoUpgrade: true, ntfyTopic: "acme-fires" })).status).toBe(200);
    expect(gh.json("hive.json")).toEqual({ name: "Acme", hubUrl: "https://hub.example", release: "v2.1.0", autoUpgrade: true, ntfyTopic: "acme-fires", extra: "kept" });
    expect((await send("PUT", "settings", { ntfyTopic: null })).status).toBe(200);
    expect((gh.json("hive.json") as { ntfyTopic: unknown }).ntfyTopic).toBeNull();
    for (const bad of [{ release: "latest" }, { autoUpgrade: "yes" }, { ntfyTopic: "has spaces" }, { name: "Renamed" }, {}]) expect((await send("PUT", "settings", bad)).status, JSON.stringify(bad)).toBe(400);
  });

  it("retries once from a fresh read when someone commits in between", async () => {
    gh.raceOn = "projects.json";
    expect((await send("POST", "projects", { repo: "acme/new-game" })).status).toBe(200);
    expect(repos()).toContain("acme/new-game");
  });

  it("makes a write GitHub refuses a FIRE the page shows, and clears it on the next good write", async () => {
    gh.failPuts = [500];
    const res = await send("PATCH", "projects", { repo: "acme/game", paused: true });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "GitHub answered 500 writing acme/acme-hive/projects.json: nope", fire: true });
    const view = (await get("hive")) as { fires: { key: string; clearedAt: number | null; text: string }[] };
    expect(openFires(view.fires as never)).toEqual([expect.objectContaining({ key: "config-write:projects.json", text: expect.stringMatching(/ann's change to projects.json in acme\/acme-hive was not saved/) })]);
    expect((await send("PATCH", "projects", { repo: "acme/game", paused: true })).status).toBe(200);
    expect(store.openFires(HIVE)).toEqual([]);
  });

  it("makes a file that keeps changing under the write a 409 FIRE", async () => {
    gh.failPuts = [409, 409];
    const res = await send("POST", "projects", { repo: "acme/new-game" });
    expect(res.status).toBe(409);
    expect(store.openFires(HIVE).map((f) => f.key)).toEqual(["config-write:projects.json"]);
  });

  it("will not edit a file that is broken in git, and says so", async () => {
    gh.set("projects.json", "{oops");
    const res = await send("POST", "projects", { repo: "acme/new-game" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/not valid JSON.*fix it in git first/);
    expect(gh.commits).toEqual([]);
  });

  it("lets only members write: anyone else gets the hive's 404", async () => {
    const res = await send("POST", "projects", { repo: "acme/new-game" }, "mallory");
    expect(res.status).toBe(404);
    expect(gh.commits).toEqual([]);
  });

  it("commits nothing when a change leaves the file as it was", async () => {
    expect((await send("PATCH", "projects", { repo: "acme/web", paused: false })).status).toBe(200);
    expect(gh.commits).toEqual([]);
  });
});

describe("the changes, pure", () => {
  it("add, order, update and settings validate their input", () => {
    expect(addProject(undefined, "a/b")).toEqual({ ok: true, value: [{ repo: "a/b", paused: false, ticketMaker: "suggestions", rules: {} }] });
    expect(addProject({}, "a/b")).toMatchObject({ ok: false, status: 409 });
    expect(orderProjects([{ repo: "a/b" }], "a/b")).toMatchObject({ ok: false, status: 400 });
    expect(updateProject([{ repo: "a/b" }], "a/b", { ticketMaker: "sometimes" })).toMatchObject({ ok: false, status: 400 });
    // the core accepts only full, suggestions and off (core/src/shared/config.ts); the old auto/on would FAIL the hive (H03)
    for (const old of ["auto", "on"]) expect(updateProject([{ repo: "a/b" }], "a/b", { ticketMaker: old })).toMatchObject({ ok: false, status: 400 });
    for (const mode of ["full", "suggestions", "off"]) expect(updateProject([{ repo: "a/b" }], "a/b", { ticketMaker: mode }).ok).toBe(true);
    expect(updateProject([{ repo: "a/b" }], "a/b", {})).toMatchObject({ ok: false, status: 400 });
    expect(updateAccount([], { paused: true })).toMatchObject({ ok: false, status: 409 });
    expect(updateSettings(undefined, { release: "v2.0.0" })).toMatchObject({ ok: false, status: 409 });
  });

  it("turns the weekly recovery drill off and on, and accepts nothing else for it", () => {
    expect(updateSettings({ name: "A" }, { drill: false })).toEqual({ ok: true, value: { name: "A", drill: false } });
    expect(updateSettings({ name: "A", drill: false }, { drill: true })).toEqual({ ok: true, value: { name: "A", drill: true } });
    expect(updateSettings({ name: "A" }, { drill: "no" })).toMatchObject({ ok: false, status: 400 });
  });
});

describe("the hive page's logic", () => {
  it("finds the hive in the path", () => {
    expect(hiveFromPath("/h/acme/acme-hive/")).toBe("acme/acme-hive");
    expect(hiveFromPath("/h/acme/acme-hive")).toBe("acme/acme-hive");
    expect(hiveFromPath("/h")).toBeNull();
    expect(hiveFromPath("/")).toBeNull();
  });

  it("moves a project one place, never off the ends", () => {
    expect(moveProject(["a", "b", "c"], 1, -1)).toEqual(["b", "a", "c"]);
    expect(moveProject(["a", "b", "c"], 1, 1)).toEqual(["a", "c", "b"]);
    const l = ["a", "b"];
    expect(moveProject(l, 0, -1)).toBe(l);
    expect(moveProject(l, 1, 1)).toBe(l);
  });

  it("turns a refused write into an error that says whether the hub raised a FIRE", async () => {
    const answer = (status: number, body: unknown) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
    await expect(hiveWrite(HIVE, "POST", "projects", {}, answer(502, { error: "GitHub answered 500", fire: true }))).rejects.toMatchObject({ message: "GitHub answered 500", fire: true });
    const e = await hiveWrite(HIVE, "POST", "projects", {}, answer(400, { error: "repo must be owner/name", fire: false })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(WriteFailed);
    expect((e as WriteFailed).fire).toBe(false);
    await expect(hiveWrite(HIVE, "POST", "projects", {}, answer(200, { ok: true }))).resolves.toBeUndefined();
  });
});

// #390: the site's reserve switch sends the whole limits object, so the stops survive the flag
describe("the reserve switch's body (#390)", () => {
  it("makes an account a reserve, keeping its stops, and takes the flag off again", () => {
    expect(reserveBody({ fiveHourStop: 80, weeklyStop: 95 }, true)).toEqual({ limits: { fiveHourStop: 80, weeklyStop: 95, reserve: 1 } });
    expect(reserveBody({ fiveHourStop: 80, reserve: 1 }, false)).toEqual({ limits: { fiveHourStop: 80, reserve: 0 } });
    expect(reserveBody({}, true)).toEqual({ limits: { reserve: 1 } });
  });
});
