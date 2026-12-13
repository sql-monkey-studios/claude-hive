import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { GhMergedPull } from "../src/server/github.js";
import { type CheckResult, DEPLOY_AMBER_SEC, FixVerifier, HIT_PERSIST_SEC, HUB_DEPLOY_SEC, MACHINE_FRESH_SEC, PULL_EVERY_SEC, WATCH_GRACE_SEC, WATCH_SEC, closedBy, liveKeyOf } from "../src/server/verify.js";

describe("closedBy / liveKeyOf", () => {
  it("reads closing keywords, once per issue", () => {
    expect(closedBy("Fixes #12, closes #13 and resolved #12. Refs #14")).toEqual([12, 13]);
    expect(closedBy("fix: #7")).toEqual([7]);
    expect(closedBy(null)).toEqual([]);
  });
  it("reads a Live check line (a check id, lower-cased) from the PR first, then the issue", () => {
    expect(liveKeyOf("Fixes #1\n\nLive check: `H02`", "Live check: D06")).toBe("h02");
    expect(liveKeyOf("Fixes #1", "- Live check: d06")).toBe("d06");
    expect(liveKeyOf("no line", null)).toBeNull();
  });
  it("reads `Live check: none` as no live check, not a check named none", () => {
    expect(liveKeyOf("Live check: none (verified when the next `verifying` ticket closes without a human)")).toBeNull();
    expect(liveKeyOf("Live check: `None`", "Live check: d06")).toBeNull();
    expect(liveKeyOf("- Live check: n/a")).toBeNull();
    expect(liveKeyOf("Live check: nonesuch")).toBe("nonesuch");
  });
});

const REPO = "o/claude-hive";
const START = 1_000_000;
const iso = (t: number) => new Date(t * 1000).toISOString();
interface RigMachine { machineId: string; release: string; stale: boolean }
function rig(opts: { pulls?: GhMergedPull[]; issueBody?: string | null; files?: string[]; db?: Database.Database } = {}) {
  let now = START;
  const calls: string[] = [];
  const posts: string[] = [];
  let machines: RigMachine[] = [];
  let checks: CheckResult[] = [];
  let issueFails = false;
  let pullsFail = false;
  const db = opts.db ?? new Database(":memory:");
  // releases "new*" contain every merge; any other release contains none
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
    // every report is stamped with the current time, unless the machine is set stale
    machines: () => machines.map((m) => ({ machineId: m.machineId, release: m.release, reportedAt: m.stale ? now - MACHINE_FRESH_SEC - 1 : now })),
    checks: () => checks,
    post: (m) => void posts.push(m.text),
    tab: "hive",
    now: () => now,
  });
  return {
    v, db, calls, posts,
    at: (t: number) => { now = t; },
    get now() { return now; },
    setMachines: (m: RigMachine[]) => { machines = m; },
    setChecks: (c: CheckResult[]) => { checks = c; },
    failIssues: (b: boolean) => { issueFails = b; },
    failPulls: (b: boolean) => { pullsFail = b; },
  };
}
const pull = (number: number, body: string, mergedAt = START + 60, base = "main"): GhMergedPull => ({
  number, title: `pr ${number}`, html_url: "", body, user: null, merged_at: iso(mergedAt), merge_commit_sha: `m${number}`, base: { ref: base, repo: { default_branch: "main" } },
});
const mach = (machineId: string, release: string, stale = false): RigMachine => ({ machineId, release, stale });
const chk = (machineId: string, id: string, status: CheckResult["status"]): CheckResult => ({ machineId, id, scope: "machine", status, detail: "still broken" });
/** move past the merge and read it */
async function track(r: ReturnType<typeof rig>) {
  r.at(START + 120);
  await r.v.check();
}

describe("FixVerifier", () => {
  it("tracks a merged machine fix until every machine reports a release containing it; with no live check that verifies it", async () => {
    const r = rig({ pulls: [pull(50, "Fixes #40")] });
    r.setMachines([mach("m1", "new1"), mach("m2", "old1")]);
    await track(r);
    expect(r.v.list()[0]).toMatchObject({ issue: 40, pr: 50, status: "deploying", liveKey: null, machineCode: true });
    r.setMachines([mach("m1", "new1"), mach("m2", "dev@new2")]);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
    expect(r.calls).toContain("label #40 verified");
  });
  it("a machine with no release, or a checkout whose sha does not contain the merge, holds the deploy", async () => {
    const r = rig({ pulls: [pull(53, "Fixes #43")] });
    r.setMachines([mach("m1", "new1"), mach("m2", "")]);
    await track(r);
    expect(r.v.list()[0].status).toBe("deploying");
    r.at(START + 60 + DEPLOY_AMBER_SEC);
    await r.v.check();
    expect(r.v.reasons()).toEqual([expect.objectContaining({ level: "amber", key: "fix-undeployed:43" })]);
    expect(r.v.reasons()[0].text).toContain("m2 reports no release");
    r.setMachines([mach("m1", "new1"), mach("m2", "dev@old9")]);
    await r.v.check();
    expect(r.v.reasons()[0].text).toContain("m2 runs dev@old9");
  });
  it("a machine that stopped reporting neither holds nor passes the deploy; with none fresh, the deploy waits and says so", async () => {
    const r = rig({ pulls: [pull(59, "Fixes #49")] });
    r.setMachines([mach("m1", "new1"), mach("m2", "old1", true)]);
    await track(r);
    expect(r.v.list()[0].status).toBe("verified");
    const q = rig({ pulls: [pull(61, "Fixes #51")] });
    q.setMachines([mach("m1", "new1", true)]);
    await track(q);
    expect(q.v.list()[0].status).toBe("deploying");
    q.at(START + 60 + DEPLOY_AMBER_SEC);
    await q.v.check();
    expect(q.v.reasons()[0].text).toContain("no machine has a fresh report");
  });
  it("ignores merges from before its first start, and PRs merged into another branch", async () => {
    const r = rig({ pulls: [pull(50, "Fixes #40", START - 60), pull(51, "Fixes #41", START + 60, "feat/x")] });
    r.setMachines([mach("m1", "new1")]);
    await track(r);
    expect(r.v.list()).toEqual([]);
  });
  it("a hub-only fix runs once the hub has redeployed, whatever the machines run", async () => {
    const r = rig({ pulls: [pull(52, "Fixes #42")], files: ["hub/src/server/store.ts", "docs/x.md"] });
    r.setMachines([mach("m1", "old1")]);
    await track(r);
    expect(r.v.list()[0]).toMatchObject({ status: "deploying", machineCode: false });
    r.at(START + 60 + HUB_DEPLOY_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
  });
  it("with a live check: watches, ignores the failing check during the grace period, then verifies after WATCH_SEC quiet", async () => {
    const r = rig({ pulls: [pull(54, "Fixes #44")], issueBody: "Live check: H02" });
    r.setMachines([mach("m1", "new1")]);
    await track(r);
    const deployed = r.now;
    expect(r.v.list()[0]).toMatchObject({ status: "watching", liveKey: "h02", deployedAt: deployed });
    r.setChecks([chk("m1", "H02", "FAIL")]);
    r.at(deployed + WATCH_GRACE_SEC - 1);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.setChecks([]);
    r.at(deployed + WATCH_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
  });
  it("a FAIL of the live check after the grace fails the fix at once; the issue is reopened and goes red", async () => {
    const r = rig({ pulls: [pull(55, "Closes #45\nLive check: H02")] });
    r.setMachines([mach("m1", "new1")]);
    await track(r);
    const deployed = r.now;
    r.setChecks([chk("m1", "H02", "FAIL")]);
    r.at(deployed + WATCH_GRACE_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("failed");
    expect(r.calls).toEqual(expect.arrayContaining(["reopen #45", "label #45 fix-failed"]));
    expect(r.posts[0]).toContain("did not work");
    expect(r.v.reasons()).toEqual([expect.objectContaining({ level: "red", key: "fix-failed:45" })]);
  });
  it("an UNKNOWN must last HIT_PERSIST_SEC to fail; a passing blip resets it; checks on a stale machine never count", async () => {
    const r = rig({ pulls: [pull(56, "Closes #46\nLive check: H02")] });
    r.setMachines([mach("m1", "new1"), mach("m2", "new1", true)]);
    await track(r);
    const deployed = r.now;
    r.setChecks([chk("m1", "H02", "UNKNOWN"), chk("m2", "H02", "FAIL")]);
    r.at(deployed + WATCH_GRACE_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.setChecks([]);
    r.at(deployed + WATCH_GRACE_SEC + 60);
    await r.v.check();
    r.setChecks([chk("m1", "H02", "UNKNOWN")]);
    r.at(deployed + WATCH_GRACE_SEC + 120);
    await r.v.check();
    r.at(deployed + WATCH_GRACE_SEC + 120 + HIT_PERSIST_SEC - 1);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.at(deployed + WATCH_GRACE_SEC + 120 + HIT_PERSIST_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("failed");
  });
  it("a failed issue read writes nothing, so the next pull retries and keeps the issue's live check", async () => {
    const r = rig({ pulls: [pull(57, "Fixes #47")], issueBody: "Live check: D06" });
    r.failIssues(true);
    await track(r);
    expect(r.v.list()).toEqual([]);
    r.failIssues(false);
    r.at(r.now + 60);
    await r.v.check();
    expect(r.v.list()).toEqual([]); // retried only after PULL_EVERY_SEC
    r.at(r.now + PULL_EVERY_SEC);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ issue: 47, liveKey: "d06" });
  });
  it("a failing pull list does not stop tracked fixes from moving", async () => {
    const r = rig({ pulls: [pull(58, "Fixes #48")] });
    r.setMachines([mach("m1", "old1")]);
    await track(r);
    r.failPulls(true);
    r.setMachines([mach("m1", "new1")]);
    r.at(r.now + PULL_EVERY_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
  });
  it("a later merge for the same issue starts it again; the same merge is not re-read; the start time survives a restart", async () => {
    const pulls = [pull(60, "Fixes #49", START + 60)];
    const r = rig({ pulls });
    r.setMachines([mach("m1", "new1")]);
    await track(r);
    expect(r.v.list()[0].status).toBe("verified");
    r.at(r.now + PULL_EVERY_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
    pulls.unshift(pull(62, "Fixes #49", START + 900));
    r.setMachines([mach("m1", "old1")]);
    r.at(r.now + PULL_EVERY_SEC);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ issue: 49, pr: 62, status: "deploying" });
    // a restart later keeps the first start time: the same merges are still tracked, older ones still ignored
    const again = rig({ db: r.db, pulls: [pull(63, "Fixes #50", START + 1000)] });
    again.at(START + 5000);
    await again.v.check();
    expect(again.v.list().map((f) => f.issue).sort()).toEqual([49, 50]);
  });
});
