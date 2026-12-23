// The merger (spec module 15, #332): one per project, a child of the daemon on the TM's machine. Every pass it judges
// each open PR with the gate below and merges the head it judged. Every read fails closed: an error or an empty answer
// is a skip with the reason, never a merge. Ported from hive_pr_gate / hive_merge_pr (old hive-env.sh) with their
// lessons kept as tests. There is no gh-only variant (spec section 1.2): every project gets this one merger.
import { join } from "node:path";
import type { GhAs } from "./io/ghas.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { slugDir } from "./paths.js";
import { err, ok, type Result } from "./result.js";
import type { Launcher } from "./resolve.js";
import { checksDoneAndGreen, isReviewComment, REVIEW_MARKER, reviewedHead, type Pr } from "./tracker.js";

export const MERGE_PASS_MS = 3 * 60_000;
/** a skip that holds with the same reason is logged again only this often (#561) */
export const SKIP_LOG_REPEAT_MS = 60 * 60_000;
/** checks can register late: a head with none is reported on the PR only this long after review-passed (#613) */
export const NO_CHECKS_GRACE_MS = 15 * 60_000;
/** first line of a PR comment carrying the TM reviewer's findings (rule 12 audit trail) */
export { REVIEW_MARKER };
export const INTEGRATOR_MARKER = "[INTEGRATOR]";
/** starts the first line of what the merger says on a PR it cannot merge; not INTEGRATOR_MARKER, which reads as a rebase request */
export const MERGER_MARKER = "[MERGER]";

export type MergeMethod = "merge" | "squash" | "rebase";

export type Verdict =
  | { kind: "merge"; sha: string }
  /** tell: the head sha to report on the PR as having no check, so the stall does not go unseen (#613) */
  | { kind: "skip"; why: string; tell?: string }
  /** review-passed does not stand for a review of this head, against this base, by someone who may pass it: the merger drops the label so the PR reads as unreviewed and wakes the TM (#620) */
  | { kind: "stale"; sha: string; why: string }
  /** conflicts with the default branch: the author is asked once to rebase */
  | { kind: "conflict"; sha: string };

/** the GitHub reads the gate may need beyond the tracker snapshot; each is called only when the gate gets that far */
export interface GateReads {
  /**
   * ISO time of the latest "labeled review-passed" event and who added it; null when never added. retargetedAt is when
   * the PR's base branch last changed, null when it never did (#624).
   */
  reviewPassed(): Promise<Result<{ at: string; by: string; retargetedAt: string | null } | null>>;
  /** the newest REVIEW_MARKER comment by this login: the head it names, when it was posted and when it was last edited; null when there is none */
  newestReview(by: string): Promise<Result<{ head: string | null; postedAt: string; at: string } | null>>;
}

export interface GateContext {
  /** the account this merger runs as (the TM) */
  account: string;
  now: number;
}

/** GitHub logins are the same account whatever their case */
const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The merge gate, in order: ready and mergeable; not review-blocked; review-passed; then, on every PR, the label stands
 * for a review of this head (#620): the account that added it is not the PR's author (the TM's own PRs excepted, grill R2
 * Q6, #118), that account's newest REVIEW_MARKER comment names this head, the comment was last edited no later than
 * the label went on, and the PR's base branch has not changed since the comment was posted (#624: the head stays the
 * same, but the change reviewed was the one against the old base; an edit of an old comment is not a new review);
 * then every check finished and green, and at least one check exists.
 * A head with no check is never merged; NO_CHECKS_GRACE_MS after review-passed was added its skip also carries `tell`,
 * and the pass says so on the PR (#613).
 */
export async function judge(pr: Pr, reads: GateReads, ctx: GateContext): Promise<Verdict> {
  if (pr.isDraft) return { kind: "skip", why: "draft" };
  if (!pr.headSha) return { kind: "skip", why: "cannot read the head commit" };
  if (pr.mergeable === "CONFLICTING") return { kind: "conflict", sha: pr.headSha };
  if (pr.mergeable !== "MERGEABLE") return { kind: "skip", why: `GitHub has not worked out mergeability yet (${pr.mergeable})` };
  if (pr.labels.includes("review-blocked")) return { kind: "skip", why: "review-blocked" };
  if (!pr.labels.includes("review-passed")) return { kind: "skip", why: "no review-passed" };

  const rp = await reads.reviewPassed();
  if (!rp.ok) return { kind: "skip", why: `cannot read when review-passed was added: ${rp.error}` };
  if (!rp.value) return { kind: "skip", why: "review-passed label has no event (unreadable)" };
  const passed = rp.value;
  const stale = (why: string): Verdict => ({ kind: "stale", sha: pr.headSha!, why });
  if (!passed.by) return stale("cannot tell who added review-passed");
  if (sameLogin(passed.by, pr.author) && !sameLogin(pr.author, ctx.account)) return stale("review-passed was added by the PR's own author");
  const review = await reads.newestReview(passed.by);
  if (!review.ok) return { kind: "skip", why: `cannot read the review findings comment: ${review.error}` };
  if (!review.value) return stale(`no ${REVIEW_MARKER} comment by ${passed.by}, who added review-passed`);
  const { head, postedAt, at } = review.value;
  if (!head) return stale(`the ${REVIEW_MARKER} comment by ${passed.by} names no Head: commit`);
  if (head !== pr.headSha) return stale(`the review by ${passed.by} is of ${head.slice(0, 8)}, not of head ${pr.headSha.slice(0, 8)}`);
  // negated, so a date that cannot be read fails it
  if (!(Date.parse(at) <= Date.parse(passed.at))) return stale(`the ${REVIEW_MARKER} comment by ${passed.by} (edited ${at}) is not from before review-passed was added (${passed.at})`);
  // a retarget keeps the head, so only its time tells. Negated too; no comment time in the reason, so one retarget is told once
  if (passed.retargetedAt !== null && !(Date.parse(passed.retargetedAt) < Date.parse(postedAt))) {
    return stale(`the PR's base branch changed (${passed.retargetedAt}) after the review comment by ${passed.by} was posted, so that review may be of the change against another base: review it again against ${pr.baseRef} and post a new comment (editing the old one does not count)`);
  }

  if (pr.checks.length === 0) {
    const overdue = ctx.now - Date.parse(passed.at) >= NO_CHECKS_GRACE_MS;
    return { kind: "skip", why: "no CI checks", ...(overdue ? { tell: pr.headSha } : {}) };
  }
  const c = checksDoneAndGreen(pr);
  if (!c.green) return { kind: "skip", why: `checks failed: ${c.failed.join(", ")}` };
  if (!c.done) return { kind: "skip", why: `checks still running: ${c.pending.join(", ")}` };
  return { kind: "merge", sha: pr.headSha };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export function githubReads(gh: GhAs, login: string, repo: string, pr: Pr): GateReads {
  const list = async (what: "events" | "comments"): Promise<Result<any[]>> => {
    const r = await gh.api(login, `repos/${repo}/issues/${pr.number}/${what}`, "--paginate", "--slurp");
    if (!r.ok) return r;
    try {
      return ok((JSON.parse(r.value) as any[][]).flat());
    } catch {
      return err(`${what} are not JSON`);
    }
  };
  return {
    async reviewPassed() {
      const ev = await list("events");
      if (!ev.ok) return ev;
      const last = ev.value.filter((e) => e.event === "labeled" && e.label?.name === "review-passed").pop();
      // not automatic_base_change_failed: the base did not move
      const moved = ev.value.filter((e) => e.event === "base_ref_changed" || e.event === "automatic_base_change_succeeded").pop();
      return ok(last ? { at: String(last.created_at), by: String(last.actor?.login ?? ""), retargetedAt: moved ? String(moved.created_at) : null } : null);
    },
    async newestReview(by) {
      const all = await list("comments");
      if (!all.ok) return all;
      const newest = all.value
        .filter((c) => c.user?.login && sameLogin(String(c.user.login), by) && isReviewComment(String(c.body ?? "")))
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
        .pop();
      return ok(newest ? { head: reviewedHead(String(newest.body)), postedAt: String(newest.created_at ?? ""), at: String(newest.updated_at ?? "") } : null);
    },
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface PassResult {
  at: number;
  merged: number[];
  asked: number[];
  skipped: { pr: number; why: string }[];
  /** "#<pr> <why>" for each skip worth a log line this pass: new, changed, or unchanged for SKIP_LOG_REPEAT_MS (#561) */
  skipNotes?: string[];
  errors: string[];
}

export interface MergerState {
  /** PR number -> the head sha we last asked the author to rebase, so a new push re-arms the request */
  asked: Record<string, string>;
  /** PR number -> the head sha the PR already says has no check (#613) */
  told?: Record<string, string>;
  last: PassResult | null;
  /** PR number -> the skip reason last logged and when, so an unchanged reason is not logged every pass (#561) */
  logged?: Record<string, { why: string; at: number }>;
}

export const mergerStateFile = (p: Paths, hive: string, repo: string) => join(p.cache, `merger.${slugDir(hive)}.${slugDir(repo)}.json`);

export function readMergerState(io: Io, p: Paths, hive: string, repo: string): MergerState {
  const r = readJson<MergerState>(io, mergerStateFile(p, hive, repo));
  return r.ok ? r.value : { asked: {}, last: null };
}

/** the merger's log line for a pass, or null when nothing in it is new (#561: an idle pass says nothing) */
export function passLogLine(repo: string, r: PassResult): string | null {
  const notes = r.skipNotes ?? [];
  if (!r.merged.length && !r.asked.length && !r.errors.length && !notes.length) return null;
  return `merger ${repo}: merged [${r.merged.join(", ")}] asked [${r.asked.join(", ")}] skipped ${r.skipped.length}${notes.length ? ` [${notes.join("; ")}]` : ""}${r.errors.length ? ` errors: ${r.errors.join(" | ")}` : ""}`;
}

/** one pass over a project's open PRs */
export async function mergePass(
  io: Io,
  p: Paths,
  gh: GhAs,
  o: { hive: string; repo: string; account: string; method: MergeMethod; prs: Result<Pr[]> },
): Promise<PassResult> {
  const res: PassResult = { at: io.now(), merged: [], asked: [], skipped: [], errors: [] };
  const notes: string[] = [];
  // merging deletes the head branch, which can retarget the PRs stacked on it; their events may not say so yet (#624)
  const mayBeGone = new Set<string>();
  const state = readMergerState(io, p, o.hive, o.repo);
  if (!o.prs.ok) {
    res.errors.push(`cannot list PRs: ${o.prs.error}`);
  } else {
    const open = new Set(o.prs.value.map((x) => String(x.number)));
    for (const k of Object.keys(state.asked)) if (!open.has(k)) delete state.asked[k];
    for (const k of Object.keys(state.told ?? {})) if (!open.has(k)) delete state.told![k];
    for (const pr of o.prs.value) {
      if (mayBeGone.has(pr.baseRef)) {
        res.skipped.push({ pr: pr.number, why: `the merger tried to merge its base branch ${pr.baseRef} in this pass, which can retarget it` });
        continue;
      }
      const v = await judge(pr, githubReads(gh, o.account, o.repo, pr), { account: o.account, now: res.at });
      if (v.kind === "skip") {
        res.skipped.push({ pr: pr.number, why: v.why });
        if (v.tell && state.told?.[pr.number] !== v.tell) {
          const said = await tellNoChecks(gh, o.account, o.repo, pr.number, v.tell);
          if (said.ok) (state.told ??= {})[pr.number] = v.tell;
          else res.errors.push(`#${pr.number}: could not say on the PR that it has no check: ${said.error}`);
        }
        continue;
      }
      if (v.kind === "stale") {
        // the TM wakes only for a PR with no review label (wake.ts): left on, a stale review-passed parks the PR for good
        res.skipped.push({ pr: pr.number, why: v.why });
        // the reason is otherwise only in this machine's log, and a reviewer who never sees it writes the same review again
        // (#620). Said before the label comes off: once it is off, nothing brings the merger back here to say it
        const said = await tellStale(gh, o.account, o.repo, pr.number, v.sha, v.why);
        if (!said.ok) {
          res.errors.push(`#${pr.number}: could not say on the PR why review-passed does not count: ${said.error}`);
          continue;
        }
        const d = await gh.run(o.account, ["pr", "edit", String(pr.number), "-R", o.repo, "--remove-label", "review-passed"]);
        if (!d.ok) res.errors.push(`#${pr.number}: could not drop the stale review-passed: ${d.error}`);
        continue;
      }
      if (v.kind === "conflict") {
        if (state.asked[pr.number] === v.sha) continue;
        const posted = await askToRebase(gh, o.account, o.repo, pr.number);
        if (posted.ok) {
          state.asked[pr.number] = v.sha;
          res.asked.push(pr.number);
        } else res.errors.push(`#${pr.number}: could not ask for a rebase: ${posted.error}`);
        continue;
      }
      // --match-head-commit does not catch a retarget made since the gate read the events: read the base once more (#624)
      const base = await gh.run(o.account, ["pr", "view", String(pr.number), "-R", o.repo, "--json", "baseRefName", "--jq", ".baseRefName"]);
      if (!base.ok) {
        res.errors.push(`#${pr.number}: not merged, cannot read its base branch: ${base.error}`);
        continue;
      }
      if (base.value.trim() !== pr.baseRef) {
        res.skipped.push({ pr: pr.number, why: `its base branch is no longer ${pr.baseRef}: the next pass judges it again` });
        continue;
      }
      // open PRs stacked on this PR's head branch: deleting that branch makes GitHub close them, not retarget them (#626)
      const stacked = pr.fork ? [] : o.prs.value.filter((x) => x.number !== pr.number && x.baseRef === pr.headRef);
      const m = await gh.run(o.account, ["pr", "merge", String(pr.number), "-R", o.repo, `--${o.method}`, "--match-head-commit", v.sha, ...(stacked.length ? [] : ["--delete-branch"])]);
      if (stacked.length) {
        // the branch is kept until the stacked PRs point at the default branch, then deleted: nothing is closed (#626)
        // a refusal can still follow a merge, so the stacked PRs wait this pass unless the PR is read as still OPEN (#624)
        if (m.ok || !(await stillOpen(gh, o.account, o.repo, pr.number))) mayBeGone.add(pr.headRef);
        if (m.ok) {
          const moved = await retargetStacked(gh, o.account, o.repo, stacked, pr.baseRef);
          if (!moved.ok) res.errors.push(`#${pr.number}: merged, but could not retarget ${moved.error}`);
          else {
            const d = await gh.api(o.account, `repos/${o.repo}/git/refs/heads/${pr.headRef}`, "-X", "DELETE");
            if (!d.ok) res.errors.push(`#${pr.number}: merged, but could not delete ${pr.headRef}: ${d.error}`);
          }
        }
      } else if (!pr.fork && (m.ok || !(await stillOpen(gh, o.account, o.repo, pr.number)))) {
        // gh merges first and deletes the branch after, so a failure can follow a merge: only a PR read as still OPEN keeps
        // its branch for sure. A refusal that repeats every pass must not hold the stacked PRs back for good. A fork's
        // branch name is not one of ours, and its branch is not deleted
        mayBeGone.add(pr.headRef);
      }
      if (m.ok) res.merged.push(pr.number);
      // GitHub refuses when a push landed after the gate judged the head: the next pass judges the new head
      else res.errors.push(`#${pr.number}: merge refused: ${m.error}`);
    }
  }
  if (o.prs.ok) {
    const before = state.logged ?? {};
    const logged: Record<string, { why: string; at: number }> = {};
    for (const s of res.skipped) {
      const was = before[s.pr];
      if (was && was.why === s.why && res.at - was.at < SKIP_LOG_REPEAT_MS && res.at >= was.at) logged[s.pr] = was;
      else {
        logged[s.pr] = { why: s.why, at: res.at };
        notes.push(`#${s.pr} ${s.why}`);
      }
    }
    state.logged = logged;
  }
  res.skipNotes = notes;
  state.last = res;
  const w = writeJson(io, mergerStateFile(p, o.hive, o.repo), state);
  if (!w.ok) res.errors.push(w.error);
  return res;
}

/** points each PR stacked on a merged branch at the default branch; the first failure stops the rest (#626) */
async function retargetStacked(gh: GhAs, login: string, repo: string, stacked: Pr[], base: string): Promise<Result<void>> {
  for (const s of stacked) {
    const r = await gh.run(login, ["pr", "edit", String(s.number), "-R", repo, "--base", base]);
    if (!r.ok) return err(`#${s.number} to ${base}: ${r.error}`);
  }
  return ok(undefined);
}

/** true only when GitHub says so: an answer that cannot be read is false */
async function stillOpen(gh: GhAs, login: string, repo: string, n: number): Promise<boolean> {
  const r = await gh.run(login, ["pr", "view", String(n), "-R", repo, "--json", "state", "--jq", ".state"]);
  return r.ok && r.value.trim() === "OPEN";
}

async function askToRebase(gh: GhAs, login: string, repo: string, n: number): Promise<Result<void>> {
  const c = await gh.api(login, `repos/${repo}/issues/${n}/comments`, "--paginate", "--slurp");
  if (!c.ok) return c;
  let already = false;
  try {
    already = (JSON.parse(c.value) as { body?: string }[][]).flat().some((x) => String(x.body ?? "").includes(INTEGRATOR_MARKER));
  } catch {
    return err("comments are not JSON");
  }
  if (already) return ok(undefined);
  const r = await gh.run(login, [
    "pr",
    "comment",
    String(n),
    "-R",
    repo,
    "--body",
    `${INTEGRATOR_MARKER} Conflicts with the default branch. Author: please rebase onto it and push; it merges automatically once the review and every check pass.`,
  ]);
  return r.ok ? ok(undefined) : r;
}

/** how the merger's comment about a label that does not count starts; tellNoChecks must not count one as its own */
const STALE_NOTICE = `${MERGER_MARKER} review-passed does not count`;

/** one comment per head and reason, also across TM machines */
async function tellStale(gh: GhAs, login: string, repo: string, n: number, sha: string, why: string): Promise<Result<void>> {
  const body = [
    `${STALE_NOTICE}, so the merger takes it off: ${why}.`,
    "",
    `The head is ${sha}. review-passed counts only when the account that adds it first posts a comment whose first two lines are exactly these, naming the commit it reviewed:`,
    "",
    "```",
    REVIEW_MARKER,
    "Head: <full 40-character sha>",
    "```",
    "",
    "That account must not be the PR's author (the triagemaster's own PR excepted). Review the head again before marking it.",
  ].join("\n");
  const c = await gh.api(login, `repos/${repo}/issues/${n}/comments`, "--paginate", "--slurp");
  if (!c.ok) return c;
  try {
    if ((JSON.parse(c.value) as { body?: string }[][]).flat().some((x) => x.body === body)) return ok(undefined);
  } catch {
    return err("comments are not JSON");
  }
  const r = await gh.run(login, ["pr", "comment", String(n), "-R", repo, "--body", body]);
  return r.ok ? ok(undefined) : r;
}

/** one comment per head, also across TM machines: a MERGER_MARKER comment naming the full sha counts as said */
async function tellNoChecks(gh: GhAs, login: string, repo: string, n: number, sha: string): Promise<Result<void>> {
  const c = await gh.api(login, `repos/${repo}/issues/${n}/comments`, "--paginate", "--slurp");
  if (!c.ok) return c;
  let already = false;
  try {
    already = (JSON.parse(c.value) as { body?: string }[][]).flat().some((x) => {
      const body = String(x.body ?? "");
      return body.startsWith(MERGER_MARKER) && !body.startsWith(STALE_NOTICE) && body.includes(sha);
    });
  } catch {
    return err("comments are not JSON");
  }
  if (already) return ok(undefined);
  const body = [
    `${MERGER_MARKER} No check has reported on head ${sha}, so the merger does not merge it. It never merges a PR with no check.`,
    "",
    "Either no workflow covers this PR (add one that runs on pull requests), or its run was skipped or is waiting for approval.",
    "If CI is only added on the default branch, close and reopen this PR to start it. review-passed still counts. A new push or a new base branch needs a new review.",
    "If checks are only late, the merger merges this by itself once they are green.",
    "This is for the triagemaster or a person. Push nothing just for this unless asked.",
  ].join("\n");
  const r = await gh.run(login, ["pr", "comment", String(n), "-R", repo, "--body", body]);
  return r.ok ? ok(undefined) : r;
}

export const mergerId = (hive: string, repo: string) => `merger:${hive}:${repo}`;

/**
 * Children for the merger: one per project, paused ones included, only on the machine the hub names as the TM's, run as
 * the TM's account. Pausing stops new work, not finished work: a PR that passed review still merges (#367; otherwise it
 * goes stale and picks up conflicts). With no live state from the hub there is no merger anywhere: machines never elect
 * themselves (spec section 5).
 */
export function mergerLauncher(node: string, cli: string): Launcher {
  return (ctx) => {
    const tm = ctx.live?.tm;
    if (!tm || tm.machineId !== ctx.machine.machineId || !ctx.accounts.includes(tm.login)) return [];
    return ctx.hive.projects.map((x) => ({ id: mergerId(ctx.hive.id, x.repo), kind: "merger", hive: ctx.hive.id, account: tm.login, project: x.repo, cmd: node, args: [cli, "merger", ctx.hive.id, x.repo, tm.login] }));
  };
}
