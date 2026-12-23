import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { GhComment, GhMergedPull } from "../src/server/github.js";
import { ANSWER_EVERY_SEC, ASKED_AMBER_SEC, type CheckResult, DEPLOY_AMBER_SEC, FixVerifier, HIT_PERSIST_SEC, HUB_DEPLOY_SEC, MACHINE_FRESH_SEC, PULL_EVERY_SEC, WATCH_GRACE_SEC, WATCH_SEC, answerOf, closedBy, liveKeyOf } from "../src/server/verify.js";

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
interface RigIssue { number: number; title: string; body: string | null; state: "open" | "closed"; labels: { name: string }[]; assignees: { login: string }[]; author_association?: string; pull_request?: object }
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
  // the tickets on GitHub: a fix's own ticket appears, closed by its merge, when first read; #900 and up are the hub's questions
  const issues = new Map<number, RigIssue>();
  const comments = new Map<number, GhComment[]>();
  const at = (n: number): RigIssue => {
    if (!issues.has(n)) issues.set(n, { number: n, title: `issue ${n}`, body: opts.issueBody ?? null, state: "closed", labels: [{ name: "ready-for-agent" }], assignees: [] });
    return issues.get(n)!;
  };
  const failing = new Set<string>();
  const may = (call: string) => { if (failing.has(call)) throw new Error("502"); };
  // releases "new*" contain every merge; any other release contains none
  const v = new FixVerifier({
    db,
    hiveRepo: () => REPO,
    github: {
      mergedPulls: async () => { if (pullsFail) throw new Error("403"); return opts.pulls ?? []; },
      pullFiles: async () => opts.files ?? ["template/tools/agents/hive-watchdog.sh"],
      issue: async (_r, n) => { if (issueFails) throw new Error("502"); return issues.has(n) || n < 900 ? structuredClone(at(n)) : null; },
      openIssues: async () => [...issues.values()].filter((i) => i.state === "open"),
      issueComments: async (_r, n) => comments.get(n) ?? [],
      createIssue: async (_r, title, body, labels) => {
        may("create");
        const number = 900 + [...issues.keys()].filter((n) => n >= 900).length;
        issues.set(number, { number, title, body, state: "open", labels: labels.map((name) => ({ name })), assignees: [], author_association: "COLLABORATOR" });
        may("created");
        return { number };
      },
      compare: async (_r, _base, head) => (head.startsWith("new") ? "ahead" : "behind"),
      comment: async (_r, n, body) => { may("comment"); calls.push(`comment #${n}: ${body}`); comments.set(n, [...(comments.get(n) ?? []), { body, user: { login: "hub" }, author_association: "COLLABORATOR" }]); },
      addLabel: async (_r, n, name) => { may("label"); calls.push(`label #${n} ${name}`); at(n).labels.push({ name }); },
      setLabels: async (_r, n, labels) => { at(n).labels = labels.map((name) => ({ name })); },
      unassign: async (_r, n, logins) => { at(n).assignees = at(n).assignees.filter((a) => !logins.includes(a.login)); },
      reopen: async (_r, n) => { calls.push(`reopen #${n}`); at(n).state = "open"; },
      close: async (_r, n) => { calls.push(`close #${n}`); at(n).state = "closed"; },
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
    failing, issues, ticket: at,
    labels: (n: number) => at(n).labels.map((l) => l.name),
    /** comment on a question, then let the hub read it */
    answer: async (n: number, body: string, author_association = "MEMBER") => {
      comments.set(n, [...(comments.get(n) ?? []), { body, user: { login: "tm" }, author_association }]);
      now += ANSWER_EVERY_SEC;
      await v.check();
    },
  };
}
const pull = (number: number, body: string, mergedAt = START + 60, base = "main"): GhMergedPull => ({
  number, title: `pr ${number}`, html_url: "", body, user: null, merged_at: iso(mergedAt), merge_commit_sha: `m${number}`, base: { ref: base, repo: { default_branch: "main" } },
});
const mach = (machineId: string, release: string, stale = false): RigMachine => ({ machineId, release, stale });
const chk = (machineId: string, id: string, status: CheckResult["status"], detail = "still broken", scope = "machine"): CheckResult => ({ machineId, id, scope, status, detail });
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
  it("an UNKNOWN must last HIT_PERSIST_SEC to be asked about; a passing blip resets it; checks on a stale machine never count", async () => {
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
    expect(r.v.list()[0].status).toBe("asked");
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

describe("answerOf", () => {
  it("reads the answer from the first line, whatever its markup; a reason is required for another cause", () => {
    expect(answerOf("Same cause")).toEqual({ same: true });
    expect(answerOf("**Same cause.** The job died the same way.")).toEqual({ same: true });
    expect(answerOf("`Another cause: GitHub had no macOS runner`")).toEqual({ same: false, reason: "GitHub had no macOS runner" });
    expect(answerOf("Another cause:\n\nthe old system really runs there")).toEqual({ same: false, reason: "the old system really runs there" });
    expect(answerOf("Another cause")).toBeNull();
    expect(answerOf("[TRIAGE] TM (agage-JG): Another cause: no runner")).toEqual({ same: false, reason: "no runner" });
    expect(answerOf("[TRIAGE] Another cause: no runner")).toEqual({ same: false, reason: "no runner" });
    expect(answerOf("[TRIAGE] TM (agage-JG): same cause")).toEqual({ same: true });
  });
  it("reads no answer from a question or from talk about the answers", () => {
    for (const t of ["Same cause?", "same cause or another cause?", "Another cause?", "Is it the same cause", "I think same cause", "", null,
      "Another cause is unlikely: this is the same", "Same cause: no, this is the runner", "Same cause as #651, so another cause than this fix", "> - `Same cause`: the hub reopens the ticket"]) expect(answerOf(t)).toBeNull();
  });
});

describe("a live check that fails again (#668)", () => {
  const RUNNER = "main is red at 9effd14, and the re-run failed too";
  /** a deployed fix for ticket #45 (PR #55), claimed by a member, whose check failed again after the grace */
  async function failedAgain(id: string, detail: string) {
    const r = rig({ pulls: [pull(55, `Closes #45\nLive check: ${id}`)] });
    Object.assign(r.ticket(45), { labels: [{ name: "ready-for-agent" }, { name: "claimed-by-human" }], assignees: [{ login: "member" }] });
    r.setMachines([mach("m1", "new1")]);
    await track(r);
    const deployed = r.now;
    r.setChecks([chk("m1", id, "FAIL", detail)]);
    r.at(deployed + WATCH_GRACE_SEC);
    await r.v.check();
    return Object.assign(r, { deployed });
  }

  it("asks the triagemaster with the failure text; the ticket stays closed and nothing says the fix failed", async () => {
    const r = await failedAgain("P06", RUNNER);
    expect(r.v.list()[0]).toMatchObject({ status: "asked", question: 900 });
    expect(r.issues.get(900)).toMatchObject({ state: "open", labels: [{ name: "needs-triage" }, { name: "high" }] });
    expect(r.issues.get(900)!.body).toContain(RUNNER);
    expect(r.ticket(45).state).toBe("closed");
    expect(r.labels(45)).not.toContain("fix-failed");
    expect(r.v.reasons()).toEqual([]);
    expect(r.posts).toEqual([]);
  });

  it("#651, another cause: the ticket stays closed with the reason on it, the same failure is not asked about again, and the watch ends once the check passes", async () => {
    const r = await failedAgain("P06", RUNNER);
    await r.answer(900, "Another cause: GitHub had no macOS runner the second time either");
    expect(r.v.list()[0]).toMatchObject({ status: "watching", question: null });
    expect(r.issues.get(900)!.state).toBe("closed");
    expect(r.ticket(45).state).toBe("closed");
    expect(r.calls.filter((c) => c.startsWith("comment #45"))).toEqual([expect.stringContaining("GitHub had no macOS runner the second time either")]);
    r.at(r.deployed + WATCH_SEC); // still failing for that cause: neither asked about again nor verified
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    expect(r.issues.has(901)).toBe(false);
    r.setChecks([chk("m1", "P06", "PASS", "")]);
    await r.v.check();
    r.at(r.now + WATCH_SEC - 1); // the quiet time starts at the pass, not at the deploy
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.at(r.now + 1);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
    expect(r.labels(45)).not.toContain("fix-failed");
  });

  it("#617, a failure the ticket says must still be found: excused while only its numbers change; a different one, or the same after a pass, is a new question", async () => {
    const r = await failedAgain("M03", "the old system runs from C:/Users/x/code/derelict (pid 412)");
    await r.answer(900, "Another cause: the old system really runs there");
    r.setChecks([chk("m1", "M03", "FAIL", "the old system runs from C:/Users/x/code/derelict (pid 977)")]);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.setChecks([chk("m1", "M03", "FAIL", "the old system runs from /tmp/copy (pid 977)")]);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ status: "asked", question: 901 });
    await r.answer(901, "Another cause: a second checkout");
    r.setChecks([chk("m1", "M03", "PASS", "")]);
    await r.v.check();
    r.setChecks([chk("m1", "M03", "FAIL", "the old system runs from C:/Users/x/code/derelict (pid 5)")]);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ status: "asked", question: 902 });
  });

  it("a true repeat: reopened as fix-failed, free of the member's claim, and red", async () => {
    const r = await failedAgain("H02", "still broken");
    await r.answer(900, "Same cause");
    expect(r.v.list()[0].status).toBe("failed");
    expect(r.ticket(45)).toMatchObject({ state: "open", assignees: [] });
    expect(r.labels(45).sort()).toEqual(["fix-failed", "ready-for-agent"]);
    expect(r.issues.get(900)!.state).toBe("closed");
    expect(r.posts[0]).toContain("did not work");
    expect(r.v.reasons()).toEqual([expect.objectContaining({ level: "red", key: "fix-failed:45" })]);
  });

  it("an unanswered question is raised again and never verified, even once the check passes; an outsider's comment is no answer", async () => {
    const r = await failedAgain("H02", "still broken");
    r.setChecks([chk("m1", "H02", "PASS", "")]);
    r.at(r.deployed + WATCH_SEC + ASKED_AMBER_SEC);
    Object.assign(r.issues.get(900)!, { state: "closed", labels: [] });
    await r.answer(900, "Another cause: trust me", "NONE");
    expect(r.v.list()[0].status).toBe("asked");
    expect(r.issues.get(900)).toMatchObject({ state: "open", labels: [{ name: "needs-triage" }] });
    expect(r.v.reasons()).toEqual([expect.objectContaining({ level: "amber", key: "fix-question:45" })]);
    expect(r.v.reasons()[0].text).not.toContain("did not work");
  });

  it("a project's failure is one failure however many machines report it, and however late: one question", async () => {
    const r = rig({ pulls: [pull(55, "Closes #45\nLive check: P06")] });
    r.setMachines([mach("m1", "new1"), mach("m2", "new1")]);
    await track(r);
    const p06 = (m1: "PASS" | "FAIL", m2: "PASS" | "FAIL") => r.setChecks([chk("m1", "P06", m1, m1 === "FAIL" ? RUNNER : "", "project:x"), chk("m2", "P06", m2, m2 === "FAIL" ? RUNNER : "", "project:x")]);
    p06("FAIL", "PASS");
    r.at(r.now + WATCH_GRACE_SEC);
    await r.v.check();
    p06("FAIL", "FAIL");
    await r.answer(900, "Another cause: no runner");
    for (const [a, b] of [["FAIL", "FAIL"], ["PASS", "FAIL"], ["PASS", "PASS"]] as const) {
      p06(a, b);
      r.at(r.now + 60);
      await r.v.check();
      expect(r.v.list()[0].status).toBe("watching");
    }
    expect(r.issues.has(901)).toBe(false);
    p06("FAIL", "PASS"); // it passed everywhere in between: a new failure
    await r.v.check();
    expect(r.issues.has(901)).toBe(true);
  });

  it("a check that reports each machine under a wider scope is one failure per machine: a second machine's is asked about (M05)", async () => {
    const r = rig({ pulls: [pull(55, "Closes #45\nLive check: M05")] });
    r.setMachines([mach("m1", "new1"), mach("m2", "new1")]);
    await track(r);
    const m05 = (id: string, version: number) => chk(id, "M05", "FAIL", `this machine runs v${version}: the upgrade was switched but the daemon has not restarted`, "hive:h");
    r.setChecks([m05("m1", 34)]);
    r.at(r.now + WATCH_GRACE_SEC);
    await r.v.check();
    await r.answer(900, "Another cause: m1's disk is full");
    r.setChecks([m05("m1", 34), m05("m2", 35)]);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ status: "asked", question: 901 });
    expect(r.issues.get(901)!.body).toContain("m2 reports M05");
    expect(r.issues.get(901)!.body).not.toContain("m1 reports M05");
  });

  it("a check that sends a row only while it fails has passed once a fresh report is without it (D06)", async () => {
    const r = await failedAgain("D06", "could not download v35");
    await r.answer(900, "Another cause: GitHub was down");
    const cleared = r.now;
    r.setChecks([]);
    await r.v.check();
    r.at(cleared + WATCH_SEC - 1);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.setChecks([chk("m1", "D06", "FAIL", "could not download v36")]);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ status: "asked", question: 901 });
    await r.answer(901, "Another cause: GitHub was down again");
    r.setChecks([]);
    await r.v.check();
    r.at(r.now + WATCH_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
  });

  it("a long ticket title still makes a question GitHub takes (at most 256 characters)", async () => {
    const r = await failedAgain("H02", "still broken");
    expect(r.issues.get(900)!.title.length).toBeLessThan(256);
    const long = rig({ pulls: [{ ...pull(55, "Closes #45\nLive check: H02"), title: "t".repeat(250) }] });
    long.ticket(45).title = "t".repeat(250);
    long.setMachines([mach("m1", "new1")]);
    await track(long);
    long.setChecks([chk("m1", "H02", "FAIL")]);
    long.at(long.now + WATCH_GRACE_SEC);
    await long.v.check();
    expect(long.issues.get(900)!.title).toContain("ttt…");
    expect(long.issues.get(900)!.title.length).toBeLessThanOrEqual(256);
  });

  it("the same words about another ticket are another failure", async () => {
    const r = await failedAgain("P07", "review-passed for over 2 h: #12");
    await r.answer(900, "Another cause: #12 waits on a person");
    r.setChecks([chk("m1", "P07", "FAIL", "review-passed for over 3 h: #12")]);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.setChecks([chk("m1", "P07", "FAIL", "review-passed for over 2 h: #13")]);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ status: "asked", question: 901 });
  });

  it("a machine that goes quiet while its failure is excused does not verify the fix; one gone for good does not hold it forever", async () => {
    const r = await failedAgain("H02", "still broken");
    r.setMachines([mach("m1", "new1"), mach("m2", "new1")]);
    await r.answer(900, "Another cause: a full disk");
    r.setMachines([mach("m1", "new1", true), mach("m2", "new1")]);
    const gone = r.now;
    r.at(gone + WATCH_SEC - 1);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.at(gone + WATCH_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("watching");
    r.at(gone + 2 * WATCH_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("verified");
  });

  it("never takes up a question someone outside planted, nor a pull request", async () => {
    const r = rig({ pulls: [pull(55, "Closes #45\nLive check: H02")] });
    r.setMachines([mach("m1", "new1")]);
    await track(r);
    const asks = r.now + WATCH_GRACE_SEC;
    const planted = { title: "x", body: `<!-- hive-fix-check 45/55/${asks} -->`, state: "open" as const, labels: [], assignees: [] };
    r.issues.set(500, { ...planted, number: 500, author_association: "NONE" });
    r.issues.set(501, { ...planted, number: 501, author_association: "MEMBER", pull_request: {} });
    r.setChecks([chk("m1", "H02", "FAIL")]);
    r.at(asks);
    await r.v.check();
    expect(r.issues.get(900)!.body).toContain(planted.body); // the mark the planted ones guessed right
    expect(r.v.list()[0].question).toBe(900);
  });

  it("a question whose creation landed unseen is still asked when the check has passed since", async () => {
    const r = rig({ pulls: [pull(55, "Closes #45\nLive check: H02")] });
    r.setMachines([mach("m1", "new1")]);
    await track(r);
    r.setChecks([chk("m1", "H02", "FAIL")]);
    r.at(r.now + WATCH_GRACE_SEC);
    r.failing.add("created");
    await r.v.check();
    r.failing.clear();
    r.setChecks([chk("m1", "H02", "PASS", "")]);
    r.at(r.now + WATCH_SEC);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ status: "asked", question: 900 });
    expect(r.issues.has(901)).toBe(false);
  });

  it("says once that it could not read an answer", async () => {
    const r = await failedAgain("H02", "still broken");
    await r.answer(900, "Same cause: no, this is the runner");
    const notes = () => r.calls.filter((c) => c.startsWith("comment #900"));
    expect(notes()).toEqual([expect.stringContaining("could not read")]);
    r.at(r.now + ANSWER_EVERY_SEC);
    await r.v.check();
    expect(notes()).toHaveLength(1);
    expect(r.v.list()[0].status).toBe("asked");
  });

  it("the quiet clock's `ready-for-human` goes with the claim", async () => {
    const r = await failedAgain("H02", "still broken");
    r.ticket(45).labels.push({ name: "ready-for-human" });
    await r.answer(900, "Same cause");
    expect(r.labels(45).sort()).toEqual(["fix-failed", "ready-for-agent"]);
  });

  it("a deleted question is asked again while the check fails", async () => {
    const r = await failedAgain("H02", "still broken");
    r.issues.delete(900);
    r.at(r.now + ANSWER_EVERY_SEC);
    await r.v.check();
    await r.v.check();
    expect(r.v.list()[0].status).toBe("asked");
    expect(r.issues.get(900)!.state).toBe("open");
  });

  it("GitHub errors: a question that landed is not asked twice, and an answer half acted on is finished later", async () => {
    const r = rig({ pulls: [pull(55, "Closes #45\nLive check: H02")] });
    r.setMachines([mach("m1", "new1")]);
    await track(r);
    r.setChecks([chk("m1", "H02", "FAIL")]);
    r.at(r.now + WATCH_GRACE_SEC);
    r.failing.add("created");
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ status: "asked", question: null });
    r.failing.clear();
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ status: "asked", question: 900 });
    expect(r.issues.has(901)).toBe(false);
    r.failing.add("label");
    await r.answer(900, "Same cause");
    expect(r.v.list()[0].status).toBe("asked");
    r.failing.clear();
    r.at(r.now + ANSWER_EVERY_SEC);
    await r.v.check();
    expect(r.v.list()[0].status).toBe("failed");
    expect(r.labels(45)).toContain("fix-failed");
  });

  it("a newer fix for the ticket closes the question about the older one", async () => {
    const pulls = [pull(55, "Closes #45\nLive check: H02")];
    const r = rig({ pulls });
    r.setMachines([mach("m1", "new1")]);
    await track(r);
    r.setChecks([chk("m1", "H02", "FAIL")]);
    r.at(r.now + WATCH_GRACE_SEC);
    await r.v.check();
    pulls.unshift(pull(56, "Closes #45\nLive check: H02", r.now));
    r.setMachines([mach("m1", "old1")]);
    r.at(r.now + PULL_EVERY_SEC);
    await r.v.check();
    expect(r.issues.get(900)!.state).toBe("closed");
    expect(r.v.list()[0]).toMatchObject({ pr: 56, status: "deploying", question: null });
  });

  it("a database from before the questions keeps its fixes", async () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE fix_verify (repo TEXT NOT NULL, issue INTEGER NOT NULL, pr INTEGER NOT NULL, merge_sha TEXT NOT NULL, merged_at INTEGER NOT NULL,
      title TEXT NOT NULL, live_key TEXT, machine_code INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, deployed_at INTEGER, done_at INTEGER, PRIMARY KEY (repo, issue))`);
    db.prepare("INSERT INTO fix_verify VALUES (?, 45, 55, 'm55', ?, 't', 'h02', 1, 'watching', ?, NULL)").run(REPO, START, START);
    const r = rig({ db });
    r.setMachines([mach("m1", "new1")]);
    r.setChecks([chk("m1", "H02", "FAIL")]);
    r.at(START + WATCH_GRACE_SEC);
    await r.v.check();
    expect(r.v.list()[0]).toMatchObject({ issue: 45, status: "asked", question: 900 });
  });
});
