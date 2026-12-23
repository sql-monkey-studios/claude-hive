import { describe, expect, it } from "vitest";
import { gatherFacts } from "../src/checks/gather.js";
import { runChecks } from "../src/checks/rules.js";
import type { HiveConfig, MachineConfig } from "../src/shared/config.js";
import { loadMachine } from "../src/config/load.js";
import { out } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { writeJson } from "../src/io/types.js";
import { githubReads, judge, mergePass, passLogLine, SKIP_LOG_REPEAT_MS, mergerLauncher, readMergerState, stillTriagemaster, NO_CHECKS_GRACE_MS, REVIEW_MARKER, type GateReads } from "../src/merge.js";
import { TM_FRESH_MS } from "../src/resolve.js";
import { TICK_MS } from "../src/daemon.js";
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
/** how the merger's query for the newest closed PRs starts (#628), longer than the prefix the branch query is faked by */
const CLOSED_QUERY = "gh api graphql -f query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){closed:";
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
    reviewPassed: async () => o.reviewPassed ?? ok({ at: PASSED, by: "carol", retargetedAt: null, reopenedAt: null }),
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
    // #626: no branch is a merged one with PRs left on it, and no PR is stacked on a head
    // #628: no closed PR is owed a reopen
    .on(CLOSED_QUERY, out(JSON.stringify({ data: { repository: { closed: { nodes: [] } } } })))
    .on("gh api graphql", out(JSON.stringify({ data: { repository: { defaultBranchRef: { name: "main" }, pullRequest: { closingIssuesReferences: { nodes: [] } } } } })))
    .on(`gh api repos/${PROJ}/pulls?`, out("[[]]"))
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
    const r = await mergePass(io, P, new GhAs(io), { hive: HIVE, repo: PROJ, account: "alice", method: "squash", prs: ok([pr({ baseRef: "main" })]), still: () => true });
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

  it.each(BASE_CHANGES)("#624: %s before the review comment leaves the review standing (#628: CI has to run again first)", async (event) => {
    expect(await judged(withEvents({ event, created_at: "2026-12-04T09:00:00Z" }))).toEqual({ kind: "recheck", sha: HEAD, since: "2026-12-04T09:00:00Z" });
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
    return mergePass(io, P, new GhAs(io), { hive: HIVE, repo: PROJ, account: "alice", method: "squash", prs: ok([parent, child]), still: () => true });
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
    const r = await mergePass(io, P, new GhAs(io), { hive: HIVE, repo: PROJ, account: "alice", method: "squash", prs: ok([pr()]), still: () => true });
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
  const o = { hive: HIVE, repo: PROJ, account: "alice", method: "squash" as const, still: () => true };

  it("changes nothing once this machine is not the triagemaster's, before the pass or during it (#679)", async () => {
    const writes = (io: ReturnType<typeof gh>) => io.calls.filter((c) => /^gh pr (merge|edit|comment|close|reopen)/.test(c));
    const before = gh();
    const r = await mergePass(before, P, new GhAs(before), { ...o, still: () => false, prs: ok([pr()]) });
    expect([r.merged, writes(before)]).toEqual([[], []]);
    expect(r.skipNotes?.join()).toContain("not the triagemaster's");
    // still its own at the start of the pass and of the PR, gone by the time of the merge
    const during = gh();
    let asked = 0;
    const late = await mergePass(during, P, new GhAs(during), { ...o, still: () => ++asked < 3, prs: ok([pr()]) });
    expect([late.merged, writes(during)]).toEqual([[], []]);
    expect(asked).toBe(3);
  });

  it("merges with the judged head bound, as the TM's account", async () => {
    const io = gh();
    const r = await mergePass(io, P, new GhAs(io), { ...o, prs: ok([pr()]) });
    expect(r.merged).toEqual([9]);
    expect(io.calls).toContain(`gh pr merge 9 -R ${PROJ} --squash --match-head-commit ${HEAD} --delete-branch`);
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

describe("merge pass: PRs stacked on a merged branch are moved, never closed (#626)", () => {
  const o = { hive: HIVE, repo: PROJ, account: "alice", method: "squash" as const, still: () => true };
  const NOTICE = "[MERGER] Open PRs are stacked on this branch";
  /** #8, from feat/parent into main, and #9 stacked on it */
  const parent = pr({ number: 8, headRef: "feat/parent" });
  const child = pr({ baseRef: "feat/parent" });
  const MERGE = `gh pr merge 8 -R ${PROJ} --squash --match-head-commit ${HEAD}`;
  const MOVE = (n: number, to = "main") => `gh pr edit ${n} -R ${PROJ} --base ${to}`;
  const DELETE = `gh api repos/${PROJ}/git/refs/heads/feat/parent -X DELETE`;

  type Fake = ReturnType<typeof gh>;
  /** the fresh list of the open PRs based on a branch, as GitHub's REST API answers it */
  const stackedOn = (io: Fake, branch: string, ...numbers: number[]) =>
    io.on(`gh api repos/${PROJ}/pulls?state=open&base=${encodeURIComponent(branch)}&`, out(JSON.stringify([numbers.map((number) => ({ number, base: { ref: branch } }))])));
  /** the comment naming these PRs, with the association field as GraphQL and as REST name it */
  const notice = (numbers: number[], association = "COLLABORATOR") => ({
    body: `${NOTICE}: ${numbers.map((n) => `#${n}`).join(", ")}.\nThe merger moves them.`,
    authorAssociation: association,
    author_association: association,
  });
  /** a merged PR from a branch: by default #8 into main, merged from HEAD, its notice naming #9 */
  const mergedPr = (m: { number?: number; base?: string; head?: string; fork?: boolean; comments?: object[] } = {}) => ({
    number: m.number ?? 8,
    baseRefName: m.base ?? "main",
    headRefOid: m.head ?? HEAD,
    isCrossRepository: m.fork ?? false,
    comments: { nodes: m.comments ?? [notice([9])] },
  });
  /** what GraphQL says of a branch: its tip, the PRs merged from it (oldest first) and those open from it */
  const branchRef = (m: { tip?: string; merged?: object[]; open?: object[] } = {}) => ({
    target: { oid: m.tip ?? HEAD },
    associatedPullRequests: { nodes: m.merged ?? [mergedPr()] },
    open: { nodes: m.open ?? [] },
  });
  /** answers the query about branches: each one asked about by name, null when it is not listed here */
  const refs = (io: Fake, byBranch: Record<string, object>) =>
    io.on("gh api graphql -f query=", (args) => {
      const repository: Record<string, unknown> = { defaultBranchRef: { name: "main" } };
      for (const a of args) {
        const m = /^(b\d+)=refs\/heads\/(.*)$/.exec(a);
        if (m) repository[m[1]!] = byBranch[m[2]!] ?? null;
      }
      return out(JSON.stringify({ data: { repository } }));
    });
  /** GitHub with #8 and #9 both passing the gate, #9 stacked on #8, and moves and deletes that work */
  function stack() {
    const io = gh();
    io.on(`gh api repos/${PROJ}/issues/8/events`, labelledBy("carol")).on(`gh api repos/${PROJ}/issues/8/comments`, commentPage(review()));
    io.on(`gh pr view 8 -R ${PROJ} --json baseRefName`, out("main\n")).on(`gh pr view 9 -R ${PROJ} --json baseRefName`, out("feat/parent\n"));
    io.on("gh pr edit", out("")).on(`gh api repos/${PROJ}/git/refs/heads/`, out(""));
    stackedOn(io, "feat/parent", 9);
    refs(io, { "feat/parent": branchRef() });
    return io;
  }
  /** #8 not merged yet, for a pass that lists it: the query shows it on its branch only once the merge command has run */
  const openParent = (io: Fake, answer = out("")) => {
    refs(io, {});
    return io.on("gh pr merge 8", () => {
      refs(io, { "feat/parent": branchRef() });
      return answer;
    });
  };
  const pass = (io: Fake, ...prs: Pr[]) => mergePass(io, P, new GhAs(io), { ...o, prs: ok(prs) });
  const merges = (io: Fake) => io.calls.filter((x) => x.startsWith("gh pr merge"));
  const deletes = (io: Fake) => io.calls.filter((x) => x.includes("-X DELETE"));
  const edits = (io: Fake) => io.calls.filter((x) => x.startsWith("gh pr edit"));
  const comments = (io: Fake) => io.calls.filter((x) => x.startsWith("gh pr comment"));

  it("#626: says so on the parent, merges without deleting, moves the stacked PR, then deletes the branch", async () => {
    const io = openParent(stack());
    const r = await pass(io, parent, child);
    expect(r.merged).toEqual([8]);
    expect(r.errors).toEqual([]);
    expect(merges(io)).toEqual([MERGE]);
    const at = [`gh pr comment 8 -R ${PROJ} --body ${NOTICE}`, MERGE, MOVE(9), DELETE].map((c) => io.calls.findIndex((x) => x.startsWith(c)));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    const body = io.calls[at[0]!]!.split("--body ")[1]!;
    expect(body.split("\n")[0]).toBe(`${NOTICE}: #9.`);
    expect(body.split("\n")[1]).toContain("moves them to main");
    for (const marker of ["[INTEGRATOR]", "[HIVE-REVIEW]", "[CLAIM]", HEAD]) expect(body).not.toContain(marker);
  });

  it("#626: a retarget that failed is tried again on the next pass, and the stacked PR never merges into the dead branch", async () => {
    const io = openParent(stack());
    io.on("gh pr edit 9", out("", 1, "HTTP 502"));
    const first = await pass(io, parent, child);
    expect(first.merged).toEqual([8]);
    expect(first.errors).toEqual([expect.stringMatching(/^#8: .*could not retarget #9 to main: HTTP 502/)]);
    expect(deletes(io)).toEqual([]);
    io.calls.length = 0;
    io.on("gh pr edit 9", out(""));
    // #8 is merged, so GitHub no longer lists it
    const second = await pass(io, child);
    expect(second.errors).toEqual([]);
    expect(edits(io)).toEqual([MOVE(9)]);
    expect(deletes(io)).toEqual([DELETE]);
    expect(second.skipped.map((x) => x.pr)).toEqual([9]);
    expect(merges(io)).toEqual([]);
  });

  it("#626: a merge that landed while the command reported failure gets its move at once", async () => {
    const io = openParent(stack(), out("", 1, "HTTP 502"));
    io.on(`gh pr view 8 -R ${PROJ} --json state`, out("MERGED\n"));
    await pass(io, parent, child);
    expect(edits(io)).toEqual([MOVE(9)]);
    expect(deletes(io)).toEqual([DELETE]);
  });

  it("#626: when GitHub does not show that merge yet, a later pass still moves the stacked PR", async () => {
    const io = stack();
    io.on("gh pr merge 8", out("", 1, "HTTP 502")).on(`gh pr view 8 -R ${PROJ} --json state`, out("", 1, "HTTP 502"));
    refs(io, {});
    const first = await pass(io, parent, child);
    expect(first.skipped.map((x) => x.pr)).toEqual([9]);
    expect(edits(io)).toEqual([]);
    refs(io, { "feat/parent": branchRef() });
    io.calls.length = 0;
    await pass(io, child);
    expect(edits(io)).toEqual([MOVE(9)]);
    expect(deletes(io)).toEqual([DELETE]);
    expect(merges(io)).toEqual([]);
  });

  it("#626: one stacked PR that cannot be moved does not stop the others, and the branch stays", async () => {
    const io = stack();
    stackedOn(io, "feat/parent", 9, 10);
    io.on("gh pr edit 9", out("", 1, "HTTP 502"));
    const r = await pass(io, parent);
    expect(edits(io)).toEqual([MOVE(9), MOVE(10)]);
    expect(deletes(io)).toEqual([]);
    expect(r.errors).toEqual([expect.stringMatching(/could not retarget #9 to main: HTTP 502/)]);
    expect(r.errors[0]).not.toContain("#10");
  });

  const LIST = `gh api repos/${PROJ}/pulls?state=open&base=feat%2Fparent&`;
  it.each([
    ["the stacked PRs cannot be listed", (io: Fake) => io.on(LIST, out("", 1, "HTTP 502"))],
    ["the list of stacked PRs is not JSON", (io: Fake) => io.on(LIST, out("<html>"))],
    ["the notice cannot be posted", (io: Fake) => io.on("gh pr comment 8", out("", 1, "HTTP 502"))],
    [
      "the comments cannot be read for the notice",
      (io: Fake) => {
        let read = 0;
        // the first read is the gate's own
        return io.on(`gh api repos/${PROJ}/issues/8/comments`, () => (++read === 2 ? out("", 1, "HTTP 502") : commentPage(review())));
      },
    ],
  ])("#626: not merged when %s", async (_n, broken) => {
    const io = stack();
    broken(io);
    const r = await pass(io, parent);
    expect(merges(io)).toEqual([]);
    expect(r.merged).toEqual([]);
    expect(r.errors).toEqual([expect.stringMatching(/^#8: not merged, /)]);
  });

  it.each([
    ["an owner's notice is not posted again", [notice([9], "OWNER")], 0],
    ["a member's notice is not posted again", [notice([9], "MEMBER")], 0],
    ["a collaborator's notice is not posted again", [notice([9], "COLLABORATOR")], 0],
    ["an outsider's copy of the notice does not stand in for the merger's", [notice([9], "NONE")], 1],
    ["a notice naming only other PRs is not enough", [notice([7, 90])], 1],
    // the query about the branch reads only the last 100, so an older one would leave the branch unmoved
    ["a notice older than the last 100 comments is posted again", [notice([9], "MEMBER"), ...Array.from({ length: 100 }, () => ({ body: "chatter" }))], 1],
  ])("#626: %s", async (_n, said, posts) => {
    const io = stack();
    io.on(`gh api repos/${PROJ}/issues/8/comments`, commentPage(review(), ...said));
    const r = await pass(io, parent);
    expect(r.merged).toEqual([8]);
    expect(comments(io)).toHaveLength(posts);
  });

  it.each([
    ["two notices name both between them", [notice([9]), notice([10])], []],
    ["a PR was stacked since the notice", [notice([9])], [`${NOTICE}: #9, #10.`]],
  ])("#626: with two PRs on the branch, when %s", async (_n, said, lines) => {
    const io = stack();
    stackedOn(io, "feat/parent", 9, 10);
    io.on(`gh api repos/${PROJ}/issues/8/comments`, commentPage(review(), ...said));
    const r = await pass(io, parent);
    expect(r.merged).toEqual([8]);
    expect(comments(io).map((x) => x.split("--body ")[1]!.split("\n")[0])).toEqual(lines);
  });

  it("#626: a PR from the default branch leaves it: no notice, no move, and the PRs into it do not wait", async () => {
    const io = stack();
    io.on("gh api graphql -f query=", out(JSON.stringify({ data: { repository: { defaultBranchRef: { name: "trunk" } } } })));
    stackedOn(io, "trunk", 9);
    io.on(`gh pr view 8 -R ${PROJ} --json baseRefName`, out("release\n")).on(`gh pr view 9 -R ${PROJ} --json baseRefName`, out("trunk\n"));
    const r = await pass(io, pr({ number: 8, headRef: "trunk", baseRef: "release" }), pr({ baseRef: "trunk" }));
    expect(r.errors).toEqual([]);
    expect(r.merged).toEqual([8, 9]);
    expect(merges(io)[0]).toBe(MERGE);
    expect(comments(io)).toEqual([]);
    expect(edits(io)).toEqual([]);
    expect(deletes(io)).toEqual([]);
  });

  it("#626: a PR stacked after the pass listed the PRs still keeps the branch", async () => {
    const io = stack();
    const r = await pass(io, parent);
    expect(r.merged).toEqual([8]);
    expect(merges(io)).toEqual([MERGE]);
    expect(edits(io)).toEqual([MOVE(9)]);
    expect(deletes(io)).toEqual([DELETE]);
  });

  it("#626: a branch GitHub already deleted is no error", async () => {
    const io = stack();
    io.on(DELETE, out("", 1, "gh: Reference does not exist (HTTP 422)"));
    const r = await pass(io, child);
    expect(deletes(io)).toEqual([DELETE]);
    expect(r.errors).toEqual([]);
  });

  it("#626: any other failure to delete the branch is an error", async () => {
    const io = stack();
    io.on(DELETE, out("", 1, "gh: Cannot delete this branch (HTTP 422)"));
    const r = await pass(io, child);
    expect(r.errors).toEqual([expect.stringMatching(/^#8: .*could not delete feat\/parent: .*Cannot delete/)]);
  });

  it("#626: a delete GitHub refuses is noted on the merged PR, and a later pass leaves new PRs on the branch", async () => {
    const io = stack();
    io.on(DELETE, out("", 1, "gh: Cannot delete protected branch (HTTP 422)"));
    await pass(io, child);
    const said = io.calls.filter((c) => c.startsWith(`gh pr comment 8 -R ${PROJ} --body [MERGER] This branch is kept`));
    expect(said).toHaveLength(1);
    // the next pass: GitHub shows that note on #8, and a new PR into the long-lived branch is open
    const note = { body: said[0]!.split(" --body ")[1]!, authorAssociation: "COLLABORATOR" };
    refs(io, { "feat/parent": branchRef({ merged: [mergedPr({ comments: [notice([7]), note] })] }) });
    io.calls.length = 0;
    const r = await pass(io, child);
    expect(edits(io)).toEqual([]);
    expect(deletes(io)).toEqual([]);
    expect(r.merged).toEqual([9]);
    expect(r.errors).toEqual([]);
  });

  it("#626: the next release from a branch whose delete was refused moves and deletes nothing", async () => {
    const io = stack();
    const kept = { body: "[MERGER] This branch is kept: GitHub refused to delete it.", authorAssociation: "COLLABORATOR" };
    // #7 was the last release from feat/parent; the branch has moved on, and #8 is the next one
    refs(io, { "feat/parent": branchRef({ merged: [mergedPr({ number: 7, head: OTHER, comments: [notice([6]), kept] })] }) });
    const r = await pass(io, parent, child);
    expect(merges(io)[0]).toBe(MERGE);
    expect(r.merged).toContain(8);
    expect(io.calls.filter((c) => c.startsWith("gh pr comment 8"))).toEqual([]);
    expect(edits(io)).toEqual([]);
    expect(deletes(io)).toEqual([]);
  });

  it("#626: on a branch that stays, a named PR that cannot be moved waits alone", async () => {
    const io = stack();
    io.on(`gh pr view 8 -R ${PROJ} --json baseRefName`, out("feat/parent\n")).on(MOVE(9), out("", 1, "HTTP 422"));
    stackedOn(io, "feat/parent", 9, 8);
    refs(io, { "feat/parent": branchRef({ tip: OTHER, merged: [mergedPr({ number: 7 })] }) });
    const r = await pass(io, child, pr({ number: 8, baseRef: "feat/parent" }));
    expect(r.merged).toEqual([8]);
    expect(r.skipped.map((s) => s.pr)).toEqual([9]);
  });

  it("#626: a failed move into the default branch does not hold a PR from the default branch", async () => {
    const io = stack();
    io.on(MOVE(9), out("", 1, "HTTP 502")).on(`gh pr view 8 -R ${PROJ} --json baseRefName`, out("release\n"));
    const r = await pass(io, child, pr({ number: 8, headRef: "main", baseRef: "release" }));
    expect(r.merged).toEqual([8]);
  });

  it("#626: a delete that failed for another reason is not taken as a refusal", async () => {
    const io = stack();
    io.on(DELETE, out("", 1, "gh: Server Error (HTTP 502)"));
    await pass(io, child);
    expect(io.calls.filter((c) => c.startsWith("gh pr comment 8"))).toEqual([]);
  });

  it("#626: a branch name with a # is encoded where it is put in a path", async () => {
    const io = stack();
    stackedOn(io, "feat/#12-parent", 9);
    refs(io, { "feat/#12-parent": branchRef() });
    const r = await pass(io, pr({ number: 8, headRef: "feat/#12-parent" }));
    expect(r.errors).toEqual([]);
    expect(io.calls).toContain(`gh api repos/${PROJ}/pulls?state=open&base=feat%2F%2312-parent&per_page=100 --paginate --slurp`);
    expect(edits(io)).toEqual([MOVE(9)]);
    expect(deletes(io)).toEqual([`gh api repos/${PROJ}/git/refs/heads/feat/%2312-parent -X DELETE`]);
  });

  it.each([
    ["pushed to since, with no named PR left on it", branchRef({ tip: OTHER, merged: [mergedPr({ comments: [notice([7])] })] })],
    ["with another PR open from it and no named PR left on it", branchRef({ open: [{ number: 11, isCrossRepository: false }], merged: [mergedPr({ comments: [notice([7])] })] })],
    ["merged with no notice", branchRef({ merged: [mergedPr({ comments: [{ body: "[MERGER] No check has reported.", authorAssociation: "OWNER" }] })] })],
    ["noticed only by an outsider", branchRef({ merged: [mergedPr({ comments: [notice([9], "NONE")] })] })],
    ["merged from a fork", branchRef({ merged: [mergedPr({ fork: true })] })],
  ])("#626: a branch %s is left alone, and the PR on it is judged as usual", async (_n, ref) => {
    const io = stack();
    refs(io, { "feat/parent": ref });
    const r = await pass(io, child);
    expect(edits(io)).toEqual([]);
    expect(deletes(io)).toEqual([]);
    expect(r.merged).toEqual([9]);
  });

  it("#626: the default branch is never moved or deleted", async () => {
    const io = stack();
    refs(io, { main: branchRef({ merged: [mergedPr({ base: "release" })] }) });
    stackedOn(io, "main", 9);
    io.on(`gh pr view 9 -R ${PROJ} --json baseRefName`, out("main\n"));
    const r = await pass(io, pr());
    expect(edits(io)).toEqual([]);
    expect(deletes(io)).toEqual([]);
    expect(r.merged).toEqual([9]);
  });

  it.each([
    ["the query fails", out("", 1, "HTTP 502")],
    ["the answer is not JSON", out("<html>")],
    ["the answer holds no repository", out(JSON.stringify({ data: { repository: null } }))],
  ])("#626: when %s, nothing is merged into the branches asked about", async (_n, answer) => {
    const io = stack();
    io.on("gh api graphql -f query=", answer);
    const r = await pass(io, child, pr({ number: 8, headRef: "feat/other" }));
    expect(merges(io)).toEqual([]);
    expect(r.skipped.map((x) => x.pr)).toEqual([9, 8]);
    expect(r.errors).toHaveLength(1);
  });

  it.each([
    ["a move fails", "gh pr edit 9"],
    ["the PRs cannot be listed", LIST],
  ])("#626: when %s, the PR from the branch they go to is not merged, so that branch is not deleted", async (_n, broken) => {
    const io = stack();
    refs(io, { "feat/parent": branchRef({ merged: [mergedPr({ base: "feat/grand" })] }) });
    io.on(broken, out("", 1, "HTTP 502"));
    const r = await pass(io, pr({ number: 8, headRef: "feat/grand" }), child);
    expect(merges(io)).toEqual([]);
    expect(r.skipped.map((x) => x.pr)).toEqual([8, 9]);
    expect(r.errors).toEqual([expect.stringMatching(/could not retarget .*feat\/grand.*HTTP 502/)]);
  });

  it.each([
    ["only the delete failed", DELETE, false],
    ["that PR is a fork's", "gh pr edit 9", true],
  ])("#626: the PR from the branch they go to is still merged when %s", async (_n, broken, fork) => {
    const io = stack();
    refs(io, { "feat/parent": branchRef({ merged: [mergedPr({ base: "feat/grand" })] }) });
    io.on(broken, out("", 1, "HTTP 502"));
    const r = await pass(io, pr({ number: 8, headRef: "feat/grand", fork }), child);
    expect(r.merged).toEqual([8]);
    expect(r.errors).toHaveLength(1);
  });

  /** #10, on feat/parent too, but stacked after the merge: no notice names it */
  const unnamed = pr({ number: 10, headRef: "fix/issue-13-other", baseRef: "feat/parent" });
  const withUnnamed = (io: Fake) =>
    io.on(`gh api repos/${PROJ}/issues/10/events`, labelledBy("carol")).on(`gh api repos/${PROJ}/issues/10/comments`, commentPage(review())).on(`gh pr view 10 -R ${PROJ} --json baseRefName`, out("feat/parent\n"));

  it.each([
    ["was pushed to after the merge", branchRef({ tip: OTHER })],
    ["has another PR open from it, which only the query shows", branchRef({ open: [{ number: 11, isCrossRepository: false }] })],
  ])("#626: a branch that %s stays: only the named PR is moved off it, and the other may merge into it", async (_n, ref) => {
    const io = withUnnamed(stack());
    stackedOn(io, "feat/parent", 9, 10);
    refs(io, { "feat/parent": ref });
    io.on("gh pr edit 9", out("", 1, "HTTP 502"));
    const first = await pass(io, child, unnamed);
    expect(edits(io)).toEqual([MOVE(9)]);
    // the branch stays, so only #9, which still has to leave it, waits
    expect(first.merged).toEqual([10]);
    expect(first.skipped.map((x) => x.pr)).toEqual([9]);
    expect(deletes(io)).toEqual([]);
    io.on("gh pr edit 9", out(""));
    io.calls.length = 0;
    const second = await pass(io, child);
    expect(edits(io)).toEqual([MOVE(9)]);
    expect(deletes(io)).toEqual([]);
    expect(merges(io)).toEqual([]);
    expect(second.skipped.map((x) => x.pr)).toEqual([9]);
  });

  it("#626: a branch with a PR open from it in the pass's own list is asked about too", async () => {
    const io = stack();
    refs(io, { "feat/parent": branchRef({ open: [{ number: 11, isCrossRepository: false }] }) });
    await pass(io, pr({ number: 11, headRef: "feat/parent" }), child);
    expect(edits(io)).toEqual([MOVE(9)]);
    expect(deletes(io)).toEqual([]);
  });

  it.each([
    ["a fork's", { number: 11, isCrossRepository: true }],
    ["the merged one itself, not yet shown as closed", { number: 8, isCrossRepository: false }],
  ])("#626: an open PR from the branch that is %s does not keep the branch", async (_n, open) => {
    const io = stack();
    refs(io, { "feat/parent": branchRef({ open: [open] }) });
    await pass(io, child);
    expect(edits(io)).toEqual([MOVE(9)]);
    expect(deletes(io)).toEqual([DELETE]);
  });

  it("#626: on a branch that stays, every trusted notice names PRs to move, and no other comment does", async () => {
    const io = stack();
    stackedOn(io, "feat/parent", 9, 10, 12);
    refs(io, { "feat/parent": branchRef({ tip: OTHER, merged: [mergedPr({ comments: [notice([9]), notice([10], "OWNER"), notice([12], "NONE")] })] }) });
    await pass(io, child);
    expect(edits(io)).toEqual([MOVE(9), MOVE(10)]);
    expect(deletes(io)).toEqual([]);
  });

  const older = mergedPr({ number: 5, base: "release" });
  it.each([
    ["merged from the tip", HEAD, [older, mergedPr(), mergedPr({ number: 12, base: "other", head: OTHER }), mergedPr({ number: 13, base: "quiet", comments: [] })]],
    ["of all, when none was merged from the tip", "c".repeat(40), [older, mergedPr(), mergedPr({ number: 13, base: "quiet", comments: [] })]],
  ])("#626: the newest noticed merged PR %s says where the PRs go", async (_n, tip, merged) => {
    const io = stack();
    refs(io, { "feat/parent": branchRef({ tip, merged }) });
    await pass(io, child);
    expect(edits(io)).toEqual([MOVE(9, "main")]);
  });

  it("#626: every page of the stacked list is moved", async () => {
    const io = stack();
    const page = (number: number) => [{ number, base: { ref: "feat/parent" } }];
    io.on(LIST, out(JSON.stringify([page(9), page(10)])));
    await pass(io, child);
    expect(edits(io)).toEqual([MOVE(9), MOVE(10)]);
    expect(deletes(io)).toEqual([DELETE]);
  });

  it("#626: the query asks for the merged and the open PRs of every base branch, and the newest comments", async () => {
    const io = stack();
    refs(io, {});
    await pass(io, parent, child);
    const query = io.calls.find((x) => x.startsWith("gh api graphql -f query=") && !x.startsWith(CLOSED_QUERY))!;
    for (const part of ["states:MERGED", "states:OPEN", "comments(last:100)", "=refs/heads/main", "=refs/heads/feat/parent"]) expect(query).toContain(part);
  });
});

describe("merge gate: after a base change only checks of the new base count (#628)", () => {
  const MOVED = "2026-12-04T09:00:00Z";
  const REOPENED = "2026-12-04T10:05:00Z";
  const OLD = "2026-12-04T08:00:00Z";
  const FRESH = "2026-12-04T10:05:05Z";
  type Check = Pr["checks"][number];
  /** a green pull_request run of job ci in workflow 7, its suite opened before the base change unless said otherwise */
  const run = (o: Partial<Check> = {}): Check => ({ name: "ci", status: "COMPLETED", conclusion: "SUCCESS", workflow: "7", event: "pull_request", suiteAt: OLD, startedAt: o.suiteAt ?? OLD, ...o });
  const fresh = (o: Partial<Check> = {}) => run({ suiteAt: FRESH, ...o });
  const moved = (reopenedAt: string | null = REOPENED) => reads({ reviewPassed: ok({ at: PASSED, by: "carol", retargetedAt: MOVED, reopenedAt }) });
  const after = (ms: number) => ({ ...ctx, now: Date.parse(REOPENED) + ms });
  const SETTLED = after(5 * 60_000);
  const gate = (checks: Check[], reopenedAt: string | null = REOPENED, at = SETTLED) => judge(pr({ checks }), moved(reopenedAt), at);
  const MERGE = { kind: "merge", sha: HEAD };
  const RECHECK = { kind: "recheck", sha: HEAD, since: MOVED };
  const notRun = (jobs: string) => ({ kind: "skip", why: `checks have not run since its base changed (${MOVED}): ${jobs}` });

  it("green checks from before the base change ask for a recheck; nothing changes without one", async () => {
    expect(await gate([run()], null)).toEqual(RECHECK);
    expect(await judge(pr({ checks: [run()] }), reads(), ctx)).toEqual(MERGE);
  });

  it("checks run again after the reopen merge", async () => {
    expect(await gate([run(), fresh()])).toEqual(MERGE);
  });

  it("a re-run of an old run keeps its suite's time, so it does not count, green or red", async () => {
    expect(await gate([run({ startedAt: FRESH })])).toEqual(notRun("ci"));
    expect(await gate([run({ startedAt: FRESH, conclusion: "FAILURE" }), fresh()])).toEqual(MERGE);
  });

  it.each(["push", "workflow_dispatch", "schedule"])("a fresh %s run of the same workflow and job does not stand in for a stale pull_request run", async (event) => {
    expect(await gate([run(), fresh({ event })])).toEqual(notRun("ci"));
  });

  it("checks that test the head alone count however old, but still need the reopen", async () => {
    const push = run({ event: "push" });
    expect(await gate([push], null)).toEqual(RECHECK);
    expect(await gate([push])).toEqual(MERGE);
  });

  it("one workflow run again and another not is not merged", async () => {
    expect(await gate([fresh(), run(), run({ name: "lint", workflow: "8" })])).toEqual(notRun("lint"));
    expect(await gate([fresh(), run({ workflow: "8" })])).toEqual(notRun("ci"));
  });

  it("CI that never ran against the old base is started by closing and reopening before anything is merged", async () => {
    const label = fresh({ name: "review-gate", workflow: "9" });
    expect(await gate([label], null)).toEqual(RECHECK);
    expect(await gate([label], "2026-12-04T08:59:59Z")).toEqual(RECHECK);
    expect(await gate([label], MOVED)).toEqual(RECHECK);
  });

  it("nothing is merged within 5 minutes of the reopen", async () => {
    expect(await gate([fresh()], REOPENED, after(5 * 60_000 - 1))).toEqual({ kind: "skip", why: "reopened less than 5 minutes ago: waiting for its checks to start" });
    expect(await gate([fresh()])).toEqual(MERGE);
  });

  it("failed and running checks that count are skips before anything else", async () => {
    expect(await gate([fresh({ conclusion: "FAILURE" })], null)).toEqual({ kind: "skip", why: "checks failed: ci" });
    expect(await gate([fresh({ conclusion: null, status: "QUEUED" })], null)).toEqual({ kind: "skip", why: "checks still running: ci" });
    expect(await gate([run({ conclusion: "FAILURE" })], null)).toEqual(RECHECK);
  });

  it.each(["push", "workflow_dispatch", "schedule"])("a later green %s run does not hide a failed or running run of the new base", async (event) => {
    const later = fresh({ event, startedAt: "2026-12-04T10:20:00Z", suiteAt: "2026-12-04T10:20:00Z" });
    expect(await gate([run(), fresh({ conclusion: "FAILURE" }), later])).toEqual({ kind: "skip", why: "checks failed: ci" });
    expect(await gate([run(), fresh({ conclusion: null, status: "IN_PROGRESS" }), later])).toEqual({ kind: "skip", why: "checks still running: ci" });
    expect(await gate([fresh(), { ...later, conclusion: "FAILURE" }])).toEqual({ kind: "skip", why: "checks failed: ci" });
  });

  it("a skipped run does not stand in for one that ran, only for one that was skipped too", async () => {
    expect(await gate([run(), fresh({ conclusion: "SKIPPED" })])).toEqual(notRun("ci"));
    expect(await gate([run({ conclusion: "SKIPPED" }), fresh({ conclusion: "SKIPPED" })])).toEqual(MERGE);
    expect(await gate([run({ conclusion: "SKIPPED" }), run(), fresh({ conclusion: "SKIPPED" })])).toEqual(notRun("ci"));
  });

  it.each([
    ["opened in the same second as the base change", { suiteAt: MOVED }],
    ["with no suite time", { suiteAt: null, startedAt: FRESH }],
    ["with a time that cannot be read", { suiteAt: "soon" }],
    ["from no workflow that started before it", { workflow: null, event: null, suiteAt: FRESH, startedAt: OLD }],
  ])("a check %s is old", async (_n, o) => {
    expect(await gate([run(o)])).toEqual(notRun("ci"));
  });

  it("a commit status or another app's check counts by its own start time", async () => {
    const status = { name: "deploy", status: "COMPLETED", conclusion: "SUCCESS" as const, startedAt: OLD };
    expect(await gate([status])).toEqual(notRun("deploy"));
    expect(await gate([{ ...status, startedAt: FRESH }])).toEqual(MERGE);
  });

  it("15 minutes after the reopen, jobs still missing are to be said on the PR", async () => {
    expect(await gate([run()], REOPENED, after(NO_CHECKS_GRACE_MS - 1))).toEqual(notRun("ci"));
    const v = await gate([run()], REOPENED, after(NO_CHECKS_GRACE_MS));
    expect(v).toMatchObject({ ...notRun("ci"), say: expect.stringContaining("push a commit") });
    const say = (v as { say: string }).say;
    expect(say.split("\n")[0]).toContain(`[MERGER] Checks have not run since this PR's base changed (${MOVED})`);
    for (const marker of ["[INTEGRATOR]", "[HIVE-REVIEW]", "[CLAIM]", HEAD, "[MERGER] Closing and reopening"]) expect(say).not.toContain(marker);
  });
});

describe("merge pass: closing and reopening a PR after a base change (#628)", () => {
  const o = { hive: HIVE, repo: PROJ, account: "alice", method: "squash" as const, still: () => true };
  const MOVED = "2026-12-04T09:00:00Z";
  const REOPENED = "2026-12-04T10:05:00Z";
  const NOW = Date.parse("2026-12-04T11:00:00Z");
  const NOTICE = "[MERGER] Closing and reopening to check this against its new base";
  const CLOSE = `gh pr close 9 -R ${PROJ}`;
  const REOPEN = `gh pr reopen 9 -R ${PROJ}`;
  const COMMENT = `gh pr comment 9 -R ${PROJ}`;
  const STATE = `gh pr view 9 -R ${PROJ} --json state --jq .state`;
  type Fake = ReturnType<typeof gh>;
  const green = (suiteAt: string, name = "ci") => ({ name, status: "COMPLETED", conclusion: "SUCCESS" as const, workflow: "7", event: "pull_request", suiteAt, startedAt: suiteAt });
  const stale = pr({ checks: [green("2026-12-04T08:00:00Z")] });
  /** #9's events: moved to another base, passed by carol, and reopened when a time is given */
  const events = (io: Fake, movedAt = MOVED, reopenedAt?: string) =>
    io.on(`gh api repos/${PROJ}/issues/9/events`, out(JSON.stringify([[
      { event: "base_ref_changed", created_at: movedAt },
      { event: "labeled", label: { name: "review-passed" }, actor: { login: "carol" }, created_at: PASSED },
      ...(reopenedAt ? [{ event: "closed", created_at: reopenedAt }, { event: "reopened", created_at: reopenedAt }] : []),
    ]])));
  function retargeted(reopenedAt?: string) {
    const io = gh();
    io.setNow(NOW);
    events(io, MOVED, reopenedAt);
    io.on(STATE, out("OPEN\n")).on("gh pr close", out("")).on("gh pr reopen", out(""));
    return io;
  }
  const pass = (io: Fake, ...prs: Pr[]) => mergePass(io, P, new GhAs(io), { ...o, prs: ok(prs) });
  const writes = (io: Fake) => io.calls.filter((x) => /^gh pr (comment|close|reopen|merge|edit) /.test(x)).map((x) => x.split(" --body ")[0]);
  const bodies = (io: Fake) => io.calls.filter((x) => x.startsWith(COMMENT)).map((x) => x.split(" --body ")[1]!);
  /** the notice this merger posts for #9 */
  const noticeBody = async () => {
    const io = retargeted();
    await pass(io, stale);
    return bodies(io)[0]!;
  };
  const commented = (body: string, at: number, association = "COLLABORATOR") => ({ body, created_at: new Date(at).toISOString(), author_association: association });
  const withComments = (io: Fake, ...more: object[]) => io.on(`gh api repos/${PROJ}/issues/9/comments`, commentPage(review(), ...more));

  it("#628: passed again after a retarget, green checks from before it do not merge it: said, closed, reopened", async () => {
    const io = retargeted();
    const r = await pass(io, stale);
    expect(r.merged).toEqual([]);
    expect(r.errors).toEqual([]);
    expect(writes(io)).toEqual([COMMENT, CLOSE, REOPEN]);
    expect(r.skipped).toEqual([{ pr: 9, why: `not reopened since its base changed (${MOVED}): to be closed and reopened` }]);
    const body = bodies(io)[0]!;
    expect(body.split("\n")[0]).toBe(`${NOTICE}: it changed to main at ${MOVED}.`);
    for (const marker of ["[INTEGRATOR]", "[HIVE-REVIEW]", "[CLAIM]", HEAD]) expect(body).not.toContain(marker);
  });

  it("#628: once reopened it is not closed again, and it merges on the new checks", async () => {
    const io = retargeted(REOPENED);
    io.setNow(Date.parse(REOPENED) + 5 * 60_000);
    const waiting = await pass(io, stale);
    expect(writes(io)).toEqual([]);
    expect(waiting.merged).toEqual([]);
    const r = await pass(io, pr({ checks: [green("2026-12-04T08:00:00Z"), green("2026-12-04T10:05:05Z")] }));
    expect(r.merged).toEqual([9]);
    expect(io.calls).not.toContain(CLOSE);
  });

  it("#628: jobs still missing 15 minutes after the reopen are said once", async () => {
    const io = retargeted(REOPENED);
    io.setNow(Date.parse(REOPENED) + NO_CHECKS_GRACE_MS);
    await pass(io, stale);
    expect(writes(io)).toEqual([COMMENT]);
    withComments(io, { body: bodies(io)[0] });
    io.calls.length = 0;
    const r = await pass(io, stale);
    expect(r.errors).toEqual([]);
    expect(writes(io)).toEqual([]);
  });

  it("#628: a comment about missing jobs that cannot be posted is an error", async () => {
    const io = retargeted(REOPENED);
    io.on("gh pr comment", out("", 1, "HTTP 502"));
    const r = await pass(io, stale);
    expect(r.errors).toEqual([expect.stringMatching(/^#9: .*HTTP 502/)]);
  });

  it("#628: a second base change posts its own notice", async () => {
    const first = await noticeBody();
    const io = retargeted("2026-12-04T09:10:00Z");
    events(io, "2026-12-04T09:30:00Z", "2026-12-04T09:10:00Z");
    withComments(io, commented(first, NOW - 60_000));
    await pass(io, stale);
    expect(writes(io)).toEqual([COMMENT, CLOSE, REOPEN]);
    expect(bodies(io)[0]).not.toBe(first);
  });

  it.each([
    ["the same notice under an hour old does nothing", 3600_000 - 1, "COLLABORATOR", []],
    ["the same notice an hour old is posted again", 3600_000, "COLLABORATOR", [COMMENT, CLOSE, REOPEN]],
    ["an outsider's copy of the notice does not stand in", 60_000, "NONE", [COMMENT, CLOSE, REOPEN]],
  ])("#628: %s", async (_n, age, association, done) => {
    const io = retargeted();
    withComments(io, commented(await noticeBody(), NOW - age, association));
    await pass(io, stale);
    expect(writes(io)).toEqual(done);
  });

  it.each([
    ["the notice cannot be posted", (io: Fake) => io.on("gh pr comment", out("", 1, "HTTP 502")), [COMMENT]],
    ["its state cannot be read", (io: Fake) => io.on(STATE, out("", 1, "HTTP 502")), []],
    [
      "the comments cannot be read",
      (io: Fake) => {
        let read = 0;
        // the first read is the gate's own
        return io.on(`gh api repos/${PROJ}/issues/9/comments`, () => (++read === 2 ? out("", 1, "HTTP 502") : commentPage(review())));
      },
      [],
    ],
    ["it cannot be closed", (io: Fake) => io.on("gh pr close", out("", 1, "HTTP 502")), [COMMENT, CLOSE]],
  ])("#628: when %s, it is an error and the PR is not reopened", async (_n, broken, done) => {
    const io = retargeted();
    broken(io);
    const r = await pass(io, stale);
    expect(writes(io)).toEqual(done);
    expect(r.errors).toEqual([expect.stringMatching(/^#9: .*HTTP 502/)]);
  });

  it.each(["CLOSED", "MERGED"])("#628: a PR read as %s before closing is left alone", async (state) => {
    const io = retargeted();
    io.on(STATE, out(`${state}\n`));
    const r = await pass(io, stale);
    expect(writes(io)).toEqual([]);
    expect(r.errors).toEqual([]);
  });

  it("#628: a close that reported failure but closed the PR is still followed by the reopen", async () => {
    const io = retargeted();
    let read = 0;
    io.on(STATE, () => out(++read === 1 ? "OPEN\n" : "CLOSED\n")).on("gh pr close", out("", 1, "HTTP 502"));
    const r = await pass(io, stale);
    expect(writes(io)).toEqual([COMMENT, CLOSE, REOPEN]);
    expect(r.errors).toEqual([]);
  });

  it("#628: a reopen is tried up to 3 times, 2 seconds apart", async () => {
    const io = retargeted();
    let tries = 0;
    io.on("gh pr reopen", () => (++tries < 3 ? out("", 1, "HTTP 502") : out("")));
    const r = await pass(io, stale);
    expect(tries).toBe(3);
    expect(io.now()).toBe(NOW + 4000);
    expect(r.errors).toEqual([]);
  });

  /** what the query for closed PRs answers */
  const closed = (io: Fake, ...nodes: object[]) => io.on(CLOSED_QUERY, out(JSON.stringify({ data: { repository: { closed: { nodes } } } })));
  /** #9, closed one second after this notice */
  const closedPr = (body: string, c: { noticeAt?: number; closedAt?: number; association?: string; reopenedAt?: number; base?: string } = {}) => {
    const noticeAt = c.noticeAt ?? NOW - 60_000;
    return {
      number: 9,
      closedAt: new Date(c.closedAt ?? noticeAt + 1000).toISOString(),
      baseRefName: c.base ?? "main",
      comments: { nodes: [{ body, createdAt: new Date(noticeAt).toISOString(), authorAssociation: c.association ?? "COLLABORATOR" }] },
      timelineItems: { nodes: c.reopenedAt === undefined ? [] : [{ createdAt: new Date(c.reopenedAt).toISOString() }] },
    };
  };
  const NOTE = `${NOTICE}: it changed to main at ${MOVED}.`;

  it.each([
    ["just closed", {}],
    ["closed 5 minutes after the notice", { closedAt: NOW - 60_000 + 5 * 60_000 }],
    ["reopened only before the notice", { reopenedAt: NOW - 120_000 }],
  ])("#628: a PR the merger's notice closed and nobody reopened, %s, is reopened at the start of a pass", async (_n, c) => {
    const io = retargeted();
    closed(io, closedPr(NOTE, c));
    const r = await pass(io);
    expect(writes(io)).toEqual([REOPEN]);
    expect(r.errors).toEqual([]);
    expect(r.skipNotes).toEqual(["#9 reopened: the merger had closed it and it had stayed closed"]);
  });

  it.each([
    ["closed more than 5 minutes after the notice", NOTE, { closedAt: NOW - 60_000 + 5 * 60_000 + 1 }],
    ["closed before the notice", NOTE, { closedAt: NOW - 60_000 - 1 }],
    ["reopened since", NOTE, { reopenedAt: NOW - 30_000 }],
    ["closed a day ago", NOTE, { noticeAt: NOW - 24 * 3600_000 - 1000 }],
    ["noticed only by an outsider", NOTE, { association: "NONE" }],
    ["closed after another [MERGER] comment", "[MERGER] No check has reported.", {}],
  ])("#628: a PR %s is not reopened", async (_n, body, c) => {
    const io = retargeted();
    closed(io, closedPr(body, c));
    await pass(io);
    expect(writes(io)).toEqual([]);
  });

  it("#628: the reopen is owed also when the open PRs cannot be listed", async () => {
    const io = retargeted();
    closed(io, closedPr(NOTE));
    const r = await mergePass(io, P, new GhAs(io), { ...o, prs: err("HTTP 401") });
    expect(writes(io)).toEqual([REOPEN]);
    expect(r.errors).toEqual(["cannot list PRs: HTTP 401"]);
  });

  it.each([
    ["the query fails", out("", 1, "HTTP 502")],
    ["the answer is not JSON", out("<html>")],
    ["the answer holds no repository", out(JSON.stringify({ data: { repository: null } }))],
    ["the closed PRs cannot be read in it", out(JSON.stringify({ data: { repository: { closed: null } } }))],
    ["the closed PRs are missing from it", out(JSON.stringify({ data: { repository: {} } }))],
  ])("#628: when %s for the closed PRs, that is one error", async (_n, answer) => {
    const io = retargeted();
    io.on(CLOSED_QUERY, answer);
    const r = await pass(io);
    expect(r.errors).toEqual([expect.stringContaining("closed")]);
  });

  it("#628: while the closed PRs cannot be read, a merge that would delete a branch waits: one of them may be based on it", async () => {
    const io = gh();
    io.on(CLOSED_QUERY, out("", 1, "HTTP 502"));
    const r = await pass(io, pr());
    expect(r.merged).toEqual([]);
    expect(writes(io)).toEqual([]);
    expect(r.errors).toEqual([expect.stringContaining("closed"), expect.stringMatching(/^#9: not merged, .*fix\/issue-12-thing/)]);
  });

  it("#628: a PR that cannot be reopened is left to the next pass, said once, and its base branch is not merged away", async () => {
    const io = retargeted();
    // #8 is the PR from #9's base branch
    io.on(`gh api repos/${PROJ}/issues/8/events`, labelledBy("carol")).on(`gh api repos/${PROJ}/issues/8/comments`, commentPage(review()));
    io.on(`gh pr view 8 -R ${PROJ} --json baseRefName`, out("main\n")).on("gh pr reopen", out("", 1, "HTTP 502"));
    const child = { ...stale, baseRef: "feat/grand" };
    const parent = pr({ number: 8, headRef: "feat/grand" });
    const held = [{ pr: 8, why: "PRs still wait for its head branch feat/grand (to be moved to it, or reopened on it), which merging it would delete" }];
    const first = await pass(io, child, parent);
    expect(writes(io)).toEqual([COMMENT, CLOSE, REOPEN, REOPEN, REOPEN]);
    expect(first.errors).toEqual([expect.stringMatching(/^#9: .*left closed.*HTTP 502/)]);
    expect(first.merged).toEqual([]);
    expect(first.skipped.slice(1)).toEqual(held);

    closed(io, closedPr(bodies(io)[0]!, { base: "feat/grand" }));
    io.calls.length = 0;
    const second = await pass(io, parent);
    expect(writes(io)).toEqual([REOPEN, REOPEN, REOPEN, COMMENT]);
    expect(second.errors).toEqual([expect.stringMatching(/^#9: .*left closed.*HTTP 502/)]);
    expect(second.skipped).toEqual(held);
    const asked = bodies(io)[0]!;
    expect(asked.split("\n")[0]).toMatch(/^\[MERGER\] .*reopen/i);
    expect(asked).not.toContain(NOTICE);
    expect(asked).not.toContain(HEAD);

    withComments(io, { body: asked });
    io.calls.length = 0;
    await pass(io, parent);
    expect(writes(io)).toEqual([REOPEN, REOPEN, REOPEN]);

    io.on("gh pr reopen", out(""));
    io.calls.length = 0;
    await pass(io);
    expect(writes(io)).toEqual([REOPEN]);
  });

  it("#628: while the closed PRs cannot be read, a merged branch's stacked PRs are not moved, so a later pass still moves them and deletes it", async () => {
    const io = retargeted();
    io.on(CLOSED_QUERY, out("", 1, "HTTP 502"));
    const merged = { number: 8, baseRefName: "main", headRefOid: HEAD, isCrossRepository: false, comments: { nodes: [{ body: "[MERGER] Open PRs are stacked on this branch: #10.", authorAssociation: "COLLABORATOR" }] } };
    const at = { target: { oid: HEAD }, associatedPullRequests: { nodes: [merged] }, open: { nodes: [] } };
    io.on("gh api graphql -f query=query($owner:String!,$name:String!,$b0", out(JSON.stringify({ data: { repository: { defaultBranchRef: { name: "main" }, b0: at } } })));
    io.on(`gh api repos/${PROJ}/pulls?`, out(JSON.stringify([[{ number: 10, base: { ref: "feat/grand" } }]])));
    const r = await pass(io, pr({ number: 10, baseRef: "feat/grand" }));
    expect(io.calls.filter((x) => x.startsWith("gh pr edit") || x.includes("-X DELETE"))).toEqual([]);
    expect(r.skipped).toEqual([{ pr: 10, why: expect.stringContaining("being moved off that branch") }]);
  });

  it.each([
    ["cannot be reopened", out("", 1, "HTTP 502"), 0],
    ["is reopened", out(""), 1],
  ])("#628: a merged branch that stacked PRs are moved off is not deleted while a closed PR based on it %s", async (_n, answer, deletes) => {
    const io = retargeted();
    closed(io, closedPr(NOTE, { base: "feat/grand" }));
    const merged = { number: 8, baseRefName: "main", headRefOid: HEAD, isCrossRepository: false, comments: { nodes: [{ body: "[MERGER] Open PRs are stacked on this branch: #10.", authorAssociation: "COLLABORATOR" }] } };
    const at = { target: { oid: HEAD }, associatedPullRequests: { nodes: [merged] }, open: { nodes: [] } };
    io.on("gh api graphql -f query=query($owner:String!,$name:String!,$b0", out(JSON.stringify({ data: { repository: { defaultBranchRef: { name: "main" }, b0: at } } })));
    io.on(`gh api repos/${PROJ}/pulls?`, out(JSON.stringify([[{ number: 10, base: { ref: "feat/grand" } }]])));
    io.on("gh pr reopen", answer).on("gh pr edit", out("")).on(`gh api repos/${PROJ}/git/refs/heads/`, out(""));
    await pass(io, pr({ number: 10, baseRef: "feat/grand" }));
    expect(io.calls).toContain(`gh pr edit 10 -R ${PROJ} --base main`);
    expect(io.calls.filter((x) => x.includes("-X DELETE"))).toHaveLength(deletes);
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
  const NOW = 100 * TM_FRESH_MS;
  const ctx = (live: { tm: { login: string; machineId: string; since: number } | null } | null, age = 0) => ({ machine, hive, live: live && { ...live, receivedAt: NOW - age }, paths: P, accounts: ["alice"], now: NOW });
  const mine = { tm: { login: "alice", machineId: "m-1", since: 0 } };

  it("starts nothing without the hub's word, or on another machine", () => {
    expect(launch(ctx(null))).toEqual([]);
    expect(launch(ctx({ tm: { login: "alice", machineId: "m-2", since: 0 } }))).toEqual([]);
  });

  // #679: a machine that stopped hearing from the hub went on merging as the triagemaster's after the hub had named another
  it("starts nothing on a live state too old to be the hub's word, and keeps its mergers over a few missed ticks", () => {
    expect(launch(ctx(mine, TM_FRESH_MS + 1))).toEqual([]);
    expect(launch(ctx(mine, 2 * TICK_MS))).toHaveLength(2);
    expect(launch(ctx(mine, -TM_FRESH_MS - 1))).toEqual([]);
  });

  // #367: pausing stops new work, not finished work; claude-hive #352 passed review and sat unmerged while paused
  it("on the TM's machine: one merger per project, paused ones included, as the TM", () => {
    const c = launch(ctx({ tm: { login: "alice", machineId: "m-1", since: 0 } }));
    expect(c.map((x) => x.id)).toEqual([`merger:${HIVE}:${PROJ}`, `merger:${HIVE}:acme/paused`]);
    expect(c[0]!.args).toEqual(["/cli.js", "merger", HIVE, PROJ, "alice"]);
  });

  // the merger outlives a dead or hung daemon, so it asks for itself (#679)
  it("the merger is the triagemaster's only on a fresh word naming this machine and its own account", () => {
    const io = world(hiveFiles());
    const say = (machineId: string, login: string, age: number) => writeJson(io, P.live(HIVE), { tm: { login, machineId, since: 0 }, receivedAt: io.now() - age });
    expect(stillTriagemaster(io, P, HIVE, "alice")).toBe(false);
    say("m-1", "alice", 0);
    expect(stillTriagemaster(io, P, HIVE, "alice")).toBe(true);
    say("m-1", "alice", TM_FRESH_MS + 1);
    expect(stillTriagemaster(io, P, HIVE, "alice")).toBe(false);
    say("m-2", "alice", 0);
    expect(stillTriagemaster(io, P, HIVE, "alice")).toBe(false);
    say("m-1", "bob", 0);
    expect(stillTriagemaster(io, P, HIVE, "alice")).toBe(false);
  });

  async function p02(liveTm: { login: string; machineId: string } | null | undefined, running: boolean, age = 0) {
    const io = world(hiveFiles());
    if (liveTm !== undefined) writeJson(io, P.live(HIVE), { tm: liveTm && { ...liveTm, since: 0 }, receivedAt: io.now() - age });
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

  it("P02: an old live state is UNKNOWN with no merger, and FAIL with one still running (#679)", async () => {
    const stale = TM_FRESH_MS + 1;
    expect((await p02({ login: "alice", machineId: "m-1" }, false, stale)).status).toBe("UNKNOWN");
    expect((await p02({ login: "alice", machineId: "m-1" }, true, stale)).status).toBe("FAIL");
    expect((await p02({ login: "bob", machineId: "m-2" }, false, stale)).status).toBe("PASS");
  });
});
