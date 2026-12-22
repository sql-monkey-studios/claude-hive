import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { GhComment, GhIssue, GhMergedPull } from "../src/server/github.js";
import { CLOSE_EVERY_SEC, ClosureWatcher, ESCALATE_SEC, VERIFYING_QUESTION } from "../src/server/verifying.js";
import { HUB_RAISED_MARK, blockOf, isHubRaised } from "../src/shared/core/settled.js";
import { type CheckResult, HUB_DEPLOY_SEC, WATCH_SEC, isMachineCode } from "../src/server/verify.js";

const REPO = "o/claude-hive";
const START = 2_000_000;
const iso = (t: number) => new Date(t * 1000).toISOString();
const gh = (n: number, labels: string[], extra: Partial<GhIssue> = {}): GhIssue => ({
  number: n, title: `t${n}`, html_url: "", body: null, labels: labels.map((name) => ({ name })), assignees: [], user: null, state: "open", ...extra,
});
const pull = (number: number, body: string, mergedAt = START - 3600): GhMergedPull => ({
  number, title: `pr ${number}`, html_url: "", body, user: null, merged_at: iso(mergedAt), merge_commit_sha: `m${number}`, base: { ref: "main", repo: { default_branch: "main" } },
});
const chk = (machineId: string, id: string, status: CheckResult["status"]): CheckResult => ({ machineId, id, scope: "machine", status, detail: "" });
type Mach = { machineId: string; release: string };

function rig(opts: { issues?: GhIssue[]; pulls?: GhMergedPull[]; files?: string[]; comments?: GhComment[]; epics?: GhIssue[]; subs?: Record<number, GhIssue[]> } = {}) {
  let now = START;
  const calls: string[] = [];
  const bodies: string[] = [];
  let machines: Mach[] = [{ machineId: "m1", release: "new1" }];
  let checks: CheckResult[] = [];
  const w = new ClosureWatcher({
    db: new Database(":memory:"),
    hiveRepo: () => REPO,
    github: {
      openIssues: async () => opts.issues ?? [],
      issueComments: async () => opts.comments ?? [],
      mergedPulls: async () => opts.pulls ?? [],
      pullFiles: async () => opts.files ?? ["core/src/wake.ts"],
      // releases "new*" contain every merge
      compare: async (_r, _b, head) => (head.startsWith("new") ? "ahead" : "behind"),
      epics: async () => opts.epics ?? [],
      subIssues: async (_r, n) => opts.subs?.[n] ?? [],
      comment: async (_r, n, body) => void (calls.push(`comment #${n}`), bodies.push(body)),
      addLabel: async (_r, n, name) => void calls.push(`label #${n} ${name}`),
      setLabels: async (_r, n, labels) => void calls.push(`labels #${n} ${labels.join(",")}`),
      close: async (_r, n) => void calls.push(`close #${n}`),
    },
    machines: () => machines.map((m) => ({ ...m, reportedAt: now })),
    checks: () => checks,
    now: () => now,
  });
  return {
    w, calls, bodies,
    at: (t: number) => { now = t; },
    get now() { return now; },
    setMachines: (m: Mach[]) => { machines = m; },
    setChecks: (c: CheckResult[]) => { checks = c; },
    /** the next run, past the throttle */
    run: async () => { now += CLOSE_EVERY_SEC; await w.check(); },
  };
}

describe("isMachineCode", () => {
  it("counts core/ and template/ (not their tests); the hub and docs are not machine code", () => {
    expect(isMachineCode(["core/src/wake.ts"])).toBe(true);
    expect(isMachineCode(["hub/src/x.ts", "core/plugin/rules/hive.md"])).toBe(true);
    expect(isMachineCode(["template/tools/agents/x.sh"])).toBe(true);
    expect(isMachineCode(["hub/src/x.ts", "docs/a.md"])).toBe(false);
    expect(isMachineCode(["core/test/wake.test.ts"])).toBe(false);
  });
});

describe("ClosureWatcher: verifying tickets", () => {
  it("with no live check, closes once every machine runs a release containing the last merged PR, with the evidence", async () => {
    const r = rig({ issues: [gh(7, ["verifying"])], pulls: [pull(70, "Refs #7"), pull(71, "Refs #7 again", START - 1800)] });
    r.setMachines([{ machineId: "m1", release: "new1" }, { machineId: "m2", release: "old1" }]);
    await r.run();
    expect(r.calls).toEqual([]);
    expect(r.w.waiting.get(7)).toContain("m2 runs old1");
    r.setMachines([{ machineId: "m1", release: "new1" }, { machineId: "m2", release: "dev@new2" }]);
    await r.run();
    expect(r.calls).toEqual(["comment #7", "close #7", "label #7 verified"]);
    expect(r.bodies[0]).toContain("PR #71");
    expect(r.bodies[0]).toContain("2 reporting new1, dev@new2");
  });

  it("a core/ PR waits for the machines' release, not the hub redeploy; a hub-only PR closes after the redeploy", async () => {
    const core = rig({ issues: [gh(7, ["verifying"])], pulls: [pull(70, "Refs #7", START - 3 * HUB_DEPLOY_SEC)] });
    core.setMachines([{ machineId: "m1", release: "old1" }]);
    await core.run();
    expect(core.calls).toEqual([]);
    const hub = rig({ issues: [gh(7, ["verifying"])], pulls: [pull(70, "Refs #7", START - 3 * HUB_DEPLOY_SEC)], files: ["hub/src/a.ts"] });
    hub.setMachines([{ machineId: "m1", release: "old1" }]);
    await hub.run();
    expect(hub.calls).toContain("close #7");
    const fresh = rig({ issues: [gh(7, ["verifying"])], pulls: [pull(70, "Refs #7", START)], files: ["hub/src/a.ts"] });
    await fresh.run();
    expect(fresh.calls).toEqual([]);
    expect(fresh.w.waiting.get(7)).toContain("redeploying");
  });

  it("with a live check (in a comment too): closes only after it passed on every machine for WATCH_SEC", async () => {
    const r = rig({ issues: [gh(8, ["verifying"])], pulls: [pull(80, "Refs #8")], comments: [{ body: "Live check: H02", user: null }] });
    r.setMachines([{ machineId: "m1", release: "new1" }, { machineId: "m2", release: "new1" }]);
    r.setChecks([chk("m1", "H02", "PASS"), chk("m2", "H02", "PASS")]);
    await r.run();
    const quietFrom = r.now;
    r.at(quietFrom + WATCH_SEC - 1);
    await r.w.check();
    expect(r.calls).toEqual([]);
    r.at(quietFrom + WATCH_SEC + CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls).toContain("close #8");
    expect(r.bodies[0]).toContain("`h02` has passed on m1, m2");
  });

  it("a failing check keeps it open and restarts the quiet time (never fix-failed)", async () => {
    const r = rig({ issues: [gh(8, ["verifying"], { body: "Live check: H02" })], pulls: [pull(80, "Refs #8")] });
    r.setChecks([chk("m1", "H02", "PASS")]);
    await r.run();
    const first = r.now;
    r.at(first + WATCH_SEC - CLOSE_EVERY_SEC);
    r.setChecks([chk("m1", "H02", "FAIL")]);
    await r.w.check();
    expect(r.w.waiting.get(8)).toContain("not passing");
    r.setChecks([chk("m1", "H02", "PASS")]);
    r.at(first + WATCH_SEC + CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls).toEqual([]); // the break restarted the clock
    r.at(first + 2 * WATCH_SEC + 2 * CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls).toContain("close #8");
    expect(r.calls.some((c) => c.includes("fix-failed"))).toBe(false);
  });

  it("hands a ticket the hub cannot judge to a person after ESCALATE_SEC: a decision block, ready-for-human, no longer verifying", async () => {
    const r = rig({ issues: [gh(9, ["ready-for-agent", "verifying", "high"])], pulls: [] });
    await r.run();
    expect(r.calls).toEqual([]);
    r.at(START + ESCALATE_SEC + CLOSE_EVERY_SEC * 2);
    await r.w.check();
    expect(r.calls).toEqual(["comment #9", "labels #9 high,ready-for-human"]);
    expect(r.bodies[0]).toContain("<!-- hive-decision -->");
    expect(r.bodies[0]).toContain("**Question:**");
    // the marker directly under the decision marker lets the recorder skip it (#565)
    expect(r.bodies[0]!.split("\n").slice(0, 2)).toEqual(["<!-- hive-decision -->", HUB_RAISED_MARK]);
    expect(blockOf(r.bodies[0]!)?.question).toBe(VERIFYING_QUESTION("t9"));
    // #595: the block names the ticket, it does not number it
    expect(Object.values(blockOf(r.bodies[0]!)!).flat().join(" ")).not.toContain("#9");
    expect(isHubRaised(r.bodies[0]!)).toBe(true);
    expect(r.bodies[0]).toContain("**Recommended:**");
    expect(r.bodies[0]).toContain("no merged PR");
  });

  it("escalates a ticket whose live check no machine reports, and one whose check has failed for ESCALATE_SEC", async () => {
    const none = rig({ issues: [gh(8, ["verifying"], { body: "Live check: nope" })], pulls: [pull(80, "Refs #8")] });
    await none.run();
    none.at(START + ESCALATE_SEC + CLOSE_EVERY_SEC * 2);
    await none.w.check();
    expect(none.bodies[0]).toContain("no machine reports its live check `nope`");
    const bad = rig({ issues: [gh(8, ["verifying"], { body: "Live check: H02" })], pulls: [pull(80, "Refs #8")] });
    bad.setChecks([chk("m1", "H02", "FAIL")]);
    await bad.run();
    expect(bad.calls).toEqual([]);
    bad.at(START + ESCALATE_SEC + CLOSE_EVERY_SEC * 2);
    await bad.w.check();
    expect(bad.calls).toEqual(["comment #8", "labels #8 ready-for-human"]);
  });

  it("leaves tickets that are not verifying, or were reopened as fix-failed, alone", async () => {
    const r = rig({ issues: [gh(1, ["ready-for-agent"]), gh(2, ["verifying", "fix-failed"])], pulls: [pull(10, "Refs #1 #2")] });
    await r.run();
    expect(r.calls).toEqual([]);
  });

  it("matches the PR by whole issue number, not a prefix", async () => {
    const r = rig({ issues: [gh(7, ["verifying"])], pulls: [pull(70, "Refs #70 and #77 and org/repo#7")] });
    await r.run();
    expect(r.calls).toEqual([]);
    expect(r.w.waiting.get(7)).toContain("no merged PR");
  });

  it("is throttled, and one ticket the hub cannot judge does not stop the next", async () => {
    const r = rig({ issues: [gh(7, ["verifying"]), gh(8, ["verifying"])], pulls: [pull(80, "Refs #8")] });
    await r.w.check();
    await r.w.check(); // within CLOSE_EVERY_SEC of the last run: nothing happens, #8 is not closed twice
    expect(r.calls).toEqual(["comment #8", "close #8", "label #8 verified"]);
  });
});

describe("ClosureWatcher: epics", () => {
  it("closes an epic once every sub-issue is closed, with a comment; leaves one with an open child, none, or already closed", async () => {
    const closed = (n: number) => gh(n, [], { state: "closed" });
    const r = rig({
      epics: [gh(1, ["epic"]), gh(2, ["epic"]), gh(3, ["epic"]), gh(4, ["epic"], { state: "closed" })],
      subs: { 1: [closed(11), closed(12)], 2: [closed(21), gh(22, [])], 4: [closed(41)] },
    });
    await r.run();
    expect(r.calls).toEqual(["comment #1", "close #1"]);
    expect(r.bodies[0]).toContain("#11, #12");
  });
});
