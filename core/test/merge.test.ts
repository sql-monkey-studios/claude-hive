import { describe, expect, it } from "vitest";
import { gatherFacts } from "../src/checks/gather.js";
import { runChecks } from "../src/checks/rules.js";
import type { HiveConfig, MachineConfig } from "../src/shared/config.js";
import { loadMachine } from "../src/config/load.js";
import { out } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { writeJson } from "../src/io/types.js";
import { branchIssue, judge, mergePass, passLogLine, SKIP_LOG_REPEAT_MS, mergerLauncher, readMergerState, NO_CHECKS_GRACE_MS, REVIEW_MARKER, type GateReads } from "../src/merge.js";
import { err, ok } from "../src/result.js";
import { supervise } from "../src/supervise.js";
import type { Pr } from "../src/tracker.js";
import { HIVE, P, PROJ, hiveFiles, world } from "./helpers.js";

const base: Pr = {
  number: 9,
  title: "t",
  author: "bob",
  isDraft: false,
  labels: ["review-passed"],
  createdAt: "2026-12-04T09:00:00Z",
  updatedAt: "2026-12-04T09:00:00Z",
  headRef: "fix/issue-12-thing",
  headSha: "aaaa1111",
  baseRef: "main",
  mergeable: "MERGEABLE",
  reviewDecision: null,
  checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
};
const pr = (o: Partial<Pr> = {}): Pr => ({ ...base, ...o });

function reads(o: Partial<{ [K in keyof GateReads]: Awaited<ReturnType<GateReads[K]>> }> = {}): GateReads & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    reviewPassed: async () => (calls.push("reviewPassed"), o.reviewPassed ?? ok({ at: "2026-12-04T10:00:00Z", by: "carol" })),
    headCommittedAt: async () => (calls.push("head"), o.headCommittedAt ?? ok("2026-12-04T09:30:00Z")),
    conflictRisk: async () => (calls.push("risk"), o.conflictRisk ?? ok(false)),
    findingsPosted: async () => (calls.push("findings"), o.findingsPosted ?? ok(false)),
  };
}
const PASSED_AT = Date.parse("2026-12-04T10:00:00Z");
const ctx = { account: "tm", now: PASSED_AT };

describe("merge gate", () => {
  it("merges the head it judged when everything passes", async () => {
    expect(await judge(pr(), reads(), ctx)).toEqual({ kind: "merge", sha: "aaaa1111" });
  });

  it("#613: with no check it is a skip, and 15 minutes after review-passed the skip also says to tell the PR about that head", async () => {
    const none = pr({ checks: [] });
    expect(NO_CHECKS_GRACE_MS).toBe(15 * 60_000);
    expect(await judge(none, reads(), { ...ctx, now: PASSED_AT + NO_CHECKS_GRACE_MS - 1 })).toEqual({ kind: "skip", why: "no CI checks" });
    expect(await judge(none, reads(), { ...ctx, now: PASSED_AT + NO_CHECKS_GRACE_MS })).toEqual({ kind: "skip", why: "no CI checks", tell: "aaaa1111" });
  });

  it("#560: a check run left IN_PROGRESS with a conclusion and a completedAt does not hold the merge; one with no conclusion does", async () => {
    const stuck = { name: "recorder", status: "IN_PROGRESS", conclusion: "SUCCESS" as const, completedAt: "2026-12-16T02:49:17Z" };
    const ci = { name: "ci", status: "COMPLETED", conclusion: "SUCCESS" as const };
    expect(await judge(pr({ checks: [ci, stuck] }), reads(), ctx)).toEqual({ kind: "merge", sha: "aaaa1111" });
    const running = await judge(pr({ checks: [ci, { ...stuck, conclusion: null, completedAt: null }] }), reads(), ctx);
    expect(running).toMatchObject({ kind: "skip", why: "checks still running: recorder" });
  });

  it.each([
    ["a draft", pr({ isDraft: true }), "draft"],
    ["mergeability not computed yet", pr({ mergeable: "UNKNOWN" }), "not worked out"],
    ["review-blocked", pr({ labels: ["review-passed", "review-blocked"] }), "review-blocked"],
    ["no review-passed", pr({ labels: [] }), "no review-passed"],
    ["no checks at all", pr({ checks: [] }), "no CI checks"],
  ])("skips %s", async (_n, p, why) => {
    const v = await judge(p, reads(), ctx);
    expect(v.kind).toBe("skip");
    if (v.kind === "skip") expect(v.why).toContain(why);
  });

  it("asks a conflicting PR to rebase instead of judging it", async () => {
    expect(await judge(pr({ mergeable: "CONFLICTING" }), reads(), ctx)).toEqual({ kind: "conflict", sha: "aaaa1111" });
  });

  it("a push after the review needs a new review (rule 12)", async () => {
    const v = await judge(pr(), reads({ headCommittedAt: ok("2026-12-04T10:05:00Z") }), ctx);
    expect(v).toMatchObject({ kind: "stale", sha: "aaaa1111", why: expect.stringContaining("pushed after the review") });
  });

  it("never merges on the first green: a late shard still running holds it (pickfight)", async () => {
    const v = await judge(pr({ checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "scenario-4", status: "QUEUED", conclusion: null }] }), reads(), ctx);
    expect(v).toMatchObject({ kind: "skip", why: expect.stringContaining("scenario-4") });
  });

  it("a failed check blocks even when others pass", async () => {
    const v = await judge(pr({ checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "win", status: "COMPLETED", conclusion: "TIMED_OUT" }] }), reads(), ctx);
    expect(v).toMatchObject({ kind: "skip", why: expect.stringContaining("win") });
  });

  it("a stale failed run of a check does not block once a newer run of it passed (#432)", async () => {
    const v = await judge(pr({ checks: [
      { name: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-08T16:22:14Z" },
      { name: "review-passed", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-08T16:58:18Z", workflow: "7" },
      { name: "review-passed", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-12-08T16:40:42Z", workflow: "7" },
    ] }), reads(), ctx);
    expect(v).not.toMatchObject({ kind: "skip", why: expect.stringContaining("checks failed") });
  });

  it("conflict-risk: review-passed by the PR's own author does not count (rule 6, rule 12 provenance)", async () => {
    const v = await judge(pr(), reads({ conflictRisk: ok(true), reviewPassed: ok({ at: "2026-12-04T10:00:00Z", by: "bob" }) }), ctx);
    expect(v).toMatchObject({ kind: "skip", why: expect.stringContaining("own author") });
  });

  it(`conflict-risk: the TM's own PR passes only with a ${REVIEW_MARKER} findings comment (grill R2 Q6)`, async () => {
    const mine = pr({ author: "tm" });
    const self = ok({ at: "2026-12-04T10:00:00Z", by: "tm" });
    expect((await judge(mine, reads({ conflictRisk: ok(true), reviewPassed: self }), ctx)).kind).toBe("skip");
    expect(await judge(mine, reads({ conflictRisk: ok(true), reviewPassed: self, findingsPosted: ok(true) }), ctx)).toEqual({ kind: "merge", sha: "aaaa1111" });
  });

  it("every unreadable fact is a skip, never a merge", async () => {
    for (const r of [
      reads({ reviewPassed: err("HTTP 502") }),
      reads({ reviewPassed: ok(null) }),
      reads({ headCommittedAt: err("timeout") }),
      reads({ conflictRisk: err("rate limited") }),
      reads({ conflictRisk: ok(true), reviewPassed: ok({ at: "2026-12-04T10:00:00Z", by: "tm" }), findingsPosted: err("x") }),
    ]) {
      const v = await judge(pr({ author: "tm" }), r, ctx);
      expect(v.kind).toBe("skip");
    }
  });

  it("finds the ticket a branch names", () => {
    expect(branchIssue("fix/issue-12-from-issue-9")).toBe(12);
    expect(branchIssue("issue-3-x")).toBe(3);
    expect(branchIssue("feat/331-tracker")).toBe(331);
    expect(branchIssue("chore/tissue-5-x")).toBeNull();
  });
});

describe("merge pass", () => {
  function gh() {
    const io = world();
    io.on(`gh api repos/${PROJ}/issues/9/events`, out(JSON.stringify([[{ event: "labeled", label: { name: "review-passed" }, actor: { login: "carol" }, created_at: "2026-12-04T10:00:00Z" }]])))
      .on(`gh api repos/${PROJ}/commits/`, out("2026-12-04T09:30:00Z\n"))
      .on("gh api graphql", out(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } } })))
      .on(`gh api repos/${PROJ}/issues/12`, out("false\n"))
      .on("gh pr merge", out(""))
      .on(`gh api repos/${PROJ}/issues/9/comments`, out("[[]]"))
      .on("gh pr comment", out(""));
    return io;
  }
  const o = { hive: HIVE, repo: PROJ, account: "alice", method: "squash" as const };

  it("merges with the judged head bound, as the TM's account", async () => {
    const io = gh();
    const r = await mergePass(io, P, new GhAs(io), { ...o, prs: ok([pr()]) });
    expect(r.merged).toEqual([9]);
    expect(io.calls).toContain(`gh pr merge 9 -R ${PROJ} --squash --match-head-commit aaaa1111 --delete-branch`);
  });

  it("records a refused merge (a push landed) as an error, not a merge", async () => {
    const io = gh();
    io.on("gh pr merge", out("", 1, "GraphQL: Head branch was modified. Review and try the merge again."));
    const r = await mergePass(io, P, new GhAs(io), { ...o, prs: ok([pr()]) });
    expect(r.merged).toEqual([]);
    expect(r.errors[0]).toContain("Head branch was modified");
  });

  it("asks a conflicting PR to rebase once per head", async () => {
    const io = gh();
    const c = pr({ mergeable: "CONFLICTING" });
    expect((await mergePass(io, P, new GhAs(io), { ...o, prs: ok([c]) })).asked).toEqual([9]);
    expect((await mergePass(io, P, new GhAs(io), { ...o, prs: ok([c]) })).asked).toEqual([]);
    expect(io.calls.filter((x) => x.startsWith("gh pr comment")).length).toBe(1);
    expect(readMergerState(io, P, HIVE, PROJ).asked["9"]).toBe("aaaa1111");
  });

  it("a push after the review drops the stale review-passed so the TM re-reviews (pickfight #1374)", async () => {
    const io = gh();
    io.on(`gh api repos/${PROJ}/commits/`, out("2026-12-04T10:05:00Z\n")).on("gh pr edit", out(""));
    const r = await mergePass(io, P, new GhAs(io), { ...o, prs: ok([pr()]) });
    expect(r.merged).toEqual([]);
    expect(r.skipped[0]?.why).toContain("pushed after the review");
    expect(io.calls).toContain(`gh pr edit 9 -R ${PROJ} --remove-label review-passed`);
    expect(io.calls.some((x) => x.startsWith("gh pr merge"))).toBe(false);
  });

  it("#561: a skipped PR is logged with its number and reason once, and again when the reason changes or after an hour", async () => {
    const io = gh();
    const running = pr({ checks: [{ name: "recorder", status: "IN_PROGRESS", conclusion: null }] });
    const pass = async (p: Pr) => (await mergePass(io, P, new GhAs(io), { ...o, prs: ok([p]) })).skipNotes;
    const first = await pass(running);
    expect(first).toHaveLength(1);
    expect(first?.[0]).toMatch(/^#9 .*recorder/);
    io.setNow(io.now() + 3 * 60_000);
    expect(await pass(running)).toEqual([]);
    io.setNow(io.now() + 3 * 60_000);
    const changed = await pass(pr({ isDraft: true }));
    expect(changed).toHaveLength(1);
    expect(changed?.[0]).not.toContain("recorder");
    io.setNow(io.now() + SKIP_LOG_REPEAT_MS);
    expect(await pass(pr({ isDraft: true }))).toHaveLength(1);
  });

  it("#561: the log line names each skip, and a pass with nothing new logs nothing", async () => {
    const io = gh();
    const running = pr({ checks: [{ name: "recorder", status: "IN_PROGRESS", conclusion: null }] });
    const first = await mergePass(io, P, new GhAs(io), { ...o, prs: ok([running]) });
    expect(passLogLine("acme/game", first)).toMatch(/^merger acme\/game: merged \[\] asked \[\] skipped 1 \[#9 .*recorder.*\]$/);
    const again = await mergePass(io, P, new GhAs(io), { ...o, prs: ok([running]) });
    expect(again.skipped).toHaveLength(1);
    expect(passLogLine("acme/game", again)).toBeNull();
    const broken = await mergePass(io, P, new GhAs(io), { ...o, prs: err("HTTP 401") });
    expect(passLogLine("acme/game", broken)).toContain("errors:");
  });

  describe("#613: a passed head with no check", () => {
    const sha = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
    const none = pr({ headSha: sha, checks: [] });
    const late = () => {
      const io = gh();
      io.setNow(PASSED_AT + NO_CHECKS_GRACE_MS);
      return io;
    };
    const pass = (io: ReturnType<typeof gh>, p: Pr = none) => mergePass(io, P, new GhAs(io), { ...o, prs: ok([p]) });
    const posts = (io: ReturnType<typeof gh>) => io.calls.filter((x) => x.startsWith("gh pr comment"));
    const merges = (io: ReturnType<typeof gh>) => io.calls.filter((x) => x.startsWith("gh pr merge"));
    const comments = (io: ReturnType<typeof gh>, ...bodies: string[]) => io.on(`gh api repos/${PROJ}/issues/9/comments`, out(JSON.stringify([bodies.map((body) => ({ body }))])));

    it("says nothing on the PR before the grace is over", async () => {
      const io = gh();
      io.setNow(PASSED_AT + NO_CHECKS_GRACE_MS - 1);
      const r = await pass(io);
      expect(r.skipped).toEqual([{ pr: 9, why: "no CI checks" }]);
      expect(posts(io)).toEqual([]);
      expect(merges(io)).toEqual([]);
    });

    it("after the grace comments once and never merges; a new head gets its own comment", async () => {
      const io = late();
      const r = await pass(io);
      expect(r.skipped).toEqual([{ pr: 9, why: "no CI checks" }]);
      expect(r.errors).toEqual([]);
      await pass(io);
      expect(posts(io)).toHaveLength(1);
      const next = "f".repeat(40);
      await pass(io, pr({ headSha: next, checks: [] }));
      expect(posts(io)).toHaveLength(2);
      expect(posts(io)[1]).toContain(next);
      expect(merges(io)).toEqual([]);
    });

    it("the comment is a [MERGER] one naming the full head and the way out, with none of the markers other code reads", async () => {
      const io = late();
      await pass(io);
      const body = posts(io)[0]!.split(" --body ")[1]!;
      expect(body.split("\n")[0]).toMatch(/^\[MERGER\] /);
      expect(body).toContain(sha);
      expect(body).toContain("reopen");
      for (const marker of ["[INTEGRATOR]", "[HIVE-REVIEW]", "[CLAIM]"]) expect(body).not.toContain(marker);
    });

    it("does not repeat a [MERGER] comment about this head that another machine posted", async () => {
      const io = late();
      comments(io, `[MERGER] No check has reported.\nHead ${sha}.`);
      const r = await pass(io);
      expect(r.errors).toEqual([]);
      expect(posts(io)).toEqual([]);
    });

    it("another comment naming the head, or a [MERGER] one about another head, does not stand in for it", async () => {
      const io = late();
      comments(io, `[HIVE-REVIEW]\nReviewed ${sha}: no findings.`, `A note: [MERGER] ${sha}`, `[MERGER] No check has reported on head ${sha.slice(0, 8)}.`);
      await pass(io);
      expect(posts(io)).toHaveLength(1);
    });

    it.each([
      ["read", `gh api repos/${PROJ}/issues/9/comments`, out("[[]]")],
      ["posted", "gh pr comment", out("")],
    ])("a comment that could not be %s is an error and is retried next pass", async (_n, command, fine) => {
      const io = late();
      io.on(command, out("", 1, "HTTP 502"));
      const r = await pass(io);
      expect(r.errors).toEqual([expect.stringMatching(/^#9: .*HTTP 502/)]);
      io.calls.length = 0;
      io.on(command, fine);
      expect((await pass(io)).errors).toEqual([]);
      expect(posts(io)).toHaveLength(1);
    });

    it("checks that appear and are green merge with no comment", async () => {
      const io = gh();
      io.setNow(PASSED_AT + 60_000);
      await pass(io);
      io.setNow(PASSED_AT + NO_CHECKS_GRACE_MS);
      const r = await pass(io, pr({ headSha: sha }));
      expect(r.merged).toEqual([9]);
      expect(posts(io)).toEqual([]);
    });
  });

  it("cannot list PRs: an error, nothing merged", async () => {
    const io = gh();
    const r = await mergePass(io, P, new GhAs(io), { ...o, prs: err("HTTP 401") });
    expect(r.errors[0]).toContain("HTTP 401");
    expect(io.calls.some((x) => x.startsWith("gh pr merge"))).toBe(false);
  });
});

describe("merger launcher and P02", () => {
  const machine: MachineConfig = { version: 1, machineId: "m-1", accounts: [{ login: "alice", claudeConfigDir: "~/.claude", hives: [HIVE] }] };
  const hive: HiveConfig = {
    id: HIVE,
    settings: { name: "A", hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null },
    projects: [
      { repo: PROJ, paused: false, ticketMaker: "suggestions", mergeMethod: "merge", rules: {} },
      { repo: "acme/paused", paused: true, ticketMaker: "suggestions", mergeMethod: "merge", rules: {} },
    ],
    accounts: {},
  };
  const launch = mergerLauncher("/node", "/cli.js");
  const ctx = (live: { tm: { login: string; machineId: string; since: number } | null } | null) => ({ machine, hive, live: live && { ...live, receivedAt: 0 }, paths: P, accounts: ["alice"] });

  it("starts nothing without the hub's word, or on another machine", () => {
    expect(launch(ctx(null))).toEqual([]);
    expect(launch(ctx({ tm: { login: "alice", machineId: "m-2", since: 0 } }))).toEqual([]);
  });

  // #367: pausing stops new work, not finished work; claude-hive #352 passed review and sat unmerged while paused
  it("on the TM's machine: one merger per project, paused ones included, as the TM", () => {
    const c = launch(ctx({ tm: { login: "alice", machineId: "m-1", since: 0 } }));
    expect(c.map((x) => x.id)).toEqual([`merger:${HIVE}:${PROJ}`, `merger:${HIVE}:acme/paused`]);
    expect(c[0]!.args).toEqual(["/cli.js", "merger", HIVE, PROJ, "alice"]);
  });

  async function p02(liveTm: { login: string; machineId: string } | null | undefined, running: boolean) {
    const io = world(hiveFiles());
    if (liveTm !== undefined) writeJson(io, P.live(HIVE), { tm: liveTm && { ...liveTm, since: 0 }, receivedAt: 0 });
    if (running) supervise(io, P, [{ id: `merger:${HIVE}:${PROJ}`, kind: "merger", hive: HIVE, cmd: "node", args: [] }]);
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", { node: "/n", cli: "/c", logFile: "/l" }));
    return rs.find((x) => x.id === "P02")!;
  }

  it("P02: UNKNOWN with no live state, FAIL with no TM, PASS on a non-TM machine with no merger", async () => {
    expect((await p02(undefined, false)).status).toBe("UNKNOWN");
    expect((await p02(null, false)).status).toBe("FAIL");
    expect((await p02({ login: "bob", machineId: "m-2" }, false)).status).toBe("PASS");
    expect((await p02({ login: "bob", machineId: "m-2" }, true)).status).toBe("FAIL");
  });

  it("P02: the TM's machine needs exactly its one merger", async () => {
    expect((await p02({ login: "alice", machineId: "m-1" }, false)).status).toBe("FAIL");
    expect((await p02({ login: "alice", machineId: "m-1" }, true)).status).toBe("PASS");
  });
});
