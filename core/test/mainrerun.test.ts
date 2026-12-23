// #461: a red main whose runs died before any step ran is re-run once, not fired on
import { describe, expect, it } from "vitest";
import { runChecks } from "../src/checks/rules.js";
import { gatherFacts } from "../src/checks/gather.js";
import { tick } from "../src/daemon.js";
import { loadMachine } from "../src/config/load.js";
import { out } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { fetchProject, jobDiedInSetup, rerunnable } from "../src/tracker.js";
import { P, PROJ, graphqlRepo, hiveFiles, world } from "./helpers.js";

const target = { node: "/usr/bin/node", cli: "/c.js", logFile: "/l" };
const opts = { release: "v2.0.0", bootTarget: target, launchers: [], coexist: false };
const live = (machineId: string, receivedAt = 0) => ({ tm: { login: "alice", machineId, since: 0 }, receivedAt });

const step = (name: string, conclusion: string | null) => ({ name, conclusion });
/** Docker Hub answered 504 while the job pulled its container */
const SETUP_STEPS = [step("Set up job", "success"), step("Initialize containers", "failure"), step("Run actions/checkout@v4", "skipped"), step("Complete job", "success")];
const REAL_STEPS = [step("Set up job", "success"), step("Run actions/checkout@v4", "success"), step("Run tests", "failure"), step("Complete job", "success")];
const PASSED = { conclusion: "success", runner_name: "GitHub Actions 2", steps: [step("Set up job", "success"), step("Run tests", "success")] };
/** #651, claude-hive run 51345008234: no hosted macOS runner took the job, so it was cancelled with no steps and no runner */
const UNACQUIRED = { conclusion: "cancelled", runner_name: "", labels: ["macos-15"], steps: [] };

interface RunSpec {
  id: number;
  workflow?: number;
  conclusion?: string;
  attempt?: number;
  steps?: { name: string; conclusion: string | null }[];
  updatedAt?: string;
  /** the run's jobs as GitHub lists them; default: one failed job with `steps` */
  jobs?: { conclusion: string; runner_name?: string; labels?: string[]; steps: { name: string; conclusion: string | null }[] }[];
  /** GitHub's `total_count`, when the run has more jobs than the page lists */
  total?: number;
}

/** a repository whose main is red at abc1234def with these runs; the re-run calls are recorded in io.calls */
function redMain(runs: RunSpec[]) {
  const io = world(hiveFiles());
  io.on("gh api graphql", out(JSON.stringify(graphqlRepo({ mainState: "FAILURE" }))));
  io.on(
    `gh api repos/${PROJ}/actions/runs?head_sha=abc1234def`,
    out(
      JSON.stringify({
        workflow_runs: runs.map((r) => ({
          id: r.id,
          workflow_id: r.workflow ?? r.id,
          run_number: r.id,
          name: `wf${r.workflow ?? r.id}`,
          conclusion: r.conclusion ?? "failure",
          run_attempt: r.attempt ?? 1,
          updated_at: r.updatedAt ?? new Date(io.now() - 60_000).toISOString(),
        })),
      }),
    ),
  );
  for (const r of runs) io.on(`gh api repos/${PROJ}/actions/runs/${r.id}/jobs`, out(JSON.stringify({ total_count: r.total, jobs: r.jobs ?? [{ conclusion: "failure", steps: r.steps ?? SETUP_STEPS }] })));
  io.on("gh run rerun", out(""));
  return io;
}

const p06 = async (io: ReturnType<typeof world>) => runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)).find((r) => r.id === "P06")!;
const reruns = (io: ReturnType<typeof world>) => io.calls.filter((c) => c.startsWith("gh run rerun"));

describe("jobDiedInSetup", () => {
  it("is true for a job that failed in Set up job or Initialize containers, or has no steps", () => {
    expect(jobDiedInSetup(SETUP_STEPS)).toBe(true);
    expect(jobDiedInSetup([step("Set up job", "failure")])).toBe(true);
    expect(jobDiedInSetup([])).toBe(true);
  });
  it("is false once any real step ran, pass or fail", () => {
    expect(jobDiedInSetup(REAL_STEPS)).toBe(false);
    expect(jobDiedInSetup([step("Set up job", "success"), step("Run actions/checkout@v4", "success"), step("Build", "cancelled")])).toBe(false);
  });
});

describe("tracker: why main is red", () => {
  it("reads the newest run of each workflow and whether it died in setup", async () => {
    const io = redMain([{ id: 1, workflow: 7, steps: REAL_STEPS }, { id: 2, workflow: 7 }, { id: 3, workflow: 8, steps: REAL_STEPS, attempt: 2 }]);
    const r = await fetchProject(new GhAs(io), "alice", PROJ);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.mainFailures?.map((f) => [f.runId, f.attempt, f.setupOnly])).toEqual([[2, 1, true], [3, 2, false]]);
  });
  it("reads nothing while main is green, and null when GitHub does not answer", async () => {
    const io = world(hiveFiles());
    const g = await fetchProject(new GhAs(io), "alice", PROJ);
    expect(g.ok && g.value.mainFailures).toBeUndefined();
    const bad = world(hiveFiles());
    bad.on("gh api graphql", out(JSON.stringify(graphqlRepo({ mainState: "FAILURE" })))).on(`gh api repos/${PROJ}/actions/runs`, out("", 1, "HTTP 502"));
    const r = await fetchProject(new GhAs(bad), "alice", PROJ);
    expect(r.ok && r.value.mainFailures).toBeNull();
  });
  it("rerunnable needs failures, all setup-only, none re-run yet", () => {
    const f = (setupOnly: boolean, attempt: number) => ({ runId: 1, workflow: "w", attempt, updatedAt: "", setupOnly });
    expect(rerunnable([f(true, 1), f(true, 1)])).toHaveLength(2);
    expect(rerunnable([f(true, 1), f(false, 1)])).toBeNull();
    expect(rerunnable([f(true, 2)])).toBeNull();
    expect(rerunnable([])).toBeNull();
    expect(rerunnable(null)).toBeNull();
  });
});

describe("P06 with a setup-only failure", () => {
  it("passes while the re-run is due", async () => {
    expect(await p06(redMain([{ id: 5 }]))).toMatchObject({ status: "PASS", detail: expect.stringContaining("re-runs it once") });
  });
  it("fails when it was not re-run within the grace period", async () => {
    const io = redMain([{ id: 5, updatedAt: new Date(world().now() - 3600_000).toISOString() }]);
    expect(await p06(io)).toMatchObject({ status: "FAIL", detail: expect.stringContaining("not re-run") });
  });
  it("fails when the re-run failed too", async () => {
    expect(await p06(redMain([{ id: 5, attempt: 2 }]))).toMatchObject({ status: "FAIL", detail: expect.stringContaining("re-run failed too") });
  });
  it("fails at once for a failure in a real step", async () => {
    expect(await p06(redMain([{ id: 5, steps: REAL_STEPS }]))).toMatchObject({ status: "FAIL" });
  });
  it("fails when one workflow failed in a real step and another in setup", async () => {
    expect((await p06(redMain([{ id: 5 }, { id: 6, steps: REAL_STEPS }]))).status).toBe("FAIL");
  });
  it("fails as before when main is red with no failed run to show for it", async () => {
    expect((await p06(redMain([]))).status).toBe("FAIL");
  });
});

describe("a job no runner ever picked up (#651)", () => {
  const skipped = { conclusion: "skipped", runner_name: "", steps: [] };
  const unacquired = { id: 5, jobs: [PASSED, PASSED, UNACQUIRED, skipped] };

  it("is re-run once, and P06 passes while the re-run is due", async () => {
    const io = redMain([unacquired]);
    const s = await tick(io, P, { ...opts, live: async () => live("m-1", io.now()) });
    expect(reruns(io)).toEqual([`gh run rerun 5 --failed -R ${PROJ}`]);
    expect(s.results.find((r) => r.id === "P06")?.status).toBe("PASS");
  });
  it("fails P06 when the re-run got no runner either", async () => {
    expect(await p06(redMain([{ ...unacquired, attempt: 2 }]))).toMatchObject({ status: "FAIL", detail: expect.stringContaining("re-run failed too") });
  });
  it.each([
    ["a job cancelled while running", [UNACQUIRED, { conclusion: "cancelled", runner_name: "GitHub Actions 3", steps: REAL_STEPS }]],
    ["a job cancelled after a runner took it", [{ conclusion: "cancelled", runner_name: "GitHub Actions 3", steps: [] }]],
    ["a job that failed in a real step", [UNACQUIRED, { conclusion: "failure", runner_name: "GitHub Actions 3", steps: REAL_STEPS }]],
    ["no failed or unacquired job", [PASSED, skipped]],
    ["a self-hosted job no runner took", [{ ...UNACQUIRED, labels: ["self-hosted", "mac"] }]],
    ["a custom-labelled runner that took no job", [{ ...UNACQUIRED, labels: ["my-mac"] }]],
  ])("fails at once for %s", async (_name, jobs) => {
    const io = redMain([{ id: 5, jobs }]);
    await tick(io, P, { ...opts, live: async () => live("m-1", io.now()) });
    expect(reruns(io)).toEqual([]);
    expect((await p06(io)).status).toBe("FAIL");
  });
  it("does not re-run a run with jobs it has not read", async () => {
    const io = redMain([{ ...unacquired, total: 101 }]);
    await tick(io, P, { ...opts, live: async () => live("m-1", io.now()) });
    expect(reruns(io)).toEqual([]);
    expect((await p06(io)).status).toBe("FAIL");
  });
  it("leaves a run that was cancelled as a whole alone", async () => {
    const io = redMain([{ id: 5, conclusion: "cancelled", jobs: [UNACQUIRED] }]);
    await tick(io, P, { ...opts, live: async () => live("m-1", io.now()) });
    expect(reruns(io)).toEqual([]);
  });
});

describe("the TM's tick re-runs a setup-only failure once", () => {
  it("asks for exactly one --failed re-run, and not again on the next tick", async () => {
    const io = redMain([{ id: 5 }]);
    const s = await tick(io, P, { ...opts, live: async () => live("m-1", io.now()) });
    expect(reruns(io)).toEqual([`gh run rerun 5 --failed -R ${PROJ}`]);
    expect(s.actions.some((a) => a.includes("re-ran wf5 (run 5) once"))).toBe(true);
    expect(s.results.find((r) => r.id === "P06")?.status).toBe("PASS");
    // GitHub's answer is cached for 3 minutes and still shows attempt 1: the record keeps the second tick from asking again
    await tick(io, P, { ...opts, live: async () => live("m-1", io.now()) });
    expect(reruns(io)).toHaveLength(1);
  });
  it("does not re-run after the re-run failed (attempt 2) or for a real failure", async () => {
    const a = redMain([{ id: 5, attempt: 2 }]);
    await tick(a, P, { ...opts, live: async () => live("m-1", a.now()) });
    expect(reruns(a)).toEqual([]);
    const b = redMain([{ id: 6, steps: REAL_STEPS }]);
    await tick(b, P, { ...opts, live: async () => live("m-1", b.now()) });
    expect(reruns(b)).toEqual([]);
  });
  it("does not re-run on a machine that is not the TM's", async () => {
    const io = redMain([{ id: 5 }]);
    await tick(io, P, { ...opts, live: async () => live("m-2", io.now()) });
    expect(reruns(io)).toEqual([]);
  });
  it("reports a re-run GitHub refused, and does not retry it", async () => {
    const io = redMain([{ id: 5 }]);
    io.on("gh run rerun", out("", 1, "HTTP 403: Must have admin rights"));
    const s = await tick(io, P, { ...opts, live: async () => live("m-1", io.now()) });
    expect(s.actions.some((a) => a.includes("could not re-run wf5 (run 5)"))).toBe(true);
    await tick(io, P, { ...opts, live: async () => live("m-1", io.now()) });
    expect(reruns(io)).toHaveLength(1);
  });
});
