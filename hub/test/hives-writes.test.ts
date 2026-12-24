// Writes to a hive's config repo (issue #327; the site's writes since #379), through ConfigWriter against a fake GitHub:
// projects (add, remove, order, pause, ticket-maker), account settings, the release pin, auto-upgrade and the ntfy topic.
// Each lands as one commit authored by the signed-in member; a bad request commits nothing; a write GitHub refuses is a
// FIRE, and it clears on the next good write.
import { beforeEach, describe, expect, it } from "vitest";
import { HubDb } from "../src/server/db.js";
import { Decisions, readDecisions } from "../src/server/hives/decisions.js";
import { HiveGitHub, Membership } from "../src/server/hives/github.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { HiveProtocol } from "../src/server/hives/protocol.js";
import { ConfigWriter, addProject, orderProjects, updateAccount, updateProject, updateSettings } from "../src/server/hives/writes.js";

const HIVE = "acme/acme-hive";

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
let store: LiveStore;
let decisions: Decisions;
let writer: ConfigWriter;

beforeEach(() => {
  gh = new FakeGitHub();
  gh.set("hive.json", { name: "Acme", hubUrl: "https://hub.example", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null, extra: "kept" });
  gh.set("projects.json", [{ repo: "acme/game", paused: false, ticketMaker: "suggestions", rules: { style: "terse" } }, { repo: "acme/web", paused: false }]);
  gh.set("accounts/TK.json", { succession: 1, paused: false, limits: { weekly: 80 } });
  const github = new HiveGitHub("t", gh.fetch);
  const membership = new Membership(github);
  decisions = new Decisions((h) => readDecisions(github, h));
  store = new LiveStore(new HubDb(":memory:").raw);
  const protocol = new HiveProtocol({ hives: [HIVE], store, membership, decisions });
  writer = new ConfigWriter({
    gh: github,
    membership,
    failed: (h, path, login, error) => protocol.writeFailed(h, path, login, error),
    succeeded: (h, path) => protocol.writeSucceeded(h, path),
    written: (h) => decisions.invalidate(h),
  });
});

const repos = () => (gh.json("projects.json") as { repo: string }[]).map((p) => p.repo);

describe("config-repo writes", () => {
  it("adds a project as one commit authored by the signed-in member, and the next read has it", async () => {
    expect(await writer.addProject(HIVE, "ann", "acme/new-game")).toEqual({ ok: true, value: undefined });
    expect(repos()).toEqual(["acme/game", "acme/web", "acme/new-game"]);
    expect((gh.json("projects.json") as unknown[])[2]).toEqual({ repo: "acme/new-game", paused: false, ticketMaker: "suggestions", rules: {} });
    expect(gh.commits).toEqual([{ path: "projects.json", message: "hub: ann added project acme/new-game", author: { name: "ann", email: "1003+ann@users.noreply.github.com" } }]);
    const cfg = await decisions.get(HIVE);
    expect(cfg.decisions?.projects.map((p) => p.repo)).toContain("acme/new-game");
  });

  it("refuses a project the hub cannot see, a duplicate and a malformed name, committing nothing", async () => {
    for (const [repo, want] of [["acme/ghost", /cannot see acme\/ghost/], ["ACME/Game", /already a project/], ["nope", /owner\/name/]] as const) {
      const r = await writer.addProject(HIVE, "ann", repo);
      expect(r, repo).toMatchObject({ ok: false, status: 400, error: expect.stringMatching(want) });
    }
    expect(gh.commits).toEqual([]);
  });

  it("removes, reorders, pauses and sets a project's ticket-maker, keeping fields it does not own", async () => {
    expect((await writer.orderProjects(HIVE, "ann", ["acme/web", "acme/game"])).ok).toBe(true);
    expect(repos()).toEqual(["acme/web", "acme/game"]);
    expect((await writer.updateProject(HIVE, "ann", "acme/game", { paused: true, ticketMaker: "off" })).ok).toBe(true);
    expect((gh.json("projects.json") as unknown[])[1]).toEqual({ repo: "acme/game", paused: true, ticketMaker: "off", rules: { style: "terse" } });
    expect((await writer.removeProject(HIVE, "ann", "acme/web")).ok).toBe(true);
    expect(repos()).toEqual(["acme/game"]);
    expect(gh.commits.map((c) => c.message)).toEqual([
      "hub: ann reordered projects",
      'hub: ann set acme/game paused=true ticketMaker="off"',
      "hub: ann removed project acme/web",
    ]);
  });

  it("refuses an order that is not exactly the current list (409: reload)", async () => {
    expect(await writer.orderProjects(HIVE, "ann", ["acme/web"])).toMatchObject({ ok: false, status: 409 });
    expect(await writer.orderProjects(HIVE, "ann", ["acme/web", "acme/web"])).toMatchObject({ ok: false, status: 409 });
    expect(await writer.orderProjects(HIVE, "ann", ["acme/web", "acme/other"])).toMatchObject({ ok: false, status: 409 });
    expect(gh.commits).toEqual([]);
  });

  it("sets an account's settings in its existing file, whatever its case, and creates one for a member without", async () => {
    expect((await writer.updateAccount(HIVE, "ann", "tk", { succession: 3, paused: true })).ok).toBe(true);
    expect(gh.json("accounts/TK.json")).toEqual({ succession: 3, paused: true, limits: { weekly: 80 } });
    expect(gh.files.has("accounts/tk.json")).toBe(false);
    expect((await writer.updateAccount(HIVE, "ann", "bo", { maxWorkers: 2 })).ok).toBe(true);
    expect(gh.json("accounts/bo.json")).toEqual({ succession: null, paused: false, maxWorkers: 2, limits: {} });
    const refused = await writer.updateAccount(HIVE, "ann", "mallory", { succession: 1 });
    expect(refused).toMatchObject({ ok: false, status: 400, error: expect.stringMatching(/not a member/) });
    expect(await writer.updateAccount(HIVE, "ann", "bo", { succession: -1 })).toMatchObject({ ok: false, status: 400 });
    expect(await writer.updateAccount(HIVE, "ann", "bo", { owner: true })).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses reserve, which is no account setting any more, committing nothing", async () => {
    expect(await writer.updateAccount(HIVE, "ann", "tk", { reserve: true })).toMatchObject({ ok: false, status: 400, error: "unknown account setting reserve" });
    expect(gh.commits).toEqual([]);
  });

  it("sets the release pin, auto-upgrade and the ntfy topic, keeping every other hive.json field", async () => {
    expect((await writer.updateSettings(HIVE, "ann", { release: "v2.1.0", autoUpgrade: true, ntfyTopic: "acme-fires" })).ok).toBe(true);
    expect(gh.json("hive.json")).toEqual({ name: "Acme", hubUrl: "https://hub.example", release: "v2.1.0", autoUpgrade: true, ntfyTopic: "acme-fires", extra: "kept" });
    expect((await writer.updateSettings(HIVE, "ann", { ntfyTopic: null })).ok).toBe(true);
    expect((gh.json("hive.json") as { ntfyTopic: unknown }).ntfyTopic).toBeNull();
    // a trial (#593) ends with null; a rollout number keeps the others
    const trial = { release: "v2.2.0", machineId: "m", since: 1 };
    expect((await writer.updateSettings(HIVE, "ann", { trial, rollout: { everyHours: 6 } })).ok).toBe(true);
    expect((await writer.updateSettings(HIVE, "ann", { trial: null, rollout: { healthyMinutes: 45 } })).ok).toBe(true);
    expect(gh.json("hive.json")).not.toHaveProperty("trial");
    expect(gh.json("hive.json")).toMatchObject({ rollout: { everyHours: 6, healthyMinutes: 45 } });
    // a run that decided from an older pin writes nothing
    expect(await writer.updateSettings(HIVE, "ann", { release: "v2.3.0" }, { release: "v2.0.0", autoUpgrade: true })).toMatchObject({ ok: false, status: 409 });
    expect((await writer.updateSettings(HIVE, "ann", { release: "v2.1.0" }, { release: "v2.1.0", autoUpgrade: true })).ok).toBe(true);
    for (const bad of [{ rollout: {} }, { rollout: { everyHours: 0 } }, { rollout: { limitHours: 2 } }, { rollout: { nope: 1 } }, { release: "latest" }, { autoUpgrade: "yes" }, { ntfyTopic: "has spaces" }, { name: "Renamed" }, {}]) {
      expect(await writer.updateSettings(HIVE, "ann", bad), JSON.stringify(bad)).toMatchObject({ ok: false, status: 400 });
    }
  });

  it("#550: turns Atlas on and off, keeping every other hive.json field, and refuses anything but true or false", async () => {
    expect((await writer.updateSettings(HIVE, "ann", { atlas: true })).ok).toBe(true);
    expect(gh.json("hive.json")).toMatchObject({ atlas: true, release: "v2.0.0", extra: "kept" });
    expect((await writer.updateSettings(HIVE, "ann", { atlas: false })).ok).toBe(true);
    expect(gh.json("hive.json")).toMatchObject({ atlas: false, extra: "kept" });
    const before = gh.commits.length;
    for (const bad of ["on", 1, null]) expect(await writer.updateSettings(HIVE, "ann", { atlas: bad }), JSON.stringify(bad)).toMatchObject({ ok: false, status: 400 });
    expect(gh.commits).toHaveLength(before);
  });

  it("#458: sets the absence hours, keeping every other hive.json field, and refuses anything but a whole 1 to 168", async () => {
    expect((await writer.updateSettings(HIVE, "ann", { absentHours: 8 })).ok).toBe(true);
    expect(gh.json("hive.json")).toMatchObject({ absentHours: 8, release: "v2.0.0", extra: "kept" });
    const before = gh.commits.length;
    for (const bad of [0, 169, 1.5, "16", null, -4]) expect(await writer.updateSettings(HIVE, "ann", { absentHours: bad }), JSON.stringify(bad)).toMatchObject({ ok: false, status: 400 });
    expect(gh.commits).toHaveLength(before);
  });

  it("#428: sets one job's model or effort and keeps the other jobs the file already names", async () => {
    expect((await writer.updateSettings(HIVE, "ann", { models: { devPass: { model: "opus" } } })).ok).toBe(true);
    expect(gh.json("hive.json")).toMatchObject({ models: { devPass: { model: "opus", effort: "high" } }, extra: "kept" });
    expect((await writer.updateSettings(HIVE, "ann", { models: { wake: { model: "claude-haiku-5-5", effort: "max" } } })).ok).toBe(true);
    expect((await writer.updateSettings(HIVE, "ann", { models: { devPass: { effort: "low" } } })).ok).toBe(true);
    expect((gh.json("hive.json") as { models: unknown }).models).toEqual({
      devPass: { model: "opus", effort: "low" },
      wake: { model: "claude-haiku-5-5", effort: "max" },
    });
    for (const bad of [{ devPass: { model: "gpt-5" } }, { devPass: { effort: "extreme" } }, { devPass: {} }, { devPass: { budget: 1 } }, { rewrite: { model: "opus" } }]) {
      expect(await writer.updateSettings(HIVE, "ann", { models: bad }), JSON.stringify(bad)).toMatchObject({ ok: false, status: 400 });
    }
    expect(gh.json("hive.json")).toMatchObject({ models: { devPass: { model: "opus", effort: "low" } } });
  });

  it("retries once from a fresh read when someone commits in between", async () => {
    gh.raceOn = "projects.json";
    expect((await writer.addProject(HIVE, "ann", "acme/new-game")).ok).toBe(true);
    expect(repos()).toContain("acme/new-game");
  });

  it("makes a write GitHub refuses a FIRE, and clears it on the next good write", async () => {
    gh.failPuts = [500];
    expect(await writer.updateProject(HIVE, "ann", "acme/game", { paused: true })).toEqual({
      ok: false,
      status: 502,
      error: "GitHub answered 500 writing acme/acme-hive/projects.json: nope",
    });
    expect(store.openFires(HIVE)).toEqual([expect.objectContaining({ key: "config-write:projects.json", text: expect.stringMatching(/ann's change to projects.json in acme\/acme-hive was not saved/) })]);
    expect((await writer.updateProject(HIVE, "ann", "acme/game", { paused: true })).ok).toBe(true);
    expect(store.openFires(HIVE)).toEqual([]);
  });

  it("makes a file that keeps changing under the write a 409 FIRE", async () => {
    gh.failPuts = [409, 409];
    expect(await writer.addProject(HIVE, "ann", "acme/new-game")).toMatchObject({ ok: false, status: 409 });
    expect(store.openFires(HIVE).map((f) => f.key)).toEqual(["config-write:projects.json"]);
  });

  it("will not edit a file that is broken in git, and says so", async () => {
    gh.set("projects.json", "{oops");
    const r = await writer.addProject(HIVE, "ann", "acme/new-game");
    expect(r).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/not valid JSON.*fix it in git first/) });
    expect(gh.commits).toEqual([]);
  });

  it("commits nothing when a change leaves the file as it was", async () => {
    expect((await writer.updateProject(HIVE, "ann", "acme/web", { paused: false })).ok).toBe(true);
    expect(gh.commits).toEqual([]);
  });

  it("#677: a save the file already holds still drops the cached read (a commit whose answer was lost)", async () => {
    const web = async () => (await decisions.get(HIVE)).decisions?.projects.find((p) => p.repo === "acme/web");
    expect((await web())?.paused).toBe(false);
    gh.set("projects.json", [{ repo: "acme/game", paused: false, ticketMaker: "suggestions", rules: { style: "terse" } }, { repo: "acme/web", paused: true }]);
    expect((await writer.updateProject(HIVE, "ann", "acme/web", { paused: true })).ok).toBe(true);
    expect(gh.commits).toEqual([]);
    expect((await web())?.paused).toBe(true);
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

  it("keeps a limits key the hub no longer writes as it is when other changes land; reserve is no account setting", () => {
    expect(updateAccount({ limits: { reserve: 1, fiveHourStop: 80 }, paused: false }, { paused: true })).toEqual({ ok: true, value: { limits: { reserve: 1, fiveHourStop: 80 }, paused: true } });
    expect(updateAccount(undefined, { reserve: true })).toMatchObject({ ok: false, status: 400 });
  });

  it("#428: a models change is per job: a model, an effort or both, merged onto that job only; the rest of the file's models stay", () => {
    // no models yet: the named job gets its change on the job's default
    expect(updateSettings({ name: "A" }, { models: { devPass: { model: "opus" } } })).toEqual({ ok: true, value: { name: "A", models: { devPass: { model: "opus", effort: "high" } } } });
    // a model string the file holds becomes {model, effort} on the job it changes; the other job is left as the file has it
    expect(updateSettings({ name: "A", models: { wake: "haiku", devPass: "sonnet" } }, { models: { devPass: { model: "claude-opus-4-1" } } })).toEqual({
      ok: true,
      value: { name: "A", models: { wake: "haiku", devPass: { model: "claude-opus-4-1", effort: "high" } } },
    });
    // an effort-only change keeps the model
    expect(updateSettings({ name: "A", models: { tmPass: { model: "opus", effort: "low" } } }, { models: { tmPass: { effort: "max" } } })).toEqual({
      ok: true,
      value: { name: "A", models: { tmPass: { model: "opus", effort: "max" } } },
    });
    for (const bad of [
      { models: { devPass: "gpt-5" } },
      { models: { devPass: { model: "gpt-5" } } },
      { models: { devPass: { effort: "extreme" } } },
      { models: { devPass: {} } },
      { models: { devPass: { budget: 1 } } },
      { models: { rewrite: { model: "opus" } } },
      { models: "opus" },
      { models: { devPass: 3 } },
    ]) {
      expect(updateSettings({ name: "A" }, bad), JSON.stringify(bad)).toMatchObject({ ok: false, status: 400 });
    }
  });

  it("turns the weekly recovery drill off and on, and accepts nothing else for it", () => {
    expect(updateSettings({ name: "A" }, { drill: false })).toEqual({ ok: true, value: { name: "A", drill: false } });
    expect(updateSettings({ name: "A", drill: false }, { drill: true })).toEqual({ ok: true, value: { name: "A", drill: true } });
    expect(updateSettings({ name: "A" }, { drill: "no" })).toMatchObject({ ok: false, status: 400 });
  });
});

describe("editText: a file that is not JSON (team memory, #596)", () => {
  const append = (line: string) => (cur: string | undefined) => ({ ok: true as const, value: `${cur ?? "# New\n"}${line}\n` });

  it("commits the changed text over the file's sha as the member, with the message asked for, and calls written", async () => {
    gh.set("memory.md", "# Team memory\r\n- a\r\n");
    expect(await writer.editText(HIVE, "ann", "memory.md", append("- b\r"), "added a line")).toEqual({ ok: true, value: undefined });
    expect(gh.files.get("memory.md")).toBe("# Team memory\r\n- a\r\n- b\r\n");
    expect(gh.commits).toEqual([{ path: "memory.md", message: "hub: ann added a line", author: { name: "ann", email: "1003+ann@users.noreply.github.com" } }]);
  });

  it("creates a missing file from what the change makes of nothing", async () => {
    expect((await writer.editText(HIVE, "ann", "memory.md", append("- b"), "added a line")).ok).toBe(true);
    expect(gh.files.get("memory.md")).toBe("# New\n- b\n");
  });

  it("retries once from a fresh read when someone committed in between, and reads the message after the change", async () => {
    gh.set("memory.md", "- a\n");
    gh.raceOn = "memory.md";
    let seen = 0;
    const r = await writer.editText(HIVE, "ann", "memory.md", (cur) => {
      seen++;
      return { ok: true, value: `${cur}- read ${seen}\n` };
    }, () => `added after read ${seen}`);
    expect(r.ok).toBe(true);
    expect(gh.files.get("memory.md")).toBe("- a\n- read 2\n");
    expect(gh.commits.map((c) => c.message)).toEqual(["hub: ann added after read 2"]);
  });

  it("commits nothing for a refused change or an unchanged text", async () => {
    gh.set("memory.md", "- a\n");
    expect(await writer.editText(HIVE, "ann", "memory.md", () => ({ ok: false, status: 400, error: "no" }), "x")).toEqual({ ok: false, status: 400, error: "no" });
    expect((await writer.editText(HIVE, "ann", "memory.md", (cur) => ({ ok: true, value: cur! }), "x")).ok).toBe(true);
    expect(gh.commits).toEqual([]);
  });

  it("a refused write is a 502 and a FIRE; a file that keeps changing is a 409", async () => {
    gh.set("memory.md", "- a\n");
    gh.failPuts = [500];
    expect(await writer.editText(HIVE, "ann", "memory.md", append("- b"), "added a line")).toMatchObject({ ok: false, status: 502 });
    expect(store.openFires(HIVE).map((f) => f.key)).toEqual(["config-write:memory.md"]);
    gh.failPuts = [409, 409];
    expect(await writer.editText(HIVE, "ann", "memory.md", append("- b"), "added a line")).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/kept changing/) });
  });
});
