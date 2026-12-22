import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadHive, loadMachine, readConfigSync, syncConfig } from "../src/config/load.js";
import { DEFAULT_MODELS, EFFORTS, MODEL_JOBS, costTrackerUrlProblem, fileSetting, hiveModels, parseHiveSettings, parseMachine, parseProjects, settingOf } from "../src/shared/config.js";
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

  // #607: the cost tracker address is private and optional; only a plain https:// address is one
  const ACCEPTED = ["https://example.com/cost-tracker", "https://docs.example.com/spreadsheets/d/1aB_-x/edit?usp=sharing#gid=0", "HTTPS://Example.com", "https://example.com:8443/a%20b", `https://example.com/${"a".repeat(480)}`];
  const REFUSED: unknown[] = [
    "", "http://example.com/x", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "ftp://example.com", "example.com/x", "//example.com/x", "https:example.com", "https://", "https:///x",
    "https://user@example.com/x", "https://user:pw@example.com/x", "https://:pw@example.com/x",
    "https://exa mple.com", "https://example.com/a b", " https://example.com/x", "https://example.com/x\n", "https://example.com/\tx", "https://example.com/\u0000", "https://example.com/\u007f",
    "https://example.com/\u200b", "https://example.com/\u202e", "https://example.com/\u00a0x", "https://example.com/\u00ad", "https://example.com/\u3164", "https://example.com/\ufeff",
    `https://example.com/${"a".repeat(481)}`, null, undefined, 7, ["https://example.com"],
  ];

  it("#607: accepts a plain https address as the cost tracker address and says why it refuses anything else", () => {
    for (const good of ACCEPTED) expect(costTrackerUrlProblem(good), good).toBeNull();
    for (const bad of REFUSED) expect(costTrackerUrlProblem(bad), JSON.stringify(bad)).toMatch(/https:\/\//);
    // the refusal never repeats the address: it is private
    expect(costTrackerUrlProblem("http://private.example.com/secret")).not.toContain("private.example.com");
  });

  it("#607: reads the cost tracker address from hive.json; a bad one is dropped and never fails the config", () => {
    const base = { name: "n", hubUrl: "https://h", release: "v2.0.0" };
    const plain = { ...base, autoUpgrade: false, ntfyTopic: null };
    expect(parseHiveSettings({ ...base, costTrackerUrl: "https://example.com/cost-tracker" })).toEqual({ ok: true, value: { ...plain, costTrackerUrl: "https://example.com/cost-tracker" } });
    for (const bad of REFUSED) expect(parseHiveSettings({ ...base, costTrackerUrl: bad }), JSON.stringify(bad)).toStrictEqual({ ok: true, value: plain });
  });

  // #428: an older hive.json has no models and runs on the defaults; a named job takes its model and effort
  it("reads models only when the file names them, and resolves each job to its default otherwise", () => {
    const base = { name: "n", hubUrl: "https://h", release: "v2.0.0" };
    const none = parseHiveSettings(base);
    expect(none).toEqual({ ok: true, value: { name: "n", hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null } });
    const some = parseHiveSettings({ ...base, models: { devPass: { model: "opus", effort: "low" }, wake: "claude-haiku-5-5" } });
    expect(some).toEqual({ ok: true, value: expect.objectContaining({ models: { devPass: { model: "opus", effort: "low" }, wake: { model: "claude-haiku-5-5", effort: "low" } } }) });
    if (some.ok) {
      expect(settingOf(some.value, "devPass")).toEqual({ model: "opus", effort: "low" });
      expect(settingOf(some.value, "wake")).toEqual({ model: "claude-haiku-5-5", effort: "low" });
      expect(settingOf(some.value, "reviewRisky")).toEqual({ model: "opus", effort: "high" });
      expect(settingOf(some.value, "summary")).toEqual({ model: "haiku", effort: "medium" });
    }
    expect(settingOf(none.ok ? none.value : base, "chat")).toEqual({ model: "sonnet", effort: "high" });
  });

  // a model string is the old form: its effort is the job's default, so the old files behave as they did with it
  it("reads a model string as that model at the job's default effort", () => {
    const r = parseHiveSettings({ name: "n", hubUrl: "https://h", release: "v2.0.0", models: { tmPass: "opus", summary: "sonnet" } });
    expect(r).toEqual({ ok: true, value: expect.objectContaining({ models: { tmPass: { model: "opus", effort: "high" }, summary: { model: "sonnet", effort: "medium" } } }) });
  });

  it("rejects a model that is not haiku, sonnet, opus or a claude-* id, an effort that is not a level, a job nobody has, and a models that is not an object", () => {
    const base = { name: "n", hubUrl: "https://h", release: "v2.0.0" };
    const bad = [
      { devPass: "gpt-5" },
      { devPass: "claude-" },
      { devPass: "Opus" },
      { devPass: "sonnet; rm -rf" },
      { devPass: "sonnet[1m" },
      { devPass: "opus 4" },
      { devPass: "claude-x[1m];ls" },
      { devPass: 3 },
      { devPass: { model: "sonnet" } },
      { devPass: { effort: "high" } },
      { devPass: { model: "sonnet", effort: "extreme" } },
      { devPass: { model: "sonnet", effort: "high", budget: 9 } },
      { devPass: { model: "gpt-5", effort: "high" } },
      { devPass: null },
      "opus",
    ];
    for (const models of bad) {
      const r = parseHiveSettings({ ...base, models });
      expect(r.ok, JSON.stringify(models)).toBe(false);
    }
    const r = parseHiveSettings({ ...base, models: { devPass: { model: "sonnet", effort: "extreme" } } });
    if (!r.ok) expect(r.error).toMatch(/models\.devPass\.effort/);
  });

  // a newer release may add a job: this release ignores it, and a model id may carry the [1m] context suffix
  it("ignores a job this release does not know, and accepts a [1m] model id", () => {
    const base = { name: "n", hubUrl: "https://h", release: "v2.0.0" };
    const r = parseHiveSettings({ ...base, models: { devPass: "claude-opus-4-5[1m]", rewrite: "opus" } });
    expect(r).toEqual({ ok: true, value: expect.objectContaining({ models: { devPass: { model: "claude-opus-4-5[1m]", effort: "high" } } }) });
  });

  it("names the default for each job, one per row, in the site's order", () => {
    expect(MODEL_JOBS).toEqual(["devPass", "reviewPass", "reviewRisky", "tmPass", "wake", "chat", "summary"]);
    expect(EFFORTS).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(DEFAULT_MODELS).toEqual({
      devPass: { model: "sonnet", effort: "high" },
      reviewPass: { model: "sonnet", effort: "high" },
      reviewRisky: { model: "opus", effort: "high" },
      tmPass: { model: "sonnet", effort: "high" },
      wake: { model: "haiku", effort: "low" },
      chat: { model: "sonnet", effort: "high" },
      summary: { model: "haiku", effort: "medium" },
    });
    expect(hiveModels({})).toEqual(DEFAULT_MODELS);
    expect(hiveModels({ models: { wake: { model: "opus", effort: "max" } } })).toEqual({ ...DEFAULT_MODELS, wake: { model: "opus", effort: "max" } });
  });

  it("reads one job's value for a change: a string is its model at the default effort, an object its fields, anything else the default", () => {
    expect(fileSetting("devPass", "opus")).toEqual({ model: "opus", effort: "high" });
    expect(fileSetting("wake", { model: "sonnet", effort: "max" })).toEqual({ model: "sonnet", effort: "max" });
    expect(fileSetting("wake", { effort: "max" })).toEqual({ model: "haiku", effort: "max" });
    expect(fileSetting("tmPass", undefined)).toEqual({ model: "sonnet", effort: "high" });
    expect(fileSetting("tmPass", 7)).toEqual({ model: "sonnet", effort: "high" });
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
