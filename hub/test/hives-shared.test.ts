// The shared protocol (core/src/shared/protocol.ts, generated into the hub by scripts/sync-core.mjs), the config repo reader and the hub config's
// `hives` list (issue #326).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/server/config.js";
import { Decisions, readDecisions } from "../src/server/hives/decisions.js";
import { HiveGitHub } from "../src/server/hives/github.js";
import { parseMachineMessage, scopeHive, type Parsed } from "../src/shared/core/protocol.js";


describe("the shared protocol", () => {
  it("validates a report and lists every problem", () => {
    const good = { type: "report", machineId: "m1", release: "v2.0.0", at: 1, accounts: [{ login: "ann", hives: ["a/b"], live: true, usage: { at: 1, fiveHour: 10, weekly: null } }], children: [{ id: "c", kind: "merger", pid: null, crashLoop: false }], checks: [{ id: "M01", scope: "machine", status: "UNKNOWN", detail: "" }] };
    expect(parseMachineMessage(good)).toEqual({ ok: true, value: good });
    const bad = parseMachineMessage({ ...good, release: "", accounts: [{ login: "-x", hives: ["nope"], live: "yes", usage: 3 }], checks: [{ id: "M01", scope: "machine", status: "MAYBE", detail: "" }] });
    expect(bad.ok).toBe(false);
    const error = (bad as { error: string }).error;
    for (const want of ["release", "accounts[0].login", "accounts[0].hives[0]", "accounts[0].live", "accounts[0].usage", "checks[0].status"]) expect(error).toContain(want);
  });

  it("reads the optional usage reset times: absent stays absent, a number or null is kept, anything else is refused", () => {
    const rep = (usage: object) => ({ type: "report", machineId: "m1", release: "v2.0.0", at: 1, accounts: [{ login: "ann", hives: ["a/b"], live: true, usage }], children: [], checks: [] });
    const u = (r: ReturnType<typeof parseMachineMessage>) => (r as { value: { accounts: { usage: object }[] } }).value.accounts[0].usage;
    expect(u(parseMachineMessage(rep({ at: 1, fiveHour: 1, weekly: 2 })))).toEqual({ at: 1, fiveHour: 1, weekly: 2 });
    expect(u(parseMachineMessage(rep({ at: 1, fiveHour: 1, weekly: 2, fiveHourResetsAt: 5, weeklyResetsAt: null })))).toEqual({ at: 1, fiveHour: 1, weekly: 2, fiveHourResetsAt: 5, weeklyResetsAt: null });
    const bad = parseMachineMessage(rep({ at: 1, fiveHour: 1, weekly: 2, weeklyResetsAt: "soon" }));
    expect(bad.ok).toBe(false);
    expect((bad as { error: string }).error).toContain("weeklyResetsAt");
  });

  it("refuses an unknown frame type and a non-object", () => {
    expect(parseMachineMessage({ type: "hello" })).toEqual({ ok: false, error: 'unknown frame type "hello"' });
    expect(parseMachineMessage([1])).toMatchObject({ ok: false });
    expect(parseMachineMessage({ type: "claim", login: "ann", machineId: "" })).toMatchObject({ ok: false, error: expect.stringMatching(/machineId/) });
    expect(parseMachineMessage({ type: "fire", hive: "a/b", key: "k", text: "t", clear: "no" })).toMatchObject({ ok: false, error: expect.stringMatching(/clear/) });
  });

  it("reads the hive out of a check's scope", () => {
    expect(scopeHive("hive:a/b")).toBe("a/b");
    expect(scopeHive("project:a/b:c/d")).toBe("a/b");
    expect(scopeHive("machine")).toBeNull();
    expect(scopeHive("account:ann")).toBeNull();
  });
});

/** a fake GitHub contents API: path -> body, a status number, or a thrown error */
function fakeGitHub(files: Record<string, string | number | Error>): HiveGitHub {
  const fetchImpl = (async (url: string) => {
    const path = decodeURIComponent(new URL(url).pathname.replace(/^\/repos\/acme\/hive\/contents\//, ""));
    const f = files[path];
    if (f instanceof Error) throw f;
    if (f === undefined) return new Response("", { status: 404 });
    if (typeof f === "number") return new Response("", { status: f });
    return new Response(f, { status: 200 });
  }) as typeof fetch;
  return new HiveGitHub("t", fetchImpl);
}

const listing = (...names: string[]) => JSON.stringify(names.map((name) => ({ type: "file", name })));

describe("reading a hive's decisions from its config repo", () => {
  const base = {
    "hive.json": JSON.stringify({ name: "Acme", hubUrl: "https://hub", release: "v2.0.0", autoUpgrade: true, ntfyTopic: "t" }),
    "projects.json": JSON.stringify([{ repo: "acme/game", paused: true }, { repo: "acme/web" }]),
    accounts: listing("ann.json", "README.md"),
    "accounts/ann.json": JSON.stringify({ succession: 1, paused: false, limits: {} }),
  };

  it("reads hive.json, projects.json and every accounts/<login>.json", async () => {
    expect(await readDecisions(fakeGitHub(base), "acme/hive")).toEqual({
      ok: true,
      value: {
        name: "Acme",
        hubUrl: "https://hub",
        release: "v2.0.0",
        autoUpgrade: true,
        ntfyTopic: "t",
        projects: [
          { repo: "acme/game", paused: true, ticketMaker: "suggestions", mergeMethod: "merge", rules: {} },
          { repo: "acme/web", paused: false, ticketMaker: "suggestions", mergeMethod: "merge", rules: {} },
        ],
        accounts: { ann: { succession: 1, paused: false, maxWorkers: null, limits: {}, plan: "pro" } },
      },
    });
  });

  it("takes a missing accounts/ directory as no account files", async () => {
    const r = await readDecisions(fakeGitHub({ ...base, accounts: 404 }), "acme/hive");
    expect(r).toMatchObject({ ok: true, value: { accounts: {} } });
  });

  it("fails on a missing, unreadable or invalid file, never falling back to defaults", async () => {
    const cases: [Record<string, string | number | Error>, RegExp][] = [
      [{ ...base, "hive.json": 404 }, /hive\.json does not exist/],
      [{ ...base, "projects.json": 500 }, /GitHub answered 500/],
      [{ ...base, accounts: 403 }, /GitHub answered 403 listing/],
      [{ ...base, "accounts/ann.json": "{oops" }, /accounts\/ann\.json: not valid JSON/],
      [{ ...base, "accounts/ann.json": JSON.stringify({ succession: "first" }) }, /succession must be/],
      [{ ...base, "hive.json": JSON.stringify({ name: "Acme", hubUrl: "https://hub", release: "latest" }) }, /release must be/],
      [{ ...base, "hive.json": JSON.stringify({ name: "Acme", release: "v2.0.0" }) }, /hubUrl must be/],
      [{ ...base, "projects.json": JSON.stringify([{ repo: "nope" }]) }, /\[0\]\.repo must be a string matching/],
      [{ ...base, "projects.json": JSON.stringify([{ repo: "a/b" }, { repo: "A/B" }]) }, /listed once/],
      [{ ...base, "projects.json": JSON.stringify([{ repo: "a/b", ticketMaker: "maybe" }]) }, /ticketMaker must be/],
      [{ ...base, "accounts/ann.json": JSON.stringify({ limits: { weekly: "lots" } }) }, /limits\.weekly must be a number/],
      [{ ...base, "hive.json": new Error("socket hang up") }, /unreachable.*socket hang up/],
    ];
    for (const [files, want] of cases) {
      const r = await readDecisions(fakeGitHub(files), "acme/hive");
      expect(r.ok, String(want)).toBe(false);
      expect((r as { error: string }).error).toMatch(want);
    }
  });

  it("caches a minute and keeps the last good decisions next to a later failure", async () => {
    let now = 0;
    let n = 0;
    let fail = false;
    const d = new Decisions(
      async (): Promise<Parsed<never>> => {
        n++;
        return fail ? { ok: false, error: "GitHub answered 502" } : ({ ok: true, value: { name: "A" } } as never);
      },
      () => now,
    );
    expect(await d.get("acme/hive")).toEqual({ decisions: { name: "A" }, error: null });
    await d.get("acme/hive");
    expect(n).toBe(1);
    now += 60_000;
    fail = true;
    expect(await d.get("acme/hive")).toEqual({ decisions: { name: "A" }, error: "GitHub answered 502" });
    expect(n).toBe(2);
  });

  describe("a read already in flight when the hub commits to the config repo (#677)", () => {
    /** reads that answer only when told to, in the order they started */
    const held = () => {
      const reads: { answer: (r: unknown) => void }[] = [];
      const d = new Decisions(() => new Promise((answer) => reads.push({ answer: answer as (r: unknown) => void })));
      return { d, reads };
    };
    const ok = (name: string) => ({ ok: true, value: { name } });
    const tick = () => new Promise((r) => setImmediate(r));

    it("never answers a get made after the commit", async () => {
      const { d, reads } = held();
      void d.get("acme/hive");
      d.invalidate("Acme/Hive");
      const after = d.get("acme/hive");
      expect(reads).toHaveLength(2);
      reads[0]!.answer(ok("old"));
      reads[1]!.answer(ok("new"));
      expect(await after).toEqual({ decisions: { name: "new" }, error: null });
    });

    it("is not cached as fresh when nobody has asked since the commit", async () => {
      const { d, reads } = held();
      void d.get("acme/hive");
      d.invalidate("acme/hive");
      reads[0]!.answer(ok("old"));
      await tick();
      const after = d.get("acme/hive");
      reads[1]!.answer(ok("new"));
      expect(await after).toEqual({ decisions: { name: "new" }, error: null });
      expect(reads).toHaveLength(2);
    });

    it("does not replace the newer read when it finishes last, and its own caller gets the newer one", async () => {
      const { d, reads } = held();
      const before = d.get("acme/hive");
      d.invalidate("acme/hive");
      const after = d.get("acme/hive");
      reads[1]!.answer(ok("new"));
      expect(await after).toEqual({ decisions: { name: "new" }, error: null });
      reads[0]!.answer(ok("old"));
      expect(await before).toEqual({ decisions: { name: "new" }, error: null });
      expect(await d.get("acme/hive")).toEqual({ decisions: { name: "new" }, error: null });
      expect(reads).toHaveLength(2);
    });

    it("follows a caller through several commits in a row (an account move commits once per account)", async () => {
      const { d, reads } = held();
      const before = d.get("acme/hive");
      d.invalidate("acme/hive");
      void d.get("acme/hive");
      d.invalidate("acme/hive");
      const last = d.get("acme/hive");
      reads[0]!.answer(ok("first"));
      reads[1]!.answer(ok("second"));
      await tick();
      reads[2]!.answer(ok("third"));
      expect([(await before).decisions, (await last).decisions]).toEqual([{ name: "third" }, { name: "third" }]);
      expect(reads).toHaveLength(3);
    });

    it("leaves the newer read shared when it finishes first", async () => {
      const { d, reads } = held();
      void d.get("acme/hive");
      d.invalidate("acme/hive");
      const a = d.get("acme/hive");
      reads[0]!.answer(ok("old"));
      await tick();
      const b = d.get("acme/hive");
      expect(reads).toHaveLength(2);
      reads[1]!.answer(ok("new"));
      expect([(await a).decisions, (await b).decisions]).toEqual([{ name: "new" }, { name: "new" }]);
    });
  });

  it("checks collaborators: 204 yes, 404 no, anything else an error", async () => {
    const gh = (status: number | Error) =>
      new HiveGitHub("t", (async () => {
        if (status instanceof Error) throw status;
        return new Response(null, { status });
      }) as typeof fetch);
    expect(await gh(204).isCollaborator("acme/hive", "ann")).toEqual({ ok: true, value: true });
    expect(await gh(404).isCollaborator("acme/hive", "ann")).toEqual({ ok: true, value: false });
    expect(await gh(403).isCollaborator("acme/hive", "ann")).toEqual({ ok: false, error: "GitHub answered 403 checking ann on acme/hive" });
    expect(await gh(new Error("down")).isCollaborator("acme/hive", "ann")).toMatchObject({ ok: false });
    // a malformed name never reaches GitHub
    expect(await gh(new Error("called")).isCollaborator("acme/hive/../x", "ann")).toEqual({ ok: true, value: false });
  });
});

describe("hub.config.json hives", () => {
  const write = (c: unknown) => {
    const p = join(mkdtempSync(join(tmpdir(), "hubcfg-")), "hub.config.json");
    writeFileSync(p, JSON.stringify(c));
    return p;
  };
  const old = { hiveName: "h", studioName: "s", projects: [{ id: "pf", name: "P", repo: "o/pf", topicEnv: "T" }] };

  it("is optional, so the old config loads unchanged", () => {
    expect(loadConfig(write(old)).hives).toBeUndefined();
  });

  it("takes a list of owner/name and refuses anything else", () => {
    expect(loadConfig(write({ ...old, hives: ["acme/acme-hive"] })).hives).toEqual(["acme/acme-hive"]);
    expect(() => loadConfig(write({ ...old, hives: "acme/acme-hive" }))).toThrow(/hives must be a list/);
    expect(() => loadConfig(write({ ...old, hives: ["acme"] }))).toThrow(/must be owner\/name/);
    expect(() => loadConfig(write({ ...old, hives: ["a/b", "A/B"] }))).toThrow(/duplicate hive/);
  });
});

describe("the hub validates the config repo with the core's own parsers", () => {
  it("refuses what a machine would refuse (old ticket-maker values, an unknown merge method) and takes the core's defaults", async () => {
    const { parseProjects } = await import("../src/server/hives/decisions.js");
    expect(parseProjects([{ repo: "a/b", ticketMaker: "auto" }]).ok).toBe(false);
    expect(parseProjects([{ repo: "a/b", mergeMethod: "fast" }]).ok).toBe(false);
    expect(parseProjects([{ repo: "a/b" }])).toEqual({ ok: true, value: [{ repo: "a/b", paused: false, ticketMaker: "suggestions", mergeMethod: "merge", rules: {} }] });
  });
});
