import { describe, expect, it } from "vitest";
import { gatherFacts } from "../src/checks/gather.js";
import { runChecks } from "../src/checks/rules.js";
import type { HiveConfig, MachineConfig } from "../src/shared/config.js";
import { loadMachine } from "../src/config/load.js";
import { out } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { writeJson } from "../src/io/types.js";
import { githubReads, judge, mergePass, passLogLine, SKIP_LOG_REPEAT_MS, mergerLauncher, readMergerState, NO_CHECKS_GRACE_MS, REVIEW_MARKER, type GateReads } from "../src/merge.js";
import { err, ok } from "../src/result.js";
import { supervise } from "../src/supervise.js";
import type { Pr } from "../src/tracker.js";
import { HIVE, P, PROJ, hiveFiles, world } from "./helpers.js";

const HEAD = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
const OTHER = "b".repeat(40);
const PASSED = "2026-12-04T10:00:00Z";
/** real reviews comment one second before they label (#620) */
const REVIEWED = "2026-12-04T09:59:59Z";
const LATER = "2026-12-04T10:00:01Z";

/** a findings comment as GitHub lists it: by carol about HEAD unless said otherwise (#620) */
const review = (o: { by?: string; sha?: string; body?: string; at?: string; edited?: string } = {}) => ({
  user: { login: o.by ?? "carol" },
  body: o.body ?? `[HIVE-REVIEW]\nHead: ${o.sha ?? HEAD}\nNo blocking findings.`,
  created_at: o.at ?? REVIEWED,
  updated_at: o.edited ?? o.at ?? REVIEWED,
});
const commentPage = (...comments: object[]) => out(JSON.stringify([comments]));
const labelledBy = (login: string | null) =>
  out(JSON.stringify([[{ event: "labeled", label: { name: "review-passed" }, actor: login === null ? null : { login }, created_at: PASSED }]]));

const base: Pr = {
  number: 9,
  title: "t",
  author: "bob",
  isDraft: false,
  labels: ["review-passed"],
  createdAt: "2026-12-04T09:00:00Z",
  updatedAt: "2026-12-04T09:00:00Z",
  headRef: "fix/issue-12-thing",
  headSha: HEAD,
  baseRef: "main",
  mergeable: "MERGEABLE",
  reviewDecision: null,
  checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
};
const pr = (o: Partial<Pr> = {}): Pr => ({ ...base, ...o });

function reads(o: Partial<{ [K in keyof GateReads]: Awaited<ReturnType<GateReads[K]>> }> = {}): GateReads {
  return {
    reviewPassed: async () => o.reviewPassed ?? ok({ at: PASSED, by: "carol", retargetedAt: null }),
    newestReview: async () => o.newestReview ?? ok({ head: HEAD, postedAt: REVIEWED, at: REVIEWED }),
  };
}
const PASSED_AT = Date.parse(PASSED);
const ctx = { account: "tm", now: PASSED_AT };

/** GitHub as the gate sees it: carol passed #9 and her findings comment names HEAD */
function gh() {
  const io = world();
  io.on(`gh api repos/${PROJ}/issues/9/events`, labelledBy("carol"))
    // an early commit date, older than the label: the gate before #620 judged a head by it, and would not have merged here without it.
    // The same goes for the two conflict-risk answers below it: they keep the #620 tests a reproduction against that gate
    .on(`gh api repos/${PROJ}/commits/`, out("2026-12-04T09:30:00Z\n"))
    .on("gh api graphql", out(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } } })))
    .on(`gh api repos/${PROJ}/issues/12`, out("false\n"))
    .on("gh pr merge", out(""))
    .on(`gh pr view 9 -R ${PROJ} --json baseRefName`, out(`${base.baseRef}\n`))
    .on(`gh api repos/${PROJ}/issues/9/comments`, commentPage(review()))
    .on("gh pr comment", out(""));
  return io;
}
/** the gate judging through the real GitHub reads */
const judged = (io: ReturnType<typeof gh>, p: Pr = pr(), account = ctx.account) => judge(p, githubReads(new GhAs(io), "alice", PROJ, p), { ...ctx, account });
/** #9 labelled by `login`, with these comments on it */
const passedBy = (login: string | null, ...comments: object[]) => {
  const io = gh();
  io.on(`gh api repos/${PROJ}/issues/9/events`, labelledBy(login)).on(`gh api repos/${PROJ}/issues/9/comments`, commentPage(...comments));
  return io;
};

describe("merge gate", () => {
  it("merges the head it judged when everything passes", async () => {
    expect(await judge(pr(), reads(), ctx)).toEqual({ kind: "merge", sha: HEAD });
  });

  it("#613: with no check it is a skip, and 15 minutes after review-passed the skip also says to tell the PR about that head", async () => {
    const none = pr({ checks: [] });
    expect(NO_CHECKS_GRACE_MS).toBe(15 * 60_000);
    expect(await judge(none, reads(), { ...ctx, now: PASSED_AT + NO_CHECKS_GRACE_MS - 1 })).toEqual({ kind: "skip", why: "no CI checks" });
    expect(await judge(none, reads(), { ...ctx, now: PASSED_AT + NO_CHECKS_GRACE_MS })).toEqual({ kind: "skip", why: "no CI checks", tell: HEAD });
  });

  it("#560: a check run left IN_PROGRESS with a conclusion and a completedAt does not hold the merge; one with no conclusion does", async () => {
    const stuck = { name: "recorder", status: "IN_PROGRESS", conclusion: "SUCCESS" as const, completedAt: "2026-12-16T02:49:17Z" };
    const ci = { name: "ci", status: "COMPLETED", conclusion: "SUCCESS" as const };
    expect(await judge(pr({ checks: [ci, stuck] }), reads(), ctx)).toEqual({ kind: "merge", sha: HEAD });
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
    expect(await judge(pr({ mergeable: "CONFLICTING" }), reads(), ctx)).toEqual({ kind: "conflict", sha: HEAD });
  });

  it("a push after the review needs a new review (rule 12)", async () => {
    const v = await judge(pr(), reads({ newestReview: ok({ head: OTHER, postedAt: REVIEWED, at: REVIEWED }) }), ctx);
    expect(v).toMatchObject({ kind: "stale", sha: HEAD, why: expect.stringContaining("bbbbbbbb") });
    expect(v).toMatchObject({ why: expect.stringContaining("aaaa1111") });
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

  it("every unreadable fact is a skip, never a merge", async () => {
    for (const r of [
      reads({ reviewPassed: err("HTTP 502") }),
      reads({ reviewPassed: ok(null) }),
      reads({ newestReview: err("rate limited") }),
    ]) {
      const v = await judge(pr(), r, ctx);
      expect(v.kind).toBe("skip");
    }
  });
});

describe("merge gate: only the reviewed head, never the author's own pass (#620)", () => {
  it("a head committed before the label but pushed after the review is stale", async () => {
    // the comment names HEAD, the label came after it, and the PR's head is now another commit with an early date
    const v = await judged(gh(), pr({ headSha: OTHER }));
    expect(v).toMatchObject({ kind: "stale", sha: OTHER, why: expect.stringContaining("aaaa1111") });
  });

  it.each([
    ["with a findings comment of their own naming the head", [review({ by: "bob" })]],
    ["with no findings comment", []],
  ])("an author cannot pass their own PR, %s", async (_n, comments) => {
    expect(await judged(passedBy("bob", ...comments))).toMatchObject({ kind: "stale", why: expect.stringContaining("own author") });
  });

  it("the triagemaster's own PR passes with its findings comment, and not without", async () => {
    const mine = pr({ author: "tm" });
    expect(await judged(passedBy("tm", review({ by: "tm" })), mine)).toEqual({ kind: "merge", sha: HEAD });
    expect(await judged(passedBy("tm"), mine)).toMatchObject({ kind: "stale", why: expect.stringContaining(REVIEW_MARKER) });
  });

  it.each([
    ["a comment only by another account than the labeller", [review({ by: "mallory" })], "no [HIVE-REVIEW] comment by carol"],
    ["a comment with no user", [{ ...review(), user: null }], "no [HIVE-REVIEW] comment by carol"],
    ["a reply that only quotes the marker", [review({ body: `> [HIVE-REVIEW]\nHead: ${HEAD}` })], "no [HIVE-REVIEW] comment by carol"],
    ["a comment with no Head line", [review({ body: "[HIVE-REVIEW]\nNo blocking findings." })], "names no Head"],
    ["a comment edited after the label", [review({ edited: LATER })], "not from before review-passed"],
    ["a newer comment after the label", [review(), review({ at: LATER })], "not from before review-passed"],
    ["an unreadable comment date", [review({ edited: "soon" })], "not from before review-passed"],
    // listed newest first, so it is created_at that picks and not the order of the answer
    ["a newer comment about another head", [review({ sha: OTHER, at: REVIEWED }), review({ at: "2026-12-04T09:00:00Z" })], "bbbbbbbb"],
  ])("%s is stale", async (_n, comments, why) => {
    expect(await judged(passedBy("carol", ...comments))).toMatchObject({ kind: "stale", sha: HEAD, why: expect.stringContaining(why) });
  });

  it.each([
    ["the newest of two comments names the head", [review(), review({ sha: OTHER, at: "2026-12-04T09:00:00Z" })]],
    ["the comment is from the same second as the label", [review({ at: PASSED })]],
  ])("merges when %s", async (_n, comments) => {
    expect(await judged(passedBy("carol", ...comments))).toEqual({ kind: "merge", sha: HEAD });
  });

  it("a labeller GitHub does not name is stale", async () => {
    expect(await judged(passedBy(null, review()))).toMatchObject({ kind: "stale", why: expect.stringContaining("who added review-passed") });
  });

  it("compares logins without case", async () => {
    expect(await judged(passedBy("Carol", review()))).toEqual({ kind: "merge", sha: HEAD });
    expect(await judged(passedBy("bob", review({ by: "bob" })), pr({ author: "Bob" }))).toMatchObject({ kind: "stale", why: expect.stringContaining("own author") });
    expect(await judged(passedBy("tm", review({ by: "tm" })), pr({ author: "Tm" }), "TM")).toEqual({ kind: "merge", sha: HEAD });
  });

  it.each([
    ["the label events cannot be read", "events", out("", 1, "HTTP 502")],
    ["the label events are not JSON", "events", out("<html>")],
    ["the comments cannot be read", "comments", out("", 1, "HTTP 502")],
    ["the comments are not JSON", "comments", out("<html>")],
  ])("skips when %s", async (_n, what, answer) => {
    const io = gh();
    io.on(`gh api repos/${PROJ}/issues/9/${what}`, answer);
    expect((await judged(io)).kind).toBe("skip");
  });
});

describe("merge gate: a retarget drops review-passed (#624)", () => {
  const BASE_CHANGES = ["base_ref_changed", "automatic_base_change_succeeded"];
  /** #9 labelled by carol at PASSED, with these other events on it, listed oldest first as GitHub does */
  const withEvents = (...events: { event: string; created_at?: string }[]) => {
    const io = gh();
    const labelled = { event: "labeled", label: { name: "review-passed" }, actor: { login: "carol" }, created_at: PASSED };
    const all = [...events, labelled].sort((a, b) => Date.parse(a.created_at ?? "") - Date.parse(b.created_at ?? ""));
    io.on(`gh api repos/${PROJ}/issues/9/events`, out(JSON.stringify([all])));
    return io;
  };

  it.each(BASE_CHANGES)("#624: %s after a review made against another base: not merged, review-passed removed, the PR told why", async (event) => {
    // carol reviewed and passed #9 while it was stacked on another branch; it then moved to main with the same head
    const io = withEvents({ event, created_at: LATER });
    io.on("gh pr edit", out(""));
    const r = await mergePass(io, P, new GhAs(io), { hive: HIVE, repo: PROJ, account: "alice", method: "squash", prs: ok([pr({ baseRef: "main" })]) });
    expect(r.merged).toEqual([]);
    expect(r.errors).toEqual([]);
    expect(io.calls.some((x) => x.startsWith("gh pr merge"))).toBe(false);
    expect(io.calls).toContain(`gh pr edit 9 -R ${PROJ} --remove-label review-passed`);
    const said = io.calls.filter((x) => x.startsWith(`gh pr comment 9 -R ${PROJ}`));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`[MERGER] review-passed does not count, so the merger takes it off: the PR's base branch changed (${LATER}) after the review comment by carol was posted`);
    expect(said[0]).toContain("review it again against main and post a new comment");
    expect(said[0]).not.toContain("[INTEGRATOR]");
  });

  it("#624: editing a comment posted before the retarget is not a new review", async () => {
    const io = withEvents({ event: "base_ref_changed", created_at: "2026-12-04T09:59:00Z" });
    io.on(`gh api repos/${PROJ}/issues/9/comments`, commentPage(review({ at: "2026-12-04T09:58:00Z", edited: REVIEWED })));
    expect(await judged(io)).toMatchObject({ kind: "stale", why: expect.stringContaining("base branch changed") });
  });

  it.each(BASE_CHANGES)("#624: %s before the review comment still merges", async (event) => {
    expect(await judged(withEvents({ event, created_at: "2026-12-04T09:00:00Z" }))).toEqual({ kind: "merge", sha: HEAD });
  });

  it.each([
    ["between the review comment and the label", [{ event: "base_ref_changed", created_at: PASSED }]],
    ["in the same second as the review comment", [{ event: "base_ref_changed", created_at: REVIEWED }]],
    ["at a date that cannot be read", [{ event: "base_ref_changed" }]],
    ["once before the review and again after it", [{ event: "base_ref_changed", created_at: "2026-12-04T09:00:00Z" }, { event: "automatic_base_change_succeeded", created_at: LATER }]],
  ])("#624: a retarget %s is stale", async (_n, events) => {
    expect(await judged(withEvents(...events))).toMatchObject({ kind: "stale", sha: HEAD, why: expect.stringContaining("base branch changed") });
  });

  /** #8, whose head branch is feat/parent, and #9 stacked on it */
  const stacked = async (merge: ReturnType<typeof out>, parentIs: Partial<Pr> = {}, parentState = out("MERGED\n")) => {
    const io = gh();
    io.on(`gh api repos/${PROJ}/issues/8/events`, labelledBy("carol")).on(`gh api repos/${PROJ}/issues/8/comments`, commentPage(review()));
    io.on(`gh pr merge 8 -R ${PROJ}`, merge).on(`gh pr view 8 -R ${PROJ} --json state`, parentState);
    io.on(`gh pr view 8 -R ${PROJ} --json baseRefName`, out(`${base.baseRef}\n`)).on(`gh pr view 9 -R ${PROJ} --json baseRefName`, out("feat/parent\n"));
    const parent = pr({ number: 8, headRef: "feat/parent", ...parentIs });
    const child = pr({ baseRef: "feat/parent" });
    return mergePass(io, P, new GhAs(io), { hive: HIVE, repo: PROJ, account: "alice", method: "squash", prs: ok([parent, child]) });
  };
  const WAITS = [{ pr: 9, why: "the merger tried to merge its base branch feat/parent in this pass, which can retarget it" }];

  it("#624: a PR stacked on a branch merged in this same pass is not merged in that pass", async () => {
    const r = await stacked(out(""));
    expect(r.merged).toEqual([8]);
    expect(r.skipped).toEqual(WAITS);
  });

  it("#624: it waits also when gh reported a failure, which can come after the merge", async () => {
    const r = await stacked({ ...out(""), code: 1, stderr: "HTTP 502" });
    expect(r.merged).toEqual([]);
    expect(r.skipped).toEqual(WAITS);
  });

  it("#624: it waits when the refused parent's state cannot be read", async () => {
    const r = await stacked(out("", 1, "HTTP 502"), {}, out("", 1, "HTTP 502"));
    expect(r.skipped).toEqual(WAITS);
  });

  it("#624: a parent refused and still open keeps its branch, so the stacked PR is not held back", async () => {
    const r = await stacked(out("", 1, "GraphQL: At least 1 approving review is required"), {}, out("OPEN\n"));
    expect(r.merged).toEqual([9]);
    expect(r.skipped).toEqual([]);
  });

  it("#624: a fork's head branch name holds nothing back", async () => {
    const r = await stacked(out(""), { fork: true });
    expect(r.merged).toEqual([8, 9]);
  });

  /** a pass over #9, which passes the gate, when the read of its base just before the merge answers `now` */
  const passed = async (now: ReturnType<typeof out>) => {
    const io = gh();
    io.on(`gh pr view 9 -R ${PROJ} --json baseRefName`, now);
    const r = await mergePass(io, P, new GhAs(io), { hive: HIVE, repo: PROJ, account: "alice", method: "squash", prs: ok([pr()]) });
    expect(io.calls.some((x) => x.startsWith("gh pr merge"))).toBe(false);
    return r;
  };

  it("#624: a retarget after the gate read the events, seen just before the merge, is not merged", async () => {
    const r = await passed(out("release\n"));
    expect(r.skipped).toEqual([{ pr: 9, why: `its base branch is no longer ${base.baseRef}: the next pass judges it again` }]);
  });

  it("#624: a base branch that cannot be read just before the merge is not merged", async () => {
    const r = await passed(out("", 1, "HTTP 502"));
    expect(r.errors[0]).toContain("cannot read its base branch");
  });

  it("#624: automatic_base_change_failed leaves the base where it was, so it still merges", async () => {
    expect(await judged(withEvents({ event: "automatic_base_change_failed", created_at: LATER }))).toEqual({ kind: "merge", sha: HEAD });
  });
});

describe("merge pass", () => {
  const o = { hive: HIVE, repo: PROJ, account: "alice", method: "squash" as const };

  it("merges with the judged head bound, as the TM's account", async () => {
    const io = gh();
    const r = await mergePass(io, P, new GhAs(io), { ...o, prs: ok([pr()]) });
    expect(r.merged).toEqual([9]);
    expect(io.calls).toContain(`gh pr merge 9 -R ${PROJ} --squash --match-head-commit ${HEAD} --delete-branch`);
  });

  it("#626: a PR stacked on the merged head is kept open: its branch is kept, and it is retargeted to the default branch", async () => {
    const io = gh();
    io.on(`gh api repos/${PROJ}/issues/8/events`, labelledBy("carol")).on(`gh api repos/${PROJ}/issues/8/comments`, commentPage(review()));
    io.on("gh pr edit 9", out("")).on(`gh api repos/${PROJ}/git/refs/heads/feat/parent -X DELETE`, out(""));
    io.on(`gh pr view 8 -R ${PROJ} --json baseRefName`, out(`${base.baseRef}\n`));
    const parent = pr({ number: 8, headRef: "feat/parent" });
    const child = pr({ baseRef: "feat/parent" });
    const r = await mergePass(io, P, new GhAs(io), { ...o, prs: ok([parent, child]) });
    expect(r.merged).toEqual([8]);
    expect(io.calls.some((x) => x.startsWith("gh pr merge 8") && x.includes("--delete-branch"))).toBe(false);
    expect(io.calls).toContain(`gh pr edit 9 -R ${PROJ} --base main`);
    expect(io.calls).toContain(`gh api repos/${PROJ}/git/refs/heads/feat/parent -X DELETE`);
    expect(r.errors).toEqual([]);
  });

  it("#626: a failed retarget leaves the stacked branch in place", async () => {
    const io = gh();
    io.on(`gh api repos/${PROJ}/issues/8/events`, labelledBy("carol")).on(`gh api repos/${PROJ}/issues/8/comments`, commentPage(review()));
    io.on("gh pr edit 9", out("", 1, "HTTP 502"));
    io.on(`gh pr view 8 -R ${PROJ} --json baseRefName`, out(`${base.baseRef}\n`));
    const parent = pr({ number: 8, headRef: "feat/parent" });
    const child = pr({ baseRef: "feat/parent" });
    const r = await mergePass(io, P, new GhAs(io), { ...o, prs: ok([parent, child]) });
    expect(r.merged).toEqual([8]);
    expect(io.calls.some((x) => x.includes("-X DELETE"))).toBe(false);
    expect(r.errors[0]).toContain("could not retarget");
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
    expect(readMergerState(io, P, HIVE, PROJ).asked["9"]).toBe(HEAD);
  });

  it("#620: a head pushed after the review loses review-passed and is not merged, so the TM re-reviews (pickfight #1374)", async () => {
    const io = gh();
    io.on("gh pr edit", out(""));
    const r = await mergePass(io, P, new GhAs(io), { ...o, prs: ok([pr({ headSha: OTHER })]) });
    expect(r.merged).toEqual([]);
    expect(r.skipped[0]?.why).toContain("bbbbbbbb");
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

  describe("#620: a label the merger takes off is explained on the PR", () => {
    const posted = (io: ReturnType<typeof gh>) => io.calls.filter((c) => c.startsWith(`gh pr comment 9 -R ${PROJ}`));
    const runPass = (io: ReturnType<typeof gh>) => mergePass(io, P, new GhAs(io), { ...o, prs: ok([pr()]) });
    const selfReview = (extra: object[] = []) => {
      const io = gh();
      io.on("gh pr edit", out(""));
      io.on(`gh api repos/${PROJ}/issues/9/comments`, commentPage({ ...review(), body: "[HIVE-REVIEW]\nNo blocking findings." }, ...extra));
      return io;
    };

    it("says why, with the form a review needs", async () => {
      const io = selfReview();
      const r = await runPass(io);
      expect(r.errors).toEqual([]);
      expect(posted(io)).toHaveLength(1);
      expect(posted(io)[0]).toContain("[MERGER] review-passed does not count, so the merger takes it off: the [HIVE-REVIEW] comment by carol names no Head: commit.");
      expect(posted(io)[0]).toContain("Head: <full 40-character sha>");
      expect(posted(io)[0]).toContain(HEAD);
    });

    it("does not repeat the same head and reason", async () => {
      const first = selfReview();
      await runPass(first);
      const body = posted(first)[0]!.split("--body ")[1]!;
      const again = selfReview([{ body }]);
      await runPass(again);
      expect(posted(again)).toEqual([]);
    });

    it("leaves the label for the next pass when it cannot say why, so the reason is never lost", async () => {
      const io = selfReview();
      io.on("gh pr comment", out("", 1, "HTTP 502"));
      const r = await runPass(io);
      expect(r.errors[0]).toMatch(/could not say on the PR why/);
      expect(io.calls.some((c) => c.startsWith("gh pr edit"))).toBe(false);
    });
  });

  describe("#613: a passed head with no check", () => {
    const none = pr({ checks: [] });
    const late = () => {
      const io = gh();
      io.setNow(PASSED_AT + NO_CHECKS_GRACE_MS);
      return io;
    };
    const pass = (io: ReturnType<typeof gh>, p: Pr = none) => mergePass(io, P, new GhAs(io), { ...o, prs: ok([p]) });
    const posts = (io: ReturnType<typeof gh>) => io.calls.filter((x) => x.startsWith("gh pr comment"));
    const merges = (io: ReturnType<typeof gh>) => io.calls.filter((x) => x.startsWith("gh pr merge"));
    // the review stays in front of the bodies a test adds: without it the gate stops at stale before the check rules
    const comments = (io: ReturnType<typeof gh>, ...bodies: string[]) => io.on(`gh api repos/${PROJ}/issues/9/comments`, commentPage(review(), ...bodies.map((body) => ({ body }))));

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
      io.on(`gh api repos/${PROJ}/issues/9/comments`, commentPage(review({ sha: next })));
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
      expect(body).toContain(HEAD);
      expect(body).toContain("reopen");
      for (const marker of ["[INTEGRATOR]", "[HIVE-REVIEW]", "[CLAIM]"]) expect(body).not.toContain(marker);
    });

    it("does not repeat a [MERGER] comment about this head that another machine posted", async () => {
      const io = late();
      comments(io, `[MERGER] No check has reported.\nHead ${HEAD}.`);
      const r = await pass(io);
      expect(r.errors).toEqual([]);
      expect(posts(io)).toEqual([]);
    });

    it("another comment naming the head, or a [MERGER] one about another head, does not stand in for it", async () => {
      const io = late();
      comments(io, `[HIVE-REVIEW]\nReviewed ${HEAD}: no findings.`, `A note: [MERGER] ${HEAD}`, `[MERGER] No check has reported on head ${HEAD.slice(0, 8)}.`, `[MERGER] review-passed does not count, so the merger takes it off: an earlier reason.\nThe head is ${HEAD}.`);
      await pass(io);
      expect(posts(io)).toHaveLength(1);
    });

    it("a comment that could not be read is an error and is retried next pass", async () => {
      const io = late();
      let read = 0;
      // the first read of the comments is the gate's own and works; the second, to see whether the PR already says it, fails
      io.on(`gh api repos/${PROJ}/issues/9/comments`, () => (++read === 2 ? out("", 1, "HTTP 502") : commentPage(review())));
      const r = await pass(io);
      expect(r.errors).toEqual([expect.stringMatching(/^#9: .*HTTP 502/)]);
      expect(posts(io)).toEqual([]);
      expect((await pass(io)).errors).toEqual([]);
      expect(posts(io)).toHaveLength(1);
    });

    it("a comment that could not be posted is an error and is retried next pass", async () => {
      const io = late();
      io.on("gh pr comment", out("", 1, "HTTP 502"));
      const r = await pass(io);
      expect(r.errors).toEqual([expect.stringMatching(/^#9: .*HTTP 502/)]);
      io.calls.length = 0;
      io.on("gh pr comment", out(""));
      expect((await pass(io)).errors).toEqual([]);
      expect(posts(io)).toHaveLength(1);
    });

    it("checks that appear and are green merge with no comment", async () => {
      const io = gh();
      io.setNow(PASSED_AT + 60_000);
      await pass(io);
      io.setNow(PASSED_AT + NO_CHECKS_GRACE_MS);
      const r = await pass(io, pr());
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
