import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { HealthReason } from "../src/shared/health.js";
import type { GhMergedPull } from "../src/server/github.js";
import { DEPLOY_AMBER_SEC, FixVerifier, HIT_PERSIST_SEC, HUB_DEPLOY_SEC, PULL_EVERY_SEC, WATCH_GRACE_SEC, WATCH_SEC, closedBy, liveKeyOf, type Checkout } from "../src/server/verify.js";

describe("closedBy / liveKeyOf", () => {
  it("reads closing keywords, once per issue", () => {
    expect(closedBy("Fixes #12, closes #13 and resolved #12. Refs #14")).toEqual([12, 13]);
    expect(closedBy("fix: #7")).toEqual([7]);
    expect(closedBy(null)).toEqual([]);
  });
  it("reads a Live check line from the PR first, then the issue; old-code and fix- are never live checks", () => {
    expect(liveKeyOf("Fixes #1\n\nLive check: `tm-quiet`", "Live check: backoff")).toBe("tm-quiet");
    expect(liveKeyOf("Fixes #1", "- Live check: machine-down:tommykneeland")).toBe("machine-down:tommykneeland");
    expect(liveKeyOf("Live check: fix-failed", null)).toBeNull();
    expect(liveKeyOf("Live check: old-code", null)).toBeNull();
    expect(liveKeyOf("no line", null)).toBeNull();
  });
});

const REPO = "o/claude-hive";
const START = 1_000_000;
const iso = (t: number) => new Date(t * 1000).toISOString();
function rig(opts: { pulls?: GhMergedPull[]; issueBody?: string | null; files?: string[]; db?: Database.Database } = {}) {
  let now = START;
  const calls: string[] = [];
  const posts: string[] = [];
  let checkouts: Checkout[] = [];
  let reasons: HealthReason[] = [];
  let issueFails = false;
  let pullsFail = false;
  const db = opts.db ?? new Database(":memory:");
  // versions "new*" contain every merge; any other version contains none
  const v = new FixVerifier({
    db,
    hiveRepo: () => REPO,
    github: {
      mergedPulls: async () => { if (pullsFail) throw new Error("403"); return opts.pulls ?? []; },
      pullFiles: async () => opts.files ?? ["template/tools/agents/hive-watchdog.sh"],
      issue: async (_r, n) => { if (issueFails) throw new Error("502"); return { title: `issue ${n}`, body: opts.issueBody ?? null }; },
      compare: async (_r, _base, head) => (head.startsWith("new") ? "ahead" : "behind"),
      comment: async (_r, n, body) => void calls.push(`comment #${n}: ${body.slice(0, 20)}`),
      addLabel: async (_r, n, name) => void calls.push(`label #${n} ${name}`),
      reopen: async (_r, n) => void calls.push(`reopen #${n}`),
    },
    checkouts: () => checkouts,
    reasons: () => reasons,
    post: (m) => void posts.push(m.text),
    tab: "hive",
    now: () => now,
  });
  return {
    v, db, calls, posts,
    at: (t: number) => { now = t; },
    get now() { return now; },
    setCheckouts: (c: Checkout[]) => { checkouts = c; },
    setReasons: (r: HealthReason[]) => { reasons = r; },
    failIssues: (b: boolean) => { issueFails = b; },
    failPulls: (b: boolean) => { pullsFail = b; },
  };
}
const pull = (number: number, body: string, mergedAt = START + 60, base = "main"): GhMergedPull => ({
  number, title: `pr ${number}`, html_url: "", body, user: null, merged_at: iso(mergedAt), merge_commit_sha: `m${number}`, base: { ref: base, repo: { default_branch: "main" } },
});
const co = (version: string | null, modified = false, handle = "a"): Checkout => ({ handle, game: "Derelict", version, modified });
/** move past the merge and read it */
async function track(r: ReturnType<typeof rig>) {
  r.at(START + 120);
  await r.v.check();
}

describe("FixVerifier", () => {
  it("tracks a merged machine fix until it runs everywhere; with no live check that verifies it", async () => {
    const r = rig({ pulls: [pull(50, "Fixes #40")] });
    r.setCheckouts([co("new1"), co("old1", false, "b")]);
    await track(r);
    expect(r.v.list()[0]).toMatchObject({ issue: 40, pr: 50, status: "deploying", liveKey: null, machineCode: true });
    r.setCheckouts([co("new1"), co("new2", true, "b")]);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
    expect(r.calls).toContain("label #40 verified");
  });
  it("ignores merges from before its first start, and PRs merged into another branch", async () => {
    const r = rig({ pulls: [pull(50, "Fixes #40", START - 60), pull(51, "Fixes #41", START + 60, "feat/x")] });
    r.setCheckouts([co("new1")]);
    await track(r);
    expect(r.v.list()).toEqual([]);
  });
  it("a hub-only fix runs once the hub has redeployed, whatever the machines run", async () => {
    const r = rig({ pulls: [pull(52, "Fixes #42")], files: ["hub/src/server/store.ts", "docs/x.md"] });
    r.setCheckouts([co("old1")]);
    await track(r);
    expect(r.v.list()[0]).toMatchObject({ status: "deploying", machineCode: false });
    r.at(START + 60 + HUB_DEPLOY_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
  });
  it("a checkout with no version holds the deploy, and the amber text names it", async () => {
    const r = rig({ pulls: [pull(53, "Fixes #43")] });
    r.setCheckouts([co("new1"), co(null, false, "b")]);
    await track(r);
    expect(r.v.list()[0].status).toBe("deploying");
    r.at(START + 60 + DEPLOY_AMBER_SEC);
    await r.v.check();
    expect(r.v.reasons()).toEqual([expect.objectContaining({ level: "amber", key: "fix-undeployed:43" })]);
    expect(r.v.reasons()[0].text).toContain("b's Derelict checkout reports no hive version");
  });
  it("with a live check: watches, ignores the old reason during the grace period, then verifies after WATCH_SEC quiet", async () => {
    const r = rig({ pulls: [pull(54, "Fixes #44")], issueBody: "Live check: tm-quiet" });
    r.setCheckouts([co("new1")]);
    await track(r);
    const deployed = r.now;
    expect(r.v.list()[0]).toMatchObject({ status: "watching", liveKey: "tm-quiet", deployedAt: deployed });
    r.setReasons([{ level: "red", key: "tm-quiet:derelict", text: "still clearing" }]);
    r.at(deployed + WATCH_GRACE_SEC - 1);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.setReasons([]);
    r.at(deployed + WATCH_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
  });
  it("an amber hit must last HIT_PERSIST_SEC to fail; a red hit fails at once; failure reopens and goes red", async () => {
    const r = rig({ pulls: [pull(55, "Closes #45\nLive check: tm-quiet")] });
    r.setCheckouts([co("new1")]);
    await track(r);
    const deployed = r.now;
    r.setReasons([{ level: "amber", key: "tm-quiet:derelict", text: "tkneeland is not ticking as triagemaster" }]);
    r.at(deployed + WATCH_GRACE_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.setReasons([]);
    r.at(deployed + WATCH_GRACE_SEC + 60);
    await r.v.check();
    r.setReasons([{ level: "amber", key: "tm-quiet:derelict", text: "again" }]);
    r.at(deployed + WATCH_GRACE_SEC + 120);
    await r.v.check();
    r.at(deployed + WATCH_GRACE_SEC + 120 + HIT_PERSIST_SEC - 1);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.at(deployed + WATCH_GRACE_SEC + 120 + HIT_PERSIST_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("failed");
    expect(r.calls).toEqual(expect.arrayContaining(["reopen #45", "label #45 fix-failed"]));
    expect(r.posts[0]).toContain("did not work");
    expect(r.v.reasons()).toEqual([expect.objectContaining({ level: "red", key: "fix-failed:45" })]);
  });
  it("a failed issue read writes nothing, so the next pull retries and keeps the issue's live check", async () => {
    const r = rig({ pulls: [pull(56, "Fixes #46")], issueBody: "Live check: backoff" });
    r.failIssues(true);
    await track(r);
    expect(r.v.list()).toEqual([]);
    r.failIssues(false);
    r.at(r.now + 60);
    await r.v.check();
    expect(r.v.list()).toEqual([]); // retried only after PULL_EVERY_SEC
    r.at(r.now + PULL_EVERY_SEC);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ issue: 46, liveKey: "backoff" });
  });
  it("a failing pull list does not stop tracked fixes from moving", async () => {
    const r = rig({ pulls: [pull(57, "Fixes #47")] });
    r.setCheckouts([co("old1")]);
    await track(r);
    r.failPulls(true);
    r.setCheckouts([co("new1")]);
    r.at(r.now + PULL_EVERY_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
  });
  it("a later merge for the same issue starts it again; the same merge is not re-read; the start time survives a restart", async () => {
    const pulls = [pull(58, "Fixes #48", START + 60)];
    const r = rig({ pulls });
    r.setCheckouts([co("new1")]);
    await track(r);
    expect(r.v.list()[0].status).toBe("verified");
    r.at(r.now + PULL_EVERY_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
    pulls.unshift(pull(60, "Fixes #48", START + 900));
    r.setCheckouts([co("old1")]);
    r.at(r.now + PULL_EVERY_SEC);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ issue: 48, pr: 60, status: "deploying" });
    // a restart later keeps the first start time: the same merges are still tracked, older ones still ignored
    const again = rig({ db: r.db, pulls: [pull(61, "Fixes #49", START + 1000)] });
    again.at(START + 5000);
    await again.v.check();
    expect(again.v.list().map((f) => f.issue).sort()).toEqual([48, 49]);
  });
});
