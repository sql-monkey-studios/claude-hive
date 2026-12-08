import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadHive, loadMachine, readConfigSync, syncConfig } from "../src/config/load.js";
import { DEFAULT_MODELS, MODEL_JOBS, hiveModels, modelOf, parseHiveSettings, parseMachine, parseProjects } from "../src/shared/config.js";
import { out } from "../src/io/fake.js";
import { HIVE, P, hiveFiles, world } from "./helpers.js";

describe("schemas", () => {
  it("accepts a valid machine.json", () => {
    const r = parseMachine({ version: 1, machineId: "m", accounts: [{ login: "a", claudeConfigDir: "~/.claude", hives: ["o/h"] }] });
    expect(r.ok).toBe(true);
  });

  it("reports every problem in one error", () => {
    const r = parseMachine({ version: 2, machineId: "", accounts: [{ login: "bad login", claudeConfigDir: "", hives: ["nope"] }] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    for (const want of ["version", "machineId", "login", "claudeConfigDir", "hives[0]"]) expect(r.error).toContain(want);
  });

  it("rejects a duplicate project and a bad ticketMaker", () => {
    const r = parseProjects([{ repo: "o/a" }, { repo: "O/A" }, { repo: "o/b", ticketMaker: "sometimes" }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/listed once.*ticketMaker|ticketMaker.*listed once/);
  });

  it("requires a release tag shaped like vX.Y.Z", () => {
    expect(parseHiveSettings({ name: "n", hubUrl: "https://h", release: "main" }).ok).toBe(false);
    expect(parseHiveSettings({ name: "n", hubUrl: "https://h", release: "v2.0.0-alpha.1" }).ok).toBe(true);
  });

  // #428: an older hive.json has no models and runs on the defaults; a named job takes its model, alias or full id
  it("reads models only when the file names them, and resolves each job to its default otherwise", () => {
    const base = { name: "n", hubUrl: "https://h", release: "v2.0.0" };
    const none = parseHiveSettings(base);
    expect(none).toEqual({ ok: true, value: { name: "n", hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null } });
    const some = parseHiveSettings({ ...base, models: { devPass: "opus", wake: "claude-haiku-5-5" } });
    expect(some).toEqual({ ok: true, value: expect.objectContaining({ models: { devPass: "opus", wake: "claude-haiku-5-5" } }) });
    if (some.ok) {
      expect(modelOf(some.value, "devPass")).toBe("opus");
      expect(modelOf(some.value, "wake")).toBe("claude-haiku-5-5");
      expect(modelOf(some.value, "reviewRisky")).toBe("opus");
      expect(modelOf(some.value, "summary")).toBe("haiku");
    }
    expect(modelOf(none.ok ? none.value : base, "chat")).toBe("sonnet");
  });

  it("rejects a model that is not haiku, sonnet, opus or a claude-* id, a job nobody has, and a models that is not an object", () => {
    const base = { name: "n", hubUrl: "https://h", release: "v2.0.0" };
    for (const models of [{ devPass: "gpt-5" }, { devPass: "claude-" }, { devPass: "Opus" }, { devPass: "sonnet; rm -rf" }, { devPass: 3 }, { devPass: "sonnet[1m" }, { devPass: "opus 4" }, { devPass: "claude-x[1m];ls" }, "opus"]) {
      const r = parseHiveSettings({ ...base, models });
      expect(r.ok, JSON.stringify(models)).toBe(false);
    }
    const r = parseHiveSettings({ ...base, models: { devPass: "gpt-5", rewrite: "opus" } });
    if (!r.ok) expect(r.error).toMatch(/models\.devPass/);
  });

  it("ignores a job this release does not know, and accepts a [1m] model id", () => {
    const base = { name: "n", hubUrl: "https://h", release: "v2.0.0" };
    const r = parseHiveSettings({ ...base, models: { devPass: "claude-opus-4-5[1m]", rewrite: "opus" } });
    expect(r).toEqual({ ok: true, value: expect.objectContaining({ models: { devPass: "claude-opus-4-5[1m]" } }) });
  });

  it("names the default for each job, one per row, in the site's order", () => {
    expect(MODEL_JOBS).toEqual(["devPass", "reviewPass", "reviewRisky", "tmPass", "wake", "chat", "summary"]);
    expect(DEFAULT_MODELS).toEqual({ devPass: "sonnet", reviewPass: "sonnet", reviewRisky: "opus", tmPass: "sonnet", wake: "haiku", chat: "sonnet", summary: "haiku" });
    expect(hiveModels({})).toEqual(DEFAULT_MODELS);
    expect(hiveModels({ models: { wake: "opus" } })).toEqual({ ...DEFAULT_MODELS, wake: "opus" });
  });
});

describe("load", () => {
  it("says to run hive install when machine.json is missing", () => {
    const io = world();
    io.files.delete(P.machineFile);
    const r = loadMachine(io, P);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("hive install");
  });

  it("loads a hive with defaults filled in", () => {
    const r = loadHive(world(hiveFiles()), P, HIVE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.projects).toEqual([{ repo: "acme/game", paused: false, ticketMaker: "suggestions", mergeMethod: "merge", rules: {} }]);
    expect(r.value.accounts.alice?.succession).toBe(1);
  });

  it("fails the whole hive when one account file is broken", () => {
    const r = loadHive(world(hiveFiles({ [join(P.config(HIVE), "accounts", "bob.json")]: "{not json" })), P, HIVE);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("bob.json");
  });
});

describe("syncConfig", () => {
  it("clones when there is no clone, and records the head", async () => {
    const io = world();
    const s = await syncConfig(io, P, HIVE);
    expect(s.error).toBeNull();
    expect(s.head).toBe("abc1234def");
    expect(io.calls.some((c) => c.startsWith(`gh repo clone ${HIVE}`))).toBe(true);
  });

  it("keeps the last good fetch time when a fetch fails", async () => {
    const io = world(hiveFiles());
    await syncConfig(io, P, HIVE);
    const good = readConfigSync(io, P, HIVE)!.fetchedAt;
    io.setNow(io.now() + 600_000);
    io.on(`git -C ${P.config(HIVE)} fetch`, out("", 128, "fatal: unable to access"));
    const s = await syncConfig(io, P, HIVE);
    expect(s.fetchedAt).toBe(good);
    expect(s.error).toContain("unable to access");
  });
});
