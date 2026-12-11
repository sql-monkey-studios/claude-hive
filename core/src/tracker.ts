// One GitHub read per tick per hive (spec module 14, #331): open issues and PRs of every project, with labels, checks
// and review state, plus the default branch's latest check state and the newest merged PRs. The merger, pace and
// checks P06/P07/P09 read this snapshot instead of calling GitHub themselves. A project that could not be read fully is
// an error in the snapshot, never an empty list (spec section 1.1).
import { GhAs } from "./io/ghas.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { slugDir } from "./paths.js";
import { err, ok, type Result } from "./result.js";
import { join } from "node:path";

export const TRACKER_FRESH_MS = 3 * 60_000;
const PAGE = 100;

export type CheckState = "SUCCESS" | "FAILURE" | "PENDING" | "NEUTRAL" | "SKIPPED" | "CANCELLED" | "TIMED_OUT" | "ACTION_REQUIRED" | "STALE" | "ERROR" | "EXPECTED";

export interface PrCheck {
  name: string;
  /** COMPLETED for finished runs; anything else is still going */
  status: string;
  /** null while running */
  conclusion: CheckState | null;
  /** when this run started (check runs only); null while queued. Picks the newest run of a name (#432) */
  startedAt?: string | null;
  /** the Actions workflow (its id) a check run belongs to; only runs of one workflow's job collapse to the newest (#432) */
  workflow?: string | null;
}

export interface Pr {
  number: number;
  title: string;
  author: string;
  isDraft: boolean;
  labels: string[];
  createdAt: string;
  updatedAt: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  /** MERGEABLE, CONFLICTING or UNKNOWN (GitHub is still computing) */
  mergeable: string;
  reviewDecision: string | null;
  checks: PrCheck[];
  /** the newest comment's author and last edit, so the wake gate can tell the account's own comment from activity (#415) */
  lastComment?: LastComment | null;
}

export interface LastComment {
  author: string;
  updatedAt: string;
}

export interface Issue {
  number: number;
  title: string;
  labels: string[];
  assignees: string[];
  createdAt: string;
  updatedAt: string;
  lastComment?: LastComment | null;
}

export interface ProjectSnapshot {
  repo: string;
  defaultBranch: string;
  /** the rollup state of the default branch's head commit; null when it has no checks */
  mainState: string | null;
  mainSha: string;
  prs: Pr[];
  issues: Issue[];
  /** the newest merged PRs (by update), for check P09 (#417); absent in a snapshot written before it */
  merged?: MergedPr[];
}

/** a merged PR as check P09 (#417) needs it: did it pass review before it merged */
export interface MergedPr {
  number: number;
  author: string;
  mergedBy: string;
  mergedAt: string;
  baseRef: string;
  labels: string[];
}

export const MERGED_READ = 20;

export interface TrackerSnapshot {
  hive: string;
  fetchedAt: number;
  projects: Record<string, Result<ProjectSnapshot>>;
  /** when each repo that is unreadable now first failed (#452): the wake gate waits out a one-off failure before it wakes a pass */
  failedSince?: Record<string, number>;
}

/** a failed read of a project is tried once more after this long, before it counts as failed (#452) */
export const READ_RETRY_MS = 3_000;

const LAST_COMMENT = `comments(last: 1) { nodes { author { login } updatedAt } }`;

const CHECKS = `commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 100) { pageInfo { hasNextPage }
  nodes { __typename ... on CheckRun { name status conclusion startedAt checkSuite { workflowRun { workflow { databaseId } } } } ... on StatusContext { context state } } } } } } }`;

export function projectQuery(owner: string, name: string, prAfter: string | null, issueAfter: string | null): string {
  const s = (v: string) => JSON.stringify(v);
  return `query { repository(owner: ${s(owner)}, name: ${s(name)}) {
  defaultBranchRef { name target { ... on Commit { oid statusCheckRollup { state } } } }
  pullRequests(states: OPEN, first: ${PAGE}${prAfter ? `, after: ${s(prAfter)}` : ""}) { pageInfo { hasNextPage endCursor }
    nodes { number title isDraft createdAt updatedAt headRefName baseRefName mergeable reviewDecision author { login }
      labels(first: 50) { nodes { name } } ${LAST_COMMENT} ${CHECKS} } }
  issues(states: OPEN, first: ${PAGE}${issueAfter ? `, after: ${s(issueAfter)}` : ""}) { pageInfo { hasNextPage endCursor }
    nodes { number title createdAt updatedAt labels(first: 50) { nodes { name } } assignees(first: 20) { nodes { login } } ${LAST_COMMENT} } }${
    prAfter === null && issueAfter === null
      ? `
  merged: pullRequests(states: MERGED, first: ${MERGED_READ}, orderBy: { field: UPDATED_AT, direction: DESC }) {
    nodes { number mergedAt baseRefName author { login } mergedBy { login } labels(first: 50) { nodes { name } } } }`
      : ""
  }
} }`;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function parseLastComment(n: any): LastComment | null {
  const c = n.comments?.nodes?.[0];
  return c ? { author: c.author?.login ?? "ghost", updatedAt: c.updatedAt } : null;
}

function parsePr(n: any): Result<Pr> {
  const commit = n.commits?.nodes?.[0]?.commit;
  const rollup = commit?.statusCheckRollup;
  if (rollup?.contexts?.pageInfo?.hasNextPage) return err(`PR #${n.number} has over 100 checks; not read in full`);
  const checks: PrCheck[] = (rollup?.contexts?.nodes ?? []).map((c: any) =>
    c.__typename === "CheckRun"
      ? { name: c.name, status: c.status, conclusion: c.conclusion ?? null, startedAt: c.startedAt ?? null,
          workflow: c.checkSuite?.workflowRun?.workflow?.databaseId != null ? String(c.checkSuite.workflowRun.workflow.databaseId) : null }
      : // a commit status: PENDING is still running, anything else is final
        { name: c.context, status: c.state === "PENDING" ? "PENDING" : "COMPLETED", conclusion: c.state === "PENDING" ? null : c.state },
  );
  return ok({
    number: n.number,
    title: n.title,
    author: n.author?.login ?? "ghost",
    isDraft: !!n.isDraft,
    labels: (n.labels?.nodes ?? []).map((l: any) => l.name),
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    headRef: n.headRefName,
    headSha: commit?.oid ?? "",
    baseRef: n.baseRefName,
    mergeable: n.mergeable,
    reviewDecision: n.reviewDecision ?? null,
    checks,
    lastComment: parseLastComment(n),
  });
}

export async function fetchProject(gh: GhAs, login: string | null, repo: string): Promise<Result<ProjectSnapshot>> {
  const [owner, name] = repo.split("/") as [string, string];
  const snap: ProjectSnapshot = { repo, defaultBranch: "", mainState: null, mainSha: "", prs: [], issues: [] };
  let prAfter: string | null = null;
  let issueAfter: string | null = null;
  let morePrs = true;
  let moreIssues = true;
  for (let page = 0; morePrs || moreIssues; page++) {
    if (page >= 20) return err(`${repo}: over ${20 * PAGE} open issues or PRs; not read in full`);
    const r = await gh.api(login, "graphql", "-f", `query=${projectQuery(owner, name, prAfter, issueAfter)}`);
    if (!r.ok) return err(`${repo}: ${r.error}`);
    let data: any;
    try {
      data = JSON.parse(r.value);
    } catch {
      return err(`${repo}: GitHub answer is not JSON`);
    }
    if (data.errors?.length) return err(`${repo}: ${data.errors.map((e: any) => e.message).join("; ")}`);
    const repoData = data.data?.repository;
    if (!repoData) return err(`${repo}: not found or no access`);
    if (page === 0) {
      snap.defaultBranch = repoData.defaultBranchRef?.name ?? "";
      snap.mainSha = repoData.defaultBranchRef?.target?.oid ?? "";
      snap.mainState = repoData.defaultBranchRef?.target?.statusCheckRollup?.state ?? null;
      // the first page carries the merged PRs (#417); an answer without them is an error, never "none merged"
      if (!Array.isArray(repoData.merged?.nodes)) return err(`${repo}: merged PRs missing from GitHub's answer`);
      snap.merged = repoData.merged.nodes.map((n: any) => ({
        number: n.number,
        author: n.author?.login ?? "ghost",
        mergedBy: n.mergedBy?.login ?? "ghost",
        mergedAt: n.mergedAt,
        baseRef: n.baseRefName,
        labels: (n.labels?.nodes ?? []).map((l: any) => l.name),
      }));
    }
    if (morePrs) {
      for (const n of repoData.pullRequests.nodes) {
        const pr = parsePr(n);
        if (!pr.ok) return err(`${repo}: ${pr.error}`);
        snap.prs.push(pr.value);
      }
      morePrs = repoData.pullRequests.pageInfo.hasNextPage;
      prAfter = repoData.pullRequests.pageInfo.endCursor;
    }
    if (moreIssues) {
      for (const n of repoData.issues.nodes)
        snap.issues.push({
          number: n.number,
          title: n.title,
          labels: (n.labels?.nodes ?? []).map((l: any) => l.name),
          assignees: (n.assignees?.nodes ?? []).map((a: any) => a.login),
          createdAt: n.createdAt,
          updatedAt: n.updatedAt,
          lastComment: parseLastComment(n),
        });
      moreIssues = repoData.issues.pageInfo.hasNextPage;
      issueAfter = repoData.issues.pageInfo.endCursor;
    }
  }
  return ok(snap);
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const cacheFile = (p: Paths, hive: string) => join(p.cache, `${slugDir(hive)}.tracker.json`);

export function readTracker(io: Io, p: Paths, hive: string): TrackerSnapshot | null {
  const r = readJson<TrackerSnapshot>(io, cacheFile(p, hive));
  return r.ok ? r.value : null;
}

/**
 * the hive's snapshot: the cached one when it is fresh, else a new read that replaces it. A read that fails is tried once
 * more after READ_RETRY_MS (#452). Every project that is still unreadable is logged once per change of its error, and the
 * first good read after it is logged too, so a failure leaves its text in daemon.log; `failedSince` keeps when it began.
 */
export async function trackerFor(io: Io, p: Paths, hive: string, repos: string[], login: string | null, maxAgeMs = TRACKER_FRESH_MS, log?: (line: string) => void): Promise<TrackerSnapshot> {
  const have = readTracker(io, p, hive);
  if (have && io.now() - have.fetchedAt < maxAgeMs && repos.every((r) => r in have.projects)) return have;
  const gh = new GhAs(io);
  const snap: TrackerSnapshot = { hive, fetchedAt: io.now(), projects: {} };
  const failedSince: Record<string, number> = {};
  for (const repo of repos) {
    let r = await fetchProject(gh, login, repo);
    let first: string | null = null;
    if (!r.ok) {
      first = r.error;
      await io.sleep(READ_RETRY_MS);
      r = await fetchProject(gh, login, repo);
    }
    const prev = have?.projects[repo];
    if (!r.ok) {
      if (!prev || prev.ok || prev.error !== r.error) log?.(`tracker ${repo}: unreadable: ${r.error}`);
      failedSince[repo] = prev && !prev.ok ? have?.failedSince?.[repo] ?? io.now() : io.now();
    } else {
      if (prev && !prev.ok) log?.(`tracker ${repo}: readable again`);
      else if (first !== null) log?.(`tracker ${repo}: one read failed, the retry worked: ${first}`);
    }
    snap.projects[repo] = r;
  }
  if (Object.keys(failedSince).length) snap.failedSince = failedSince;
  writeJson(io, cacheFile(p, hive), snap);
  return snap;
}

/**
 * The newest run of each Actions job (workflow id and name) (#432). A head commit can carry several runs of one job (each
 * `labeled` event starts a new review-gate run; a re-run of an old run fails again), and only the newest one counts, as
 * for GitHub's own required checks. A queued run (no startedAt yet) is the newest; on a start-time tie (one-second
 * precision) a pending or failed run beats a green one. Commit statuses and runs from no known workflow never collapse:
 * a real failure is never hidden behind a same-named check from somewhere else.
 */
export function newestChecks(checks: PrCheck[]): PrCheck[] {
  const time = (c: PrCheck) => (c.startedAt == null ? "\uffff" : c.startedAt);
  const weight = (c: PrCheck) => (c.status !== "COMPLETED" ? 2 : c.conclusion && GREEN.includes(c.conclusion) ? 0 : 1);
  const newer = (c: PrCheck, prev: PrCheck) =>
    time(c) > time(prev) || (time(c) === time(prev) && weight(c) >= weight(prev));
  const out: PrCheck[] = [];
  const byJob = new Map<string, number>();
  for (const c of checks) {
    if (c.workflow == null) {
      out.push(c);
      continue;
    }
    const id = `${c.workflow}\u0000${c.name}`;
    const at = byJob.get(id);
    if (at === undefined) {
      byJob.set(id, out.length);
      out.push(c);
    } else if (newer(c, out[at]!)) out[at] = c;
  }
  return out;
}

const GREEN: CheckState[] = ["SUCCESS", "SKIPPED", "NEUTRAL"];

/** every check on the PR has finished and none failed (pickfight's shards start late: never merge on the first green) */
export function checksDoneAndGreen(pr: Pr): { done: boolean; green: boolean; pending: string[]; failed: string[] } {
  const checks = newestChecks(pr.checks);
  const pending = checks.filter((c) => c.status !== "COMPLETED").map((c) => c.name);
  const bad: CheckState[] = ["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STALE", "ERROR"];
  const failed = checks.filter((c) => c.conclusion !== null && bad.includes(c.conclusion)).map((c) => c.name);
  return { done: pending.length === 0, green: failed.length === 0, pending, failed };
}
