// One GitHub read per tick per hive (spec module 14, #331): open issues and PRs of every project, with labels, checks
// and review state, plus the default branch's latest check state and the newest merged PRs. The merger, pace and
// checks P06/P07/P09 read this snapshot instead of calling GitHub themselves. A project that could not be read fully is
// an error in the snapshot, never an empty list (spec section 1.1).
import { GhAs } from "./io/ghas.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { slugDir } from "./paths.js";
import { err, ok, type Result } from "./result.js";
import { depKeys } from "./shared/deps.js";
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
  /** when this run started; null while queued. Picks the newest run of a name (#432). For a commit status, when it was set */
  startedAt?: string | null;
  /** when this run finished (check runs only). GitHub can leave `status` IN_PROGRESS on a run that has a conclusion and a completedAt (#560) */
  completedAt?: string | null;
  /** the Actions workflow (its id) a check run belongs to; only runs of one workflow's job collapse to the newest (#432) */
  workflow?: string | null;
  /** when the run's check suite was opened (check runs only). A re-run keeps it, so it tells which base the run tests (#628) */
  suiteAt?: string | null;
  /** the event that started the Actions run (pull_request, push, ...); null for a check no workflow ran (#628) */
  event?: string | null;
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
  /** the open issues of the same repo that merging this PR closes (its closing links, #492); absent in a snapshot written before it */
  closes?: number[];
  /** from a fork (isCrossRepository): its author has no write access, so it is tied to no ticket (#492) */
  fork?: boolean;
  /** when it was last marked ready for review; null when it was never a draft, absent in a snapshot from before #663 */
  readiedAt?: string | null;
  /** when `review-passed` was last added (its newest labeled event); null when unknown or the label is not on the PR (#560) */
  reviewPassedAt?: string | null;
  /** when the head reached GitHub, as near as it says: the later of its commit date and its first check suite (#610) */
  headPushedAt?: string | null;
  /** when it was last judged blocked: the newer of the `review-blocked` labeled event and the newest `[HIVE-REVIEW]` comment; null when unknown or the label is not on the PR (#610) */
  reviewedAt?: string | null;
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
  /** the logins (lower case) that commented `[HANDOVER]` on it: an account that handed its work over when a member took it (#492) */
  handedOver?: string[];
  /** what its title and body say it waits on (#556), each "owner/name#N" in lower case; absent in a snapshot from before #556 */
  waitsOn?: string[];
}

export interface ProjectSnapshot {
  repo: string;
  /** the name GitHub gives the repo now (nameWithOwner), when a transfer or rename left `repo` an old name; absent before #556 */
  nameWithOwner?: string;
  defaultBranch: string;
  /** the rollup state of the default branch's head commit; null when it has no checks */
  mainState: string | null;
  mainSha: string;
  prs: Pr[];
  issues: Issue[];
  /** the newest merged PRs (by update), for check P09 (#417); absent in a snapshot written before it */
  merged?: MergedPr[];
  /**
   * why the default branch is red (#461), read only while `mainState` is FAILURE or ERROR: its newest failed run of each
   * workflow, with whether the run died before any real step. null when that could not be read (P06 then treats main as
   * broken); absent when main is not red or in a snapshot written before it.
   */
  mainFailures?: MainFailure[] | null;
}

/** one failed Actions run on the default branch's head commit (#461) */
export interface MainFailure {
  runId: number;
  workflow: string;
  /** 1 for the first try; 2 after one re-run (GitHub counts it, so "re-run once" needs no memory of ours) */
  attempt: number;
  updatedAt: string;
  /** every failed job died in "Set up job" or "Initialize containers", or no job failed and a runner never took the ones
   *  that did not pass (#651): the runner, not the code */
  setupOnly: boolean;
}

/** steps that run before the job's own steps, plus the one that always closes a job */
const SETUP_STEPS = ["Set up job", "Initialize containers", "Complete job"];

/** did this job fail without running any real step of its own (#461). Pure. */
export function jobDiedInSetup(steps: { name: string; conclusion: string | null }[]): boolean {
  return steps.every((s) => SETUP_STEPS.includes(s.name) || s.conclusion === null || s.conclusion === "skipped");
}

/** GitHub's own runner labels: `ubuntu-latest`, `macos-15`, `windows-2022` and the like */
const HOSTED_LABEL = /^(ubuntu|windows|macos)-(latest|\d)/;

/** was this job cancelled before any hosted runner took it (#651): an empty runner name, no steps, and only GitHub's labels.
 *  A self-hosted job is not: a re-run would only queue for the same absent machine and keep main from reading red. Pure. */
export function jobNeverAcquired(job: { conclusion: string | null; runner_name?: string | null; labels?: string[]; steps?: unknown[] }): boolean {
  return job.conclusion === "cancelled" && job.runner_name === "" && (job.steps ?? []).length === 0 && (job.labels ?? []).every((l) => HOSTED_LABEL.test(l));
}

/** the failed runs to re-run once: there are some, every one died in setup, and none has been re-run yet (#461). Else null. */
export function rerunnable(failures: MainFailure[] | null | undefined): MainFailure[] | null {
  return failures && failures.length > 0 && failures.every((f) => f.setupOnly && f.attempt === 1) ? failures : null;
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

/** a merge into the default branch is checked for review this long (P09) */
export const UNREVIEWED_MERGE_MS = 24 * 3600_000;

/**
 * the PRs merged into the default branch in the last UNREVIEWED_MERGE_MS without passing review (P09, #417): a person's
 * or a bot-less session's merge with no `review-passed`, or with `review-blocked`. The TM reviews them after the fact (#519).
 */
export function unreviewedMerges(p: Pick<ProjectSnapshot, "defaultBranch" | "merged">, now: number): MergedPr[] {
  return (p.merged ?? []).filter(
    (m) =>
      m.baseRef === p.defaultBranch &&
      !m.author.endsWith("[bot]") &&
      now - Date.parse(m.mergedAt) < UNREVIEWED_MERGE_MS &&
      (!m.labels.includes("review-passed") || m.labels.includes("review-blocked")),
  );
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

/** the first line of the triagemaster's findings comment on a PR (rule 12 audit trail) */
export const REVIEW_MARKER = "[HIVE-REVIEW]";

/** is this a findings comment: its first line is exactly the marker, so a reply that only quotes it is not one */
export const isReviewComment = (body: string): boolean => body.split("\n")[0]!.replace(/\r$/, "") === REVIEW_MARKER;

/** the commit a findings comment says it reviewed: `Head: <40-character sha>` on the first non-blank line after the marker; null when it names none (#620) */
export function reviewedHead(body: string): string | null {
  if (!isReviewComment(body)) return null;
  const line = body.split("\n").slice(1).find((l) => l.trim() !== "") ?? "";
  const m = /^Head:\s*`?([0-9a-fA-F]{40})`?$/.exec(line.trim());
  return m ? m[1]!.toLowerCase() : null;
}

/** a review-blocked PR, not a draft, whose head is newer than the verdict: the triagemaster has to re-check it (#610) */
export const pushedSinceBlock = (pr: Pick<Pr, "isDraft" | "labels" | "headPushedAt" | "reviewedAt">): boolean =>
  !pr.isDraft && pr.labels.includes("review-blocked") && !!pr.headPushedAt && !!pr.reviewedAt && Date.parse(pr.headPushedAt) > Date.parse(pr.reviewedAt);

/** a PR's newest comments: reviewedAt reads the newest REVIEW_MARKER one among them (#610) */
const REVIEW_MARKS = `reviewMarks: comments(last: 50) { nodes { body createdAt } }`;

/** the issues a PR closes (#492): the PR is tied to its ticket by this link as well as by its branch name */
const HANDOVER = `handovers: comments(last: 30) { nodes { author { login } body } }`;

const CLOSING = `closingIssuesReferences(first: 10) { nodes { number repository { nameWithOwner } } }`;

/** when labels went on a PR, newest 50 of all label events: reviewPassedAt reads the newest review-passed among them (#560) */
const LABELED = `labeledEvents: timelineItems(last: 50, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } }`;

/** when a draft was last marked ready: its wait for review starts there, not when it was opened (#663) */
const READIED = `readied: timelineItems(last: 1, itemTypes: [READY_FOR_REVIEW_EVENT]) { nodes { ... on ReadyForReviewEvent { createdAt } } }`;

const CHECKS = `commits(last: 1) { nodes { commit { oid committedDate checkSuites(first: 20) { nodes { createdAt } } statusCheckRollup { state contexts(first: 100) { pageInfo { hasNextPage }
  nodes { __typename ... on CheckRun { name status conclusion startedAt completedAt checkSuite { createdAt workflowRun { event workflow { databaseId } } } } ... on StatusContext { context state createdAt } } } } } } }`;

export function projectQuery(owner: string, name: string, prAfter: string | null, issueAfter: string | null): string {
  const s = (v: string) => JSON.stringify(v);
  return `query { repository(owner: ${s(owner)}, name: ${s(name)}) {
  nameWithOwner
  defaultBranchRef { name target { ... on Commit { oid statusCheckRollup { state } } } }
  pullRequests(states: OPEN, first: ${PAGE}${prAfter ? `, after: ${s(prAfter)}` : ""}) { pageInfo { hasNextPage endCursor }
    nodes { number title isDraft createdAt updatedAt headRefName baseRefName mergeable reviewDecision author { login }
      labels(first: 50) { nodes { name } } ${LAST_COMMENT} ${CLOSING} ${LABELED} ${READIED} ${REVIEW_MARKS} isCrossRepository ${CHECKS} } }
  issues(states: OPEN, first: ${PAGE}${issueAfter ? `, after: ${s(issueAfter)}` : ""}) { pageInfo { hasNextPage endCursor }
    nodes { number title body createdAt updatedAt labels(first: 50) { nodes { name } } assignees(first: 20) { nodes { login } } ${LAST_COMMENT} ${HANDOVER} } }${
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

const hasLabel = (n: any, label: string): boolean => (n.labels?.nodes ?? []).some((l: any) => l.name === label);

const newest = (at: string[]): string | null => (at.length ? at.sort().pop()! : null);

const labeledAt = (n: any, label: string): string[] =>
  (n.labeledEvents?.nodes ?? []).filter((e: any) => e?.label?.name === label && e.createdAt).map((e: any) => String(e.createdAt));

/** the createdAt of the newest `review-passed` labeled event, only while the label is on the PR (#560) */
function reviewPassedAt(n: any): string | null {
  return hasLabel(n, "review-passed") ? newest(labeledAt(n, "review-passed")) : null;
}

/** only while `review-blocked` is on: a re-check that stays blocked adds no new label event, only a new comment (#610) */
function reviewedAt(n: any): string | null {
  if (!hasLabel(n, "review-blocked")) return null;
  const marks = (n.reviewMarks?.nodes ?? []).filter((c: any) => isReviewComment(String(c.body ?? "")) && c.createdAt).map((c: any) => String(c.createdAt));
  return newest([...labeledAt(n, "review-blocked"), ...marks]);
}

/**
 * a commit can be made long before it is pushed, and GitHub gives no push time: a push opens a check suite, so the first
 * one is when the head arrived (a re-run opens none). A repo with no checks has only the commit date (#610)
 */
function headPushedAt(commit: any): string | null {
  const suites: string[] = (commit?.checkSuites?.nodes ?? []).filter((s: any) => s?.createdAt).map((s: any) => String(s.createdAt));
  const first = suites.sort()[0] ?? null;
  return newest([commit?.committedDate, first].filter((at): at is string => !!at));
}

function parsePr(n: any, repo: string): Result<Pr> {
  const commit = n.commits?.nodes?.[0]?.commit;
  const rollup = commit?.statusCheckRollup;
  if (rollup?.contexts?.pageInfo?.hasNextPage) return err(`PR #${n.number} has over 100 checks; not read in full`);
  const checks: PrCheck[] = (rollup?.contexts?.nodes ?? []).map((c: any) =>
    c.__typename === "CheckRun"
      ? { name: c.name, status: c.status, conclusion: c.conclusion ?? null, startedAt: c.startedAt ?? null, completedAt: c.completedAt ?? null,
          workflow: c.checkSuite?.workflowRun?.workflow?.databaseId != null ? String(c.checkSuite.workflowRun.workflow.databaseId) : null,
          suiteAt: c.checkSuite?.createdAt ?? null, event: c.checkSuite?.workflowRun?.event ?? null }
      : // a commit status: PENDING is still running, anything else is final
        { name: c.context, status: c.state === "PENDING" ? "PENDING" : "COMPLETED", conclusion: c.state === "PENDING" ? null : c.state, startedAt: c.createdAt ?? null },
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
    fork: n.isCrossRepository === true,
    readiedAt: n.readied?.nodes?.[0]?.createdAt ?? null,
    reviewPassedAt: reviewPassedAt(n),
    headPushedAt: headPushedAt(commit),
    reviewedAt: reviewedAt(n),
    // the repo as GitHub names it (a transferred repo no longer matches the configured name)
    closes: n.isCrossRepository === true ? [] : (n.closingIssuesReferences?.nodes ?? [])
      .filter((c: any) => String(c.repository?.nameWithOwner ?? repo).toLowerCase() === repo.toLowerCase())
      .map((c: any) => Number(c.number)),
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
      if (typeof repoData.nameWithOwner === "string") snap.nameWithOwner = repoData.nameWithOwner;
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
        const pr = parsePr(n, String(repoData.nameWithOwner ?? repo));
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
          handedOver: (n.handovers?.nodes ?? []).filter((c: any) => /^\s*\[HANDOVER\]/.test(String(c.body ?? ""))).map((c: any) => String(c.author?.login ?? "").toLowerCase()),
          waitsOn: depKeys(`${n.title ?? ""}\n${n.body ?? ""}`, n.number, repo),
        });
      moreIssues = repoData.issues.pageInfo.hasNextPage;
      issueAfter = repoData.issues.pageInfo.endCursor;
    }
  }
  if (snap.mainState === "FAILURE" || snap.mainState === "ERROR") snap.mainFailures = await readMainFailures(gh, login, repo, snap.mainSha);
  return ok(snap);
}

/** the newest failed run of each workflow on the head commit, and whether each died in setup (#461); null if unreadable */
async function readMainFailures(gh: GhAs, login: string | null, repo: string, sha: string): Promise<MainFailure[] | null> {
  const runsRaw = await gh.api(login, `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`);
  if (!runsRaw.ok) return null;
  let runs: any[];
  try {
    runs = JSON.parse(runsRaw.value).workflow_runs;
  } catch {
    return null;
  }
  if (!Array.isArray(runs)) return null;
  // only the newest run of each workflow counts, as for GitHub's own checks (#432)
  const newest = new Map<number, any>();
  for (const r of runs) {
    const prev = newest.get(r.workflow_id);
    if (!prev || r.run_number > prev.run_number) newest.set(r.workflow_id, r);
  }
  const out: MainFailure[] = [];
  for (const r of newest.values()) {
    if (!["failure", "timed_out", "startup_failure"].includes(r.conclusion)) continue;
    let setupOnly = true;
    if (r.conclusion !== "startup_failure") {
      const jobsRaw = await gh.api(login, `repos/${repo}/actions/runs/${r.id}/jobs?filter=latest&per_page=100`);
      if (!jobsRaw.ok) return null;
      let jobs: any[];
      let total: number;
      try {
        ({ jobs, total_count: total } = JSON.parse(jobsRaw.value));
      } catch {
        return null;
      }
      if (!Array.isArray(jobs)) return null;
      const failed = jobs.filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out");
      if (failed.length > 0) setupOnly = failed.every((j) => jobDiedInSetup(j.steps ?? []));
      else {
        // #651: a job no runner ever took ends "cancelled" while its run ends "failure". Any other run with no failed job
        // (cancelled around it, or unreadable) is not shown to be a setup failure
        const unpassed = jobs.filter((j) => j.conclusion !== "success" && j.conclusion !== "skipped");
        setupOnly = unpassed.length > 0 && unpassed.every(jobNeverAcquired);
      }
      // jobs past the first page are unread, and one of them could be a real failure
      if (total > jobs.length) setupOnly = false;
    }
    out.push({ runId: r.id, workflow: r.name ?? String(r.workflow_id), attempt: r.run_attempt ?? 1, updatedAt: r.updated_at ?? "", setupOnly });
  }
  return out;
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
  // #560: GitHub can leave a run's status IN_PROGRESS for good after it ended; a conclusion with a completedAt means it is over
  const finished = (c: PrCheck) => c.status === "COMPLETED" || (c.conclusion !== null && !!c.completedAt);
  const pending = checks.filter((c) => !finished(c)).map((c) => c.name);
  const bad: CheckState[] = ["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STALE", "ERROR"];
  const failed = checks.filter((c) => c.conclusion !== null && bad.includes(c.conclusion)).map((c) => c.name);
  return { done: pending.length === 0, green: failed.length === 0, pending, failed };
}
