import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { HealthReason } from "../src/shared/health.js";
import type { GhMergedPull } from "../src/server/github.js";
import { DEPLOY_AMBER_SEC, FixVerifier, WATCH_SEC, closedBy, liveKeyOf, type Checkout } from "../src/server/verify.js";

describe("closedBy / liveKeyOf", () => {
  it("reads closing keywords, once per issue", () => {
    expect(closedBy("Fixes #12, closes #13 and resolved #12. Refs #14")).toEqual([12, 13]);
    expect(closedBy("fix: #7")).toEqual([7]);
    expect(closedBy(null)).toEqual([]);
  });
  it("reads a Live check line from the PR first, then the issue, never a fix- key", () => {
    expect(liveKeyOf("Fixes #1\n\nLive check: `tm-quiet`", "Live check: old-code")).toBe("tm-quiet");
    expect(liveKeyOf("Fixes #1", "- Live check: old-code:tommykneeland")).toBe("old-code:tommykneeland");
    expect(liveKeyOf("Live check: fix-failed", null)).toBeNull();
    expect(liveKeyOf("no line", null)).toBeNull();
  });
});

const REPO = "o/claude-hive";
function rig(opts: { pulls?: GhMergedPull[]; issueBody?: string | null } = {}) {
  let now = 1_000_000;
  const calls: string[] = [];
  const posts: string[] = [];
  let checkouts: Checkout[] = [];
  let reasons: HealthReason[] = [];
  // versions "new*" contain every merge; "old*" contain none
  const v = new FixVerifier({
    db: new Database(":memory:"),
    hiveRepo: () => REPO,
    github: {
      mergedPulls: async () => opts.pulls ?? [],
      issue: async (_r, n) => ({ title: `issue ${n}`, body: opts.issueBody ?? null }),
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
    v, calls, posts,
    at: (t: number) => { now = t; },
    get now() { return now; },
    setCheckouts: (c: Checkout[]) => { checkouts = c; },
    setReasons: (r: HealthReason[]) => { reasons = r; },
  };
}
const pull = (number: number, body: string, mergedAt = "1970-01-12T13:00:00Z"): GhMergedPull => ({ number, title: `pr ${number}`, html_url: "", body, user: null, merged_at: mergedAt, merge_commit_sha: `m${number}` });
const co = (version: string | null, modified = false): Checkout => ({ handle: "a", game: "Derelict", version, modified });

describe("FixVerifier", () => {
  it("tracks a merged fix until it runs on every machine; with no live check that verifies it", async () => {
    const r = rig({ pulls: [pull(50, "Fixes #40")] });
    r.setCheckouts([co("new1"), co("old1")]);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ issue: 40, pr: 50, status: "deploying", liveKey: null });
    r.setCheckouts([co("new1"), { ...co("new2"), handle: "b" }]);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
    expect(r.calls).toContain("label #40 verified");
  });
  it("never counts a hand-edited or versionless checkout as deployed", async () => {
    const r = rig({ pulls: [pull(50, "Fixes #40")] });
    r.setCheckouts([co("new1"), co("new1", true)]);
    await r.v.check();
    r.setCheckouts([co("new1"), co(null)]);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("deploying");
  });
  it("with a live check: watches, then verifies after WATCH_SEC quiet", async () => {
    const r = rig({ pulls: [pull(51, "Fixes #41")], issueBody: "Live check: tm-quiet" });
    r.setCheckouts([co("new1")]);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ status: "watching", liveKey: "tm-quiet", deployedAt: r.now });
    r.setReasons([{ level: "amber", key: "machine-down:b", text: "b is down" }]);
    r.at(r.now + WATCH_SEC - 1);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.at(r.now + 2);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
  });
  it("reopens a fix whose live check fires after it reached every machine, and goes red", async () => {
    const r = rig({ pulls: [pull(52, "Closes #42\nLive check: tm-quiet")] });
    r.setCheckouts([co("new1")]);
    await r.v.check();
    r.setReasons([{ level: "amber", key: "tm-quiet:derelict", text: "tkneeland is not ticking as triagemaster" }]);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("failed");
    expect(r.calls).toEqual(expect.arrayContaining(["reopen #42", "label #42 fix-failed"]));
    expect(r.posts[0]).toContain("did not work");
    expect(r.v.reasons()).toEqual([expect.objectContaining({ level: "red", key: "fix-failed:42" })]);
  });
  it("a fix still not on every machine after DEPLOY_AMBER_SEC is amber", async () => {
    const r = rig({ pulls: [pull(53, "Fixes #43", new Date(1_000_000 * 1000).toISOString())] });
    r.setCheckouts([co("old1")]);
    await r.v.check();
    expect(r.v.reasons()).toEqual([]);
    r.at(r.now + DEPLOY_AMBER_SEC);
    expect(r.v.reasons()).toEqual([expect.objectContaining({ level: "amber", key: "fix-undeployed:43" })]);
  });
  it("a later merge for the same issue starts it again; the same merge is not re-read", async () => {
    const pulls = [pull(54, "Fixes #44", "1970-01-12T13:00:00Z")];
    const r = rig({ pulls });
    r.setCheckouts([co("new1")]);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
    r.at(r.now + 700);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
    pulls.unshift(pull(60, "Fixes #44", "1970-01-12T14:00:00Z"));
    r.setCheckouts([co("old1")]);
    r.at(r.now + 700);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ issue: 44, pr: 60, status: "deploying" });
  });
});
