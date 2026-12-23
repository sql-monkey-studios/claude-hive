import { describe, expect, it } from "vitest";
import { runChecks } from "../src/checks/rules.js";
import { gatherFacts } from "../src/checks/gather.js";
import { loadMachine } from "../src/config/load.js";
import { out } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { writeJson } from "../src/io/types.js";
import { mergerStateFile } from "../src/merge.js";
import { checksDoneAndGreen, fetchProject, readTracker, reviewedHead, trackerFor, type Pr, projectQuery } from "../src/tracker.js";
import { HIVE, P, PROJ, graphqlRepo, hiveFiles, world } from "./helpers.js";

const target = { node: "/usr/bin/node", cli: "/c.js", logFile: "/l" };

describe("reviewedHead: the commit a findings comment says it reviewed (#620)", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";

  it.each([
    ["the line after the marker", `[HIVE-REVIEW]\nHead: ${sha}\nNo blocking findings.`],
    ["CRLF line ends", `[HIVE-REVIEW]\r\nHead: ${sha}\r\nNo blocking findings.`],
    ["blank lines after the marker", `[HIVE-REVIEW]\n\n  \nHead: ${sha}`],
    ["backticks round the sha", `[HIVE-REVIEW]\nHead: \`${sha}\`\n`],
    ["upper case, returned in lower case", `[HIVE-REVIEW]\nHead: ${sha.toUpperCase()}`],
  ])("reads %s", (_n, body) => {
    expect(reviewedHead(body)).toBe(sha);
  });

  it.each([
    ["no Head line", "[HIVE-REVIEW]\nNo blocking findings."],
    ["only the marker", "[HIVE-REVIEW]"],
    ["a short sha", `[HIVE-REVIEW]\nHead: ${sha.slice(0, 8)}`],
    ["a sha too long", `[HIVE-REVIEW]\nHead: ${sha}0`],
    ["a Head line further down", `[HIVE-REVIEW]\nBlocking:\nHead: ${sha}`],
    ["text after the sha", `[HIVE-REVIEW]\nHead: ${sha} and later commits`],
    ["no marker", `Head: ${sha}`],
    ["a marker that is not the whole first line", `[HIVE-REVIEW] findings\nHead: ${sha}`],
    ["a quoted marker", `> [HIVE-REVIEW]\nHead: ${sha}`],
  ])("is null for %s", (_n, body) => {
    expect(reviewedHead(body)).toBeNull();
  });
});

describe("tracker", () => {
  it("reads PRs with their checks, issues and main's state", async () => {
    const io = world();
    io.on("gh api graphql", out(JSON.stringify(graphqlRepo({ mainState: "FAILURE", prs: [{ number: 7, labels: ["p1"], checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] }], issues: [{ number: 3 }] }))));
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.mainState).toBe("FAILURE");
    expect(r.value.prs[0]).toMatchObject({ number: 7, labels: ["p1"], headSha: "sha7", checks: [{ name: "ci", conclusion: "SUCCESS" }] });
    expect(r.value.issues.map((i) => i.number)).toEqual([3]);
  });

  it("#415: reads each PR's and issue's newest comment author, so the wake gate can skip the account's own", async () => {
    const io = world();
    const c = { author: "bob", updatedAt: "2026-12-08T10:00:00Z" };
    io.on("gh api graphql", out(JSON.stringify(graphqlRepo({ prs: [{ number: 7, lastComment: c }, { number: 8 }], issues: [{ number: 3, lastComment: c }, { number: 4 }] }))));
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.prs.map((p) => p.lastComment)).toEqual([c, null]);
    expect(r.value.issues.map((i) => i.lastComment)).toEqual([c, null]);
  });

  it("#492: reads each PR's closing links (by the repo's name on GitHub, so a transferred repo still works); a fork's PR closes nothing", async () => {
    const io = world();
    io.on("gh api graphql", out(JSON.stringify(graphqlRepo({ prs: [{ number: 7, closes: [3, 4] }, { number: 8 }, { number: 9, closes: [3], fork: true }] }))));
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.prs.map((p) => p.closes)).toEqual([[3, 4], [], []]);
    expect(r.value.prs.map((p) => p.fork)).toEqual([false, false, true]);
  });

  it("#492: reads which accounts commented [HANDOVER] on an issue", async () => {
    const io = world();
    const h = (author: string, body: string) => ({ author, body });
    io.on("gh api graphql", out(JSON.stringify(graphqlRepo({ issues: [{ number: 3, handovers: [h("Alice", "[HANDOVER] pushed 1-x"), h("bob", "hi"), h("carol", "see [HANDOVER] later")] }, { number: 4 }] }))));
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.issues.map((i) => i.handedOver)).toEqual([["alice"], []]);
  });

  it("#417: reads the newest merged PRs once, on the first page, and calls an answer without them an error", async () => {
    const io = world();
    let call = 0;
    const merged = [{ number: 9, mergedAt: "2026-12-04T10:00:00Z", labels: ["review-passed"], mergedBy: "tm" }];
    io.on("gh api graphql", () => out(JSON.stringify(call++ === 0 ? graphqlRepo({ prs: [{ number: 1 }], morePrs: true, merged }) : graphqlRepo({ prs: [{ number: 2 }] }))));
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.merged).toEqual([{ number: 9, author: "alice", mergedBy: "tm", mergedAt: "2026-12-04T10:00:00Z", baseRef: "main", labels: ["review-passed"] }]);
    const queries = io.calls.filter((c) => c.startsWith("gh api graphql"));
    expect(queries[0]).toContain("states: MERGED");
    expect(queries[1]).not.toContain("states: MERGED");

    const io2 = world();
    const answer = graphqlRepo() as { data: { repository: Record<string, unknown> } };
    delete answer.data.repository.merged;
    io2.on("gh api graphql", out(JSON.stringify(answer)));
    const r2 = await fetchProject(new GhAs(io2), "alice", PROJ);
    expect(r2.ok).toBe(false);
  });

  it("follows pagination instead of stopping at 100", async () => {
    const io = world();
    let call = 0;
    io.on("gh api graphql", () => out(JSON.stringify(call++ === 0 ? graphqlRepo({ prs: [{ number: 1 }], morePrs: true }) : graphqlRepo({ prs: [{ number: 2 }] }))));
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    expect(r.ok && r.value.prs.map((p) => p.number)).toEqual([1, 2]);
  });

  it("a GraphQL error is an error, not an empty project", async () => {
    const io = world();
    io.on("gh api graphql", out(JSON.stringify({ errors: [{ message: "API rate limit exceeded" }] })));
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("rate limit");
  });

  it("reuses a fresh snapshot and refetches a stale one", async () => {
    const io = world();
    await trackerFor(io, P, HIVE, [PROJ], "alice");
    const n = io.calls.filter((c) => c.startsWith("gh api graphql")).length;
    await trackerFor(io, P, HIVE, [PROJ], "alice");
    expect(io.calls.filter((c) => c.startsWith("gh api graphql")).length).toBe(n);
    io.setNow(io.now() + 4 * 60_000);
    await trackerFor(io, P, HIVE, [PROJ], "alice");
    expect(io.calls.filter((c) => c.startsWith("gh api graphql")).length).toBe(n + 1);
    expect(readTracker(io, P, HIVE)?.fetchedAt).toBe(io.now());
  });

  it("#452: a failed read is retried once, and a one-off failure leaves no failed project", async () => {
    const io = world();
    let call = 0;
    io.on("gh api graphql", () => (call++ === 0 ? out("", 1, "HTTP 502") : out(JSON.stringify(graphqlRepo()))));
    const lines: string[] = [];
    const snap = await trackerFor(io, P, HIVE, [PROJ], "alice", undefined, (l) => lines.push(l));
    expect(snap.projects[PROJ]?.ok).toBe(true);
    expect(snap.failedSince).toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("retry worked");
  });

  it("#452: a read that keeps failing is logged once per change of error, with its start time kept, and a good read is logged", async () => {
    const io = world();
    let fail: string | null = "HTTP 502";
    io.on("gh api graphql", () => (fail ? out("", 1, fail) : out(JSON.stringify(graphqlRepo()))));
    const lines: string[] = [];
    const read = () => trackerFor(io, P, HIVE, [PROJ], "alice", 0, (l) => lines.push(l));
    const a = await read();
    const t0 = a.failedSince?.[PROJ];
    expect(t0).toBeGreaterThan(0);
    expect(a.projects[PROJ]).toMatchObject({ ok: false });
        expect(lines).toEqual([expect.stringContaining(`tracker ${PROJ}: unreadable:`)]);
    expect(lines[0]).toContain("HTTP 502");
    io.setNow(io.now() + 60_000);
    const b = await read();
    expect(lines).toHaveLength(1); // same error: not logged again
    expect(b.failedSince?.[PROJ]).toBe(t0); // the failure began at the first read
    fail = "HTTP 504";
    io.setNow(io.now() + 60_000);
    await read();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("HTTP 504");
    fail = null;
    io.setNow(io.now() + 60_000);
    const c = await read();
    expect(c.projects[PROJ]?.ok).toBe(true);
    expect(c.failedSince).toBeUndefined();
    expect(lines[2]).toContain("readable again");
  });

  it("never calls a PR green while any check is still running", () => {
    const pr = { checks: [{ name: "a", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "shard-3", status: "QUEUED", conclusion: null }] } as Pr;
    expect(checksDoneAndGreen(pr)).toMatchObject({ done: false, green: true, pending: ["shard-3"] });
    pr.checks[1] = { name: "shard-3", status: "COMPLETED", conclusion: "TIMED_OUT" };
    expect(checksDoneAndGreen(pr)).toMatchObject({ done: true, green: false, failed: ["shard-3"] });
  });

  it("#560: a check run GitHub left IN_PROGRESS with a conclusion and a completedAt is finished; one with no conclusion still holds the merge", () => {
    const stuck = { name: "recorder", status: "IN_PROGRESS", conclusion: "SUCCESS" as const, completedAt: "2026-12-16T02:49:17Z" };
    const ci = { name: "ci", status: "COMPLETED", conclusion: "SUCCESS" as const };
    expect(checksDoneAndGreen({ checks: [ci, stuck] } as Pr)).toEqual({ done: true, green: true, pending: [], failed: [] });
    expect(checksDoneAndGreen({ checks: [ci, { ...stuck, conclusion: null, completedAt: null }] } as Pr)).toMatchObject({ done: false, pending: ["recorder"] });
    expect(checksDoneAndGreen({ checks: [ci, { ...stuck, completedAt: null }] } as Pr)).toMatchObject({ done: false, pending: ["recorder"] });
    expect(checksDoneAndGreen({ checks: [ci, { ...stuck, conclusion: "FAILURE" as const }] } as Pr)).toMatchObject({ done: true, green: false, failed: ["recorder"] });
  });

  it("#560: reads each check run's completedAt and when review-passed went on (only while the label is on)", async () => {
    const io = world();
    io.on("gh api graphql", out(JSON.stringify(graphqlRepo({ prs: [
      { number: 7, labels: ["review-passed"], reviewPassedAt: "2026-12-16T02:53:00Z", checks: [{ name: "recorder", status: "IN_PROGRESS", conclusion: "SUCCESS", completedAt: "2026-12-16T02:49:17Z" }] },
      { number: 8, reviewPassedAt: "2026-12-16T02:53:00Z" },
    ] }))));
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.prs.map((p) => p.reviewPassedAt)).toEqual(["2026-12-16T02:53:00Z", null]);
    expect(r.value.prs[0]?.checks[0]).toMatchObject({ completedAt: "2026-12-16T02:49:17Z" });
  });

  it("#610: reads when the head arrived and, while review-blocked is on, the newest of its label event and [HIVE-REVIEW] comment", async () => {
    const io = world();
    const labels = ["review-blocked"];
    const reviewBlockedAt = "2026-12-16T02:00:00Z";
    const verdict = (createdAt: string, body = "[HIVE-REVIEW]\nBlocking:\n- fix x") => ({ createdAt, body });
    io.on("gh api graphql", out(JSON.stringify(graphqlRepo({ prs: [
      { number: 1, labels, reviewBlockedAt, headCommittedAt: "2026-12-16T01:00:00Z" },
      { number: 2, labels, reviewBlockedAt, headCommittedAt: "2026-12-16T01:00:00Z", checkSuitesAt: ["2026-12-16T03:30:00Z", "2026-12-16T02:30:00Z"], comments: [verdict("2026-12-16T03:00:00Z"), verdict("2026-12-16T04:00:00Z", "pushed a fix for [HIVE-REVIEW]"), verdict("2026-12-16T05:00:00Z", "[HIVE-REVIEW] findings fixed")] },
      { number: 3, labels, reviewBlockedAt, headCommittedAt: "2026-12-16T05:00:00Z", checkSuitesAt: ["2026-12-16T02:30:00Z"], comments: [verdict("2026-12-16T01:00:00Z")] },
      { number: 4, reviewBlockedAt, comments: [verdict("2026-12-16T03:00:00Z")] },
      { number: 5, labels },
    ] }))));
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.prs.map((p) => p.reviewedAt)).toEqual([reviewBlockedAt, "2026-12-16T03:00:00Z", reviewBlockedAt, null, null]);
    expect(r.value.prs.map((p) => p.headPushedAt)).toEqual(["2026-12-16T01:00:00Z", "2026-12-16T02:30:00Z", "2026-12-16T05:00:00Z", null, null]);
    // the fake answers whatever is asked, so check the query asks for both
    expect(projectQuery("o", "n", null, null)).toContain("committedDate");
    expect(projectQuery("o", "n", null, null)).toContain("checkSuites(");
    expect(projectQuery("o", "n", null, null)).toContain("reviewMarks: comments(");
  });

  it("#628: reads when each check's suite was opened and the event that ran it, and when a commit status was set", async () => {
    const io = world();
    const answer = graphqlRepo({ prs: [{ number: 7 }] });
    const rollup = answer.data.repository.pullRequests.nodes[0]!.commits.nodes[0]!.commit;
    Object.assign(rollup, { statusCheckRollup: { state: "SUCCESS", contexts: { pageInfo: { hasNextPage: false }, nodes: [
      { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-16T03:00:00Z", completedAt: "2026-12-16T03:05:00Z", checkSuite: { createdAt: "2026-12-16T02:00:00Z", workflowRun: { event: "pull_request", workflow: { databaseId: 7 } } } },
      { __typename: "CheckRun", name: "app", status: "QUEUED", conclusion: null, checkSuite: { createdAt: "2026-12-16T02:00:00Z", workflowRun: null } },
      { __typename: "StatusContext", context: "deploy", state: "SUCCESS", createdAt: "2026-12-16T04:00:00Z" },
    ] } } });
    io.on("gh api graphql", out(JSON.stringify(answer)));
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.prs[0]?.checks).toMatchObject([
      { name: "ci", startedAt: "2026-12-16T03:00:00Z", suiteAt: "2026-12-16T02:00:00Z", event: "pull_request", workflow: "7" },
      { name: "app", suiteAt: "2026-12-16T02:00:00Z", event: null, workflow: null },
      { name: "deploy", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-16T04:00:00Z" },
    ]);
    const query = projectQuery("o", "n", null, null);
    expect(query).toContain("checkSuite { createdAt workflowRun { event workflow { databaseId } } }");
    expect(query).toContain("... on StatusContext { context state createdAt }");
  });

  it("judges only the newest run of each check name (#432: a stale failed review-gate run blocked pickfight#1370)", () => {
    const old = { name: "review-passed", status: "COMPLETED", conclusion: "FAILURE" as const, startedAt: "2026-12-08T16:40:42Z", workflow: "7" };
    const newer = { name: "review-passed", status: "COMPLETED", conclusion: "SUCCESS" as const, startedAt: "2026-12-08T16:58:18Z", workflow: "7" };
    const ci = { name: "ci", status: "COMPLETED", conclusion: "SUCCESS" as const, startedAt: "2026-12-08T16:22:14Z" };
    // old failure listed after the newer success, as GitHub's rollup can order them
    expect(checksDoneAndGreen({ checks: [ci, newer, old] } as Pr)).toEqual({ done: true, green: true, pending: [], failed: [] });
    // newer failure beats an older success
    const newFail = { ...old, startedAt: "2026-12-08T17:00:00Z" };
    expect(checksDoneAndGreen({ checks: [ci, newer, newFail] } as Pr)).toMatchObject({ green: false, failed: ["review-passed"] });
    // a queued re-run (not started yet) is the newest: pending, not green on the old success
    const queued = { name: "review-passed", status: "QUEUED", conclusion: null, startedAt: null, workflow: "7" };
    expect(checksDoneAndGreen({ checks: [ci, queued, newer] } as Pr)).toMatchObject({ done: false, green: true, pending: ["review-passed"] });
    // two runs started in the same second: the failed one wins, in either order
    const tie = { ...old, startedAt: newer.startedAt };
    expect(checksDoneAndGreen({ checks: [tie, newer] } as Pr)).toMatchObject({ green: false });
    expect(checksDoneAndGreen({ checks: [newer, tie] } as Pr)).toMatchObject({ green: false });
  });

  it("never collapses a commit status or a run from no known workflow into a same-named check (#432)", () => {
    const status = { name: "build", status: "COMPLETED", conclusion: "FAILURE" as const };
    const external = { name: "build", status: "COMPLETED", conclusion: "FAILURE" as const, startedAt: "2026-12-08T16:00:00Z", workflow: null };
    const actions = { name: "build", status: "COMPLETED", conclusion: "SUCCESS" as const, startedAt: "2026-12-08T17:00:00Z", workflow: "7" };
    expect(checksDoneAndGreen({ checks: [status, actions] } as Pr)).toMatchObject({ green: false, failed: ["build"] });
    expect(checksDoneAndGreen({ checks: [external, actions] } as Pr)).toMatchObject({ green: false, failed: ["build"] });
  });

  it("keeps two workflows' jobs of one name apart: a failure in one is not hidden by the other (#432)", () => {
    const a = { name: "build", status: "COMPLETED", conclusion: "FAILURE" as const, startedAt: "2026-12-08T16:00:00Z", workflow: "1" };
    const b = { name: "build", status: "COMPLETED", conclusion: "SUCCESS" as const, startedAt: "2026-12-08T17:00:00Z", workflow: "2" };
    expect(checksDoneAndGreen({ checks: [a, b] } as Pr)).toMatchObject({ green: false, failed: ["build"] });
  });

  it("reads each check run's start time so the merger can pick the newest (#432)", async () => {
    const io = world();
    const checks = [
      { name: "review-passed", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-08T16:58:18Z", workflow: "414040685" },
      { name: "review-passed", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-12-08T16:40:42Z", workflow: "414040685" },
    ];
    io.on("gh api graphql", out(JSON.stringify(graphqlRepo({ prs: [{ number: 1370, labels: ["review-passed"], checks }] }))));
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.prs[0].checks.map((c) => c.startedAt)).toEqual(["2026-12-08T16:58:18Z", "2026-12-08T16:40:42Z"]);
    expect(r.value.prs[0].checks.map((c) => c.workflow)).toEqual(["414040685", "414040685"]);
    expect(checksDoneAndGreen(r.value.prs[0])).toMatchObject({ done: true, green: true });
    expect(io.calls.find((c) => c.startsWith("gh api graphql"))).toContain("startedAt");
    expect(io.calls.find((c) => c.startsWith("gh api graphql"))).toContain("databaseId");
  });
});

describe("checks P06, P07 and P09", () => {
  async function results(answer: object) {
    const io = world(hiveFiles());
    io.on("gh api graphql", out(JSON.stringify(answer)));
    return runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target));
  }
  const one = (rs: { id: string; status: string; detail: string }[], id: string) => rs.find((r) => r.id === id)!;

  it("P06 fails when main is red", async () => {
    expect(one(await results(graphqlRepo({ mainState: "FAILURE" })), "P06").status).toBe("FAIL");
    expect(one(await results(graphqlRepo({ mainState: null })), "P06").status).toBe("PASS");
  });

  it("P07 fails on a PR waiting on the gate over 2 h, not on drafts, bots or labelled ones", async () => {
    const rs = await results(graphqlRepo({ prs: [{ number: 1, createdAt: "2026-12-04T09:00:00Z" }, { number: 2, isDraft: true, createdAt: "2026-12-04T09:00:00Z" }, { number: 3, author: "dependabot[bot]", createdAt: "2026-12-04T09:00:00Z" }, { number: 4, labels: ["review-passed"], createdAt: "2026-12-04T09:00:00Z" }, { number: 5, createdAt: "2026-12-04T11:30:00Z" }] }));
    expect(one(rs, "P07")).toMatchObject({ status: "FAIL", detail: expect.stringMatching(/#1$/) });
  });

  it("#663: P07 counts a former draft's wait from when it was marked ready, not from when it was opened", async () => {
    const opened = "2026-12-03T08:00:00Z";
    const justReady = await results(graphqlRepo({ prs: [{ number: 1, createdAt: opened, readiedAt: "2026-12-04T11:58:00Z" }] }));
    expect(one(justReady, "P07").status).toBe("PASS");
    const waited = await results(graphqlRepo({ prs: [{ number: 1, createdAt: opened, readiedAt: "2026-12-04T09:00:00Z" }, { number: 2, createdAt: opened }] }));
    expect(one(waited, "P07")).toMatchObject({ status: "FAIL", detail: expect.stringMatching(/over 2 h: #1, #2$/) });
  });

  it("#560: P07 fails on a PR reviewed over 2 h ago and still open, names the merger's last skip reason, and passes once it merges", async () => {
    const stuck = { number: 1, labels: ["review-passed"], createdAt: "2026-12-04T08:00:00Z", reviewPassedAt: "2026-12-04T09:00:00Z" };
    const fresh = { number: 2, labels: ["review-passed"], createdAt: "2026-12-04T08:00:00Z", reviewPassedAt: "2026-12-04T11:30:00Z" };
    const blocked = { number: 3, labels: ["review-passed", "review-blocked"], createdAt: "2026-12-04T08:00:00Z", reviewPassedAt: "2026-12-04T09:00:00Z" };
    const conflicting = { number: 4, labels: ["review-passed"], mergeable: "CONFLICTING", createdAt: "2026-12-04T08:00:00Z", reviewPassedAt: "2026-12-04T09:00:00Z" };
    const io = world(hiveFiles());
    io.on("gh api graphql", out(JSON.stringify(graphqlRepo({ prs: [stuck, fresh, blocked, conflicting] }))));
    writeJson(io, mergerStateFile(P, HIVE, PROJ), { asked: {}, last: { at: 0, merged: [], asked: [], skipped: [{ pr: 1, why: "checks still running: recorder" }], errors: [] } });
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target));
    const p07 = one(rs, "P07");
    expect(p07.status).toBe("FAIL");
    expect(p07.detail).toContain("#1 (checks still running: recorder)");
    expect(p07.detail).not.toMatch(/#[234]/);

    writeJson(io, mergerStateFile(P, HIVE, PROJ), { asked: {}, last: { at: 0, merged: [], asked: [], skipped: [], errors: ["#1: merge refused: base branch was modified"] } });
    const again = await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target);
    expect(one(runChecks(again), "P07").detail).toContain("#1 (merge refused: base branch was modified)");

    const merged = await results(graphqlRepo({ prs: [fresh, blocked, conflicting] }));
    expect(one(merged, "P07").status).toBe("PASS");
  });

  it("an unreadable tracker makes P06, P07 and P09 UNKNOWN", async () => {
    const rs = await results({ errors: [{ message: "Bad credentials" }] });
    expect(one(rs, "P06").status).toBe("UNKNOWN");
    expect(one(rs, "P07").status).toBe("UNKNOWN");
    expect(one(rs, "P09").status).toBe("UNKNOWN");
  });

  it("P09 (#417) fails on a PR merged in the last 24 h without review-passed, or still review-blocked", async () => {
    const recent = "2026-12-04T10:00:00Z";
    const rs = await results(
      graphqlRepo({
        merged: [
          { number: 1, mergedAt: recent, labels: ["review-passed"] },
          { number: 2, mergedAt: recent, labels: [], mergedBy: "dev" },
          { number: 3, mergedAt: recent, labels: ["review-passed", "review-blocked"], mergedBy: "dev" },
          { number: 4, mergedAt: "2026-12-03T11:00:00Z", labels: [] },
          { number: 5, mergedAt: recent, labels: [], author: "dependabot[bot]" },
          { number: 6, mergedAt: recent, labels: [], baseRef: "release" },
        ],
      }),
    );
    expect(one(rs, "P09")).toMatchObject({ status: "FAIL", detail: expect.stringMatching(/^merged without passing review: #2 \(by dev\), #3 \(by dev, review-blocked\);/) });
  });

  it("P09 passes once the TM labels the merged PR review-passed after the fact", async () => {
    const rs = await results(graphqlRepo({ merged: [{ number: 2, mergedAt: "2026-12-04T10:00:00Z", labels: ["review-passed"], mergedBy: "dev" }] }));
    expect(one(rs, "P09").status).toBe("PASS");
  });
});
