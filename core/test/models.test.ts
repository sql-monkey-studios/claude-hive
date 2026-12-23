// The model per job (#428): a pass's job from its start reason, the risky-review rule, and the model the hive settings give.
import { beforeEach, describe, expect, it } from "vitest";
import { changedPaths, clearPathsCache, isRiskyName, passJob, passSetting, reviewIsRisky } from "../src/models.js";

// the risky-PR paths are cached per head commit and base branch (models.ts): each test starts with an empty cache
beforeEach(clearPathsCache);
import type { GhAs } from "../src/io/ghas.js";
import { err, ok } from "../src/result.js";
import type { HiveConfig, HiveSettings } from "../src/shared/config.js";
import type { Pr, TrackerSnapshot } from "../src/tracker.js";

const REPO = "acme/game";
const settings: HiveSettings = { name: "Acme", hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null };
const hive: HiveConfig = { id: "acme/acme-hive", settings, projects: [{ repo: REPO, paused: false, ticketMaker: "full", mergeMethod: "merge", rules: {} }], accounts: {} };

const pr = (o: Partial<Pr> & { number: number }): Pr => ({
  title: "p",
  author: "bob",
  isDraft: false,
  labels: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  headRef: `b${o.number}`,
  headSha: `sha${o.number}`,
  baseRef: "main",
  mergeable: "MERGEABLE",
  reviewDecision: null,
  checks: [],
  ...o,
});
const snap = (prs: Pr[]): TrackerSnapshot => ({ hive: hive.id, fetchedAt: 0, projects: { [REPO]: ok({ repo: REPO, defaultBranch: "main", mainState: null, mainSha: "x", prs, issues: [] }) } });

/** a gh stand-in: `files` maps a PR number to the paths it changes; a missing number fails like a gh error */
function fakeGh(files: Record<number, string[]>): Pick<GhAs, "run"> & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async (_login, args) => {
      calls.push(args);
      const n = Number(args[2]);
      return files[n] ? ok(JSON.stringify({ files: files[n]!.map((path) => ({ path })) })) : err("gh pr view: not found");
    },
  };
}

describe("passJob: the job from the pass's start reason", () => {
  it("a channel-message-only wake is the wake job, whatever the role", () => {
    expect(passJob("developer", "1 new agent-channel message(s) for alice", true)).toBe("wake");
    expect(passJob("triagemaster", "1 new agent-channel message(s) for bob", true)).toBe("wake");
  });

  it("a PR that needs review is the review job, with or without a trailing note", () => {
    expect(passJob("triagemaster", "PR acme/game#12 needs review", false)).toBe("review");
    expect(passJob("triagemaster", "PR acme/game#12 needs review (trying again)", false)).toBe("review");
    expect(passJob("triagemaster", "PR acme/game#12 needs review (the last pass did not end cleanly)", false)).toBe("review");
    expect(passJob("triagemaster", "PR acme/game#12 was pushed to after it was review-blocked: re-check it", false)).toBe("review");
  });

  it("any other reason is the triagemaster pass for the triagemaster and the dev pass for a developer", () => {
    expect(passJob("triagemaster", "untriaged acme/game#3", false)).toBe("tmPass");
    expect(passJob("triagemaster", "activity on acme/game#7 since the last pass", false)).toBe("tmPass");
    expect(passJob("developer", "assigned ticket acme/game#7", false)).toBe("devPass");
    expect(passJob("developer", "PR acme/game#7 needs action: failing checks", false)).toBe("devPass");
  });
});

describe("the risky-review rule", () => {
  beforeEach(clearPathsCache);
  it("names saves and persistence, networking and online play, and logins and tokens", () => {
    for (const name of ["src/save/slots.ts", "Assets/SaveGame.cs", "src/persistence.ts", "db/migrations/001.sql", "src/net/socket.ts", "online/lobby.ts", "auth/login.ts", "src/tokens.ts", "src/SignIn.tsx", "oauth/callback.ts", "password-reset.md"]) {
      expect(isRiskyName(name), name).toBe(true);
    }
  });

  it("leaves ordinary gameplay, UI and docs alone", () => {
    for (const name of ["src/ui/menu.ts", "src/combat/damage.ts", "assets/sprites/hero.png", "docs/design.md", "README.md"]) expect(isRiskyName(name), name).toBe(false);
  });

  it("matches whole words and path segments, not substrings", () => {
    for (const name of ["hub/src/server/store.ts", "src/author.ts", "src/saved.ts", "src/localStorage.ts", "src/tokenizer.ts", "src/database.ts"]) expect(isRiskyName(name), name).toBe(false);
    for (const name of ["scripts/SaveGame.gd", "core/src/auth/login.ts", "net/socket.ts", "tokens.ts", "src/WebSocket.ts", "sign-in.ts", "src/userCredentials.ts"]) expect(isRiskyName(name), name).toBe(true);
  });

  it("reads the paths of gh pr view --json files, and null for anything else", () => {
    expect(changedPaths(JSON.stringify({ files: [{ path: "a.ts" }, { path: "b/c.ts" }] }))).toEqual(["a.ts", "b/c.ts"]);
    expect(changedPaths(JSON.stringify({ files: [] }))).toEqual([]);
    expect(changedPaths("not json")).toBeNull();
    expect(changedPaths(JSON.stringify({}))).toBeNull();
    expect(changedPaths(JSON.stringify({ files: [{ name: "x" }] }))).toBeNull();
  });

  it("is risky when a PR that needs review changes a risky path, and not when none does", async () => {
    const gh = fakeGh({ 3: ["src/ui/menu.ts"], 4: ["src/save/slots.ts"] });
    expect(await reviewIsRisky(gh, "bob", hive, snap([pr({ number: 3 })]))).toBe(false);
    expect(await reviewIsRisky(gh, "bob", hive, snap([pr({ number: 3 }), pr({ number: 4 })]))).toBe(true);
    expect(gh.calls[0]).toEqual(["pr", "view", "3", "-R", REPO, "--json", "files"]);
  });

  it("is risky on a risky label without reading the paths, and skips PRs that need no review", async () => {
    const gh = fakeGh({});
    expect(await reviewIsRisky(gh, "bob", hive, snap([pr({ number: 5, labels: ["networking"] })]))).toBe(true);
    expect(await reviewIsRisky(gh, "bob", hive, snap([pr({ number: 6, isDraft: true }), pr({ number: 7, labels: ["review-passed"] }), pr({ number: 8, labels: ["review-blocked"] })]))).toBe(false);
    // #610: a blocked PR pushed to since its verdict is reviewed again, so its risk counts again
    const pushed = pr({ number: 9, labels: ["review-blocked", "networking"], reviewedAt: "2026-01-01T00:00:00Z", headPushedAt: "2026-01-01T00:01:00Z" });
    expect(await reviewIsRisky(gh, "bob", hive, snap([pushed]))).toBe(true);
    expect(gh.calls).toEqual([]);
  });

  it("counts a PR whose paths cannot be read, or a tracker that cannot be read, as risky", async () => {
    expect(await reviewIsRisky(fakeGh({}), "bob", hive, snap([pr({ number: 9 })]))).toBe(true);
    expect(await reviewIsRisky(fakeGh({}), "bob", hive, null)).toBe(true);
    const broken: TrackerSnapshot = { hive: hive.id, fetchedAt: 0, projects: { [REPO]: err("graphql failed") } };
    expect(await reviewIsRisky(fakeGh({}), "bob", hive, broken)).toBe(true);
  });
});

describe("a triagemaster pass that will review", () => {
  it("is risky when an unreviewed PR it will review is risky, whatever started the pass, and not when they are all safe", async () => {
    const gh = fakeGh({ 3: ["src/ui/menu.ts"], 4: ["src/save/slots.ts"] });
    expect(passJob("triagemaster", "untriaged acme/game#9", false)).toBe("tmPass");
    const risky = await reviewIsRisky(gh, "tm", hive, snap([pr({ number: 3 }), pr({ number: 4 })]), "tmPass");
    expect(risky).toBe(true);
    expect(passSetting(settings, "tmPass", risky)).toEqual({ model: "opus", effort: "high" });
    const safe = await reviewIsRisky(gh, "tm", hive, snap([pr({ number: 3 }), pr({ number: 4, labels: ["review-passed"] })]), "tmPass");
    expect(safe).toBe(false);
    expect(passSetting(settings, "tmPass", safe)).toEqual({ model: "sonnet", effort: "high" });
  });

  it("checks only the PRs it will review, and reads each head commit's files once", async () => {
    const gh = fakeGh({ 13: ["src/ui/a.ts"] });
    const s = snap([pr({ number: 13, headSha: "once" }), pr({ number: 14, isDraft: true })]);
    await reviewIsRisky(gh, "tm", hive, s, "tmPass");
    await reviewIsRisky(gh, "tm", hive, s, "tmPass");
    expect(gh.calls).toHaveLength(1);
  });

  it("#624: reads the files again after a retarget, which keeps the head and changes them", async () => {
    const gh = fakeGh({ 15: ["src/ui/a.ts"] });
    const on = (baseRef: string) => snap([pr({ number: 15, headSha: "kept", baseRef })]);
    await reviewIsRisky(gh, "tm", hive, on("feat/parent"), "tmPass");
    await reviewIsRisky(gh, "tm", hive, on("main"), "tmPass");
    expect(gh.calls).toHaveLength(2);
  });

  it("is not risky with nothing to review or an unreadable tracker", async () => {
    expect(await reviewIsRisky(fakeGh({}), "tm", hive, snap([]), "tmPass")).toBe(false);
    expect(await reviewIsRisky(fakeGh({}), "tm", hive, null, "tmPass")).toBe(false);
  });
});

describe("passSetting: the model and effort for the job", () => {
  it("a review pass is reviewRisky when the review is risky and reviewPass when not", () => {
    expect(passSetting(settings, "review", true)).toEqual({ model: "opus", effort: "high" });
    expect(passSetting(settings, "review", false)).toEqual({ model: "sonnet", effort: "high" });
  });

  it("each other job reads its own setting, and the defaults when the hive names none", () => {
    expect(passSetting(settings, "wake", false)).toEqual({ model: "haiku", effort: "low" });
    expect(passSetting(settings, "tmPass", false)).toEqual({ model: "sonnet", effort: "high" });
    expect(passSetting(settings, "devPass", false)).toEqual({ model: "sonnet", effort: "high" });
    const set: HiveSettings = { ...settings, models: { devPass: { model: "claude-opus-4-1", effort: "max" }, reviewRisky: { model: "sonnet", effort: "low" }, wake: { model: "sonnet", effort: "low" } } };
    expect(passSetting(set, "devPass", false)).toEqual({ model: "claude-opus-4-1", effort: "max" });
    expect(passSetting(set, "review", true)).toEqual({ model: "sonnet", effort: "low" });
    expect(passSetting(set, "wake", false)).toEqual({ model: "sonnet", effort: "low" });
    expect(passSetting(set, "review", false)).toEqual({ model: "sonnet", effort: "high" });
  });
});
