// The merger (spec module 15, #332): one per project, a child of the daemon on the TM's machine. Every pass it judges
// each open PR with the gate below and merges the head it judged. Every read fails closed: an error or an empty answer
// is a skip with the reason, never a merge. Ported from hive_pr_gate / hive_merge_pr (old hive-env.sh) with their
// lessons kept as tests. There is no gh-only variant (spec section 1.2): every project gets this one merger.
import { join } from "node:path";
import { loadMachine } from "./config/load.js";
import type { GhAs } from "./io/ghas.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { slugDir } from "./paths.js";
import { err, ok, type Result } from "./result.js";
import { currentTm, type Launcher, type Live } from "./resolve.js";
import { checksDoneAndGreen, isReviewComment, REVIEW_MARKER, reviewedHead, type Pr, type PrCheck } from "./tracker.js";

export const MERGE_PASS_MS = 3 * 60_000;
/** a skip that holds with the same reason is logged again only this often (#561) */
export const SKIP_LOG_REPEAT_MS = 60 * 60_000;
/** checks can register late: a head with none is reported on the PR only this long after review-passed (#613) */
export const NO_CHECKS_GRACE_MS = 15 * 60_000;
/** after a base change, CI that never ran on the old base gets this long after the reopen to show up (#628) */
export const REOPEN_SETTLE_MS = 5 * 60_000;
/** the merger closes a PR for one base change at most this often (#628) */
const RECHECK_REPEAT_MS = 60 * 60_000;
/** a close this soon after the merger's notice is taken to be the merger's own (#628) */
const NOTICE_TO_CLOSE_MS = 5 * 60_000;
/** how long after such a close the merger still tries to reopen the PR (#628) */
const REOPEN_OWED_MS = 24 * 3600_000;
const REOPEN_TRIES = 3;
const REOPEN_RETRY_MS = 2_000;
/** first line of a PR comment carrying the TM reviewer's findings (rule 12 audit trail) */
export { REVIEW_MARKER };
export const INTEGRATOR_MARKER = "[INTEGRATOR]";
/** starts the first line of what the merger says on a PR it cannot merge; not INTEGRATOR_MARKER, which reads as a rebase request */
export const MERGER_MARKER = "[MERGER]";
/**
 * starts the comment the merger puts on a PR before it merges it with other PRs based on its branch. A later pass knows by
 * it that the branch is owed a move (#626)
 */
export const STACKED_NOTICE = `${MERGER_MARKER} Open PRs are stacked on this branch`;
/**
 * starts the note on a merged PR whose branch GitHub would not delete: a protected branch is long-lived, so later passes
 * leave the PRs into it that no notice names (#626)
 */
export const KEPT_NOTICE = `${MERGER_MARKER} This branch is kept`;
/**
 * starts the comment the merger puts on a PR before it closes and reopens it to run CI against its new base. A later pass
 * knows by it that a PR it finds closed is owed a reopen (#628)
 */
const RECHECK_NOTICE = `${MERGER_MARKER} Closing and reopening to check this against its new base`;
/** how many of a merged PR's newest comments are searched for that notice (#626) */
const NOTICE_WINDOW = 100;
/** anyone can comment on a public repo, so only these can have written a notice that counts (#626) */
const NOTICE_AUTHORS = ["OWNER", "MEMBER", "COLLABORATOR"];
const isNotice = (marker: string, body: unknown, association: unknown) => String(body ?? "").startsWith(marker) && NOTICE_AUTHORS.includes(String(association));
const isStackedNotice = (body: unknown, association: unknown) => isNotice(STACKED_NOTICE, body, association);
/** the PRs these notices name, each on its first line (#626) */
const namedIn = (notices: string[]) => new Set(notices.flatMap((b) => [...b.split("\n")[0]!.matchAll(/#(\d+)/g)].map((m) => Number(m[1]))));

export type MergeMethod = "merge" | "squash" | "rebase";

export type Verdict =
  | { kind: "merge"; sha: string }
  /** tell: the head sha to report on the PR as having no check, so the stall does not go unseen (#613). say: a comment to post on the PR unless it is already there (#628) */
  | { kind: "skip"; why: string; tell?: string; say?: string }
  /** the base changed (at `since`) and the PR has not been reopened since: the merger closes and reopens it (#628) */
  | { kind: "recheck"; sha: string; since: string }
  /** review-passed does not stand for a review of this head, against this base, by someone who may pass it: the merger drops the label so the PR reads as unreviewed and wakes the TM (#620) */
  | { kind: "stale"; sha: string; why: string }
  /** conflicts with the default branch: the author is asked once to rebase */
  | { kind: "conflict"; sha: string };

/** the GitHub reads the gate may need beyond the tracker snapshot; each is called only when the gate gets that far */
export interface GateReads {
  /**
   * ISO time of the latest "labeled review-passed" event and who added it; null when never added. retargetedAt is when
   * the PR's base branch last changed, null when it never did (#624). reopenedAt is when the PR was last reopened (#628).
   */
  reviewPassed(): Promise<Result<{ at: string; by: string; retargetedAt: string | null; reopenedAt: string | null } | null>>;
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

/** runs of these events test the head alone, so a change of base leaves their result standing (#628) */
const HEAD_ONLY_EVENTS = ["push", "workflow_dispatch", "schedule"];
const headOnly = (c: PrCheck) => HEAD_ONLY_EVENTS.includes(String(c.event));
/**
 * did the check start strictly after `since`. An Actions run goes by its suite, whose time a re-run keeps along with the
 * base it tests. A missing or unreadable time is not after (#628)
 */
const ranAfter = (c: PrCheck, since: string) => Date.parse((c.workflow != null ? c.suiteAt : c.startedAt) ?? "") > Date.parse(since);

/**
 * the jobs (workflow and name) that ran against an older base and have not run again since. A run that tests the head
 * alone does not stand in for one, nor does a skipped run for one that ran (#628)
 */
function jobsNotRunAgain(checks: PrCheck[], since: string): string[] {
  const job = (c: PrCheck) => `${c.workflow ?? ""}\u0000${c.name}`;
  const onBase = checks.filter((c) => !headOnly(c));
  const old = onBase.filter((c) => !ranAfter(c, since));
  const again = onBase.filter((c) => ranAfter(c, since));
  const skippedBefore = (o: PrCheck) => old.every((x) => job(x) !== job(o) || x.conclusion === "SKIPPED");
  const covered = (o: PrCheck) => again.some((n) => job(n) === job(o) && (n.conclusion !== "SKIPPED" || skippedBefore(o)));
  return [...new Set(old.filter((o) => !covered(o)).map((o) => o.name))];
}

/**
 * checksDoneAndGreen once the base has changed (#628). Old checks are dropped before the runs of a job collapse to the
 * newest, or an old re-run would hide the new one. Runs that test the head alone are judged apart from the others, or a
 * later one would hide a failed or running run against the new base
 */
function doneAndGreenSince(pr: Pr, since: string): ReturnType<typeof checksDoneAndGreen> {
  const alone = checksDoneAndGreen({ ...pr, checks: pr.checks.filter(headOnly) });
  const onBase = checksDoneAndGreen({ ...pr, checks: pr.checks.filter((x) => !headOnly(x) && ranAfter(x, since)) });
  return { done: alone.done && onBase.done, green: alone.green && onBase.green, pending: [...onBase.pending, ...alone.pending], failed: [...onBase.failed, ...alone.failed] };
}

/** the comment on a reopened PR whose jobs have not all run again (#628); nothing in it changes until the base does */
const notRunAgainBody = (since: string) =>
  [
    `${MERGER_MARKER} Checks have not run since this PR's base changed (${since}), so the merger does not merge it.`,
    "",
    "It has been reopened since, and not every job that ran against the old base has run again.",
    "Whoever holds this PR: push a commit (an empty one will do) to run them. A new head needs a new review.",
  ].join("\n");

const recheckBody = (base: string, since: string) =>
  [
    `${RECHECK_NOTICE}: it changed to ${base} at ${since}.`,
    "",
    "Checks run before that tested this head against another base. The merger closes and reopens this PR to run CI again. It merges it once every job has run again and is green, 5 minutes or more after that.",
    "review-passed still counts. Push nothing for this.",
  ].join("\n");

const leftClosedBody = (closedAt: string) =>
  [
    `${MERGER_MARKER} Please reopen this PR: the merger closed it (${closedAt}) to run its checks against its new base and could not reopen it.`,
    "",
    "It keeps trying for 24 hours. review-passed still counts.",
  ].join("\n");

/**
 * The merge gate, in order: ready and mergeable; not review-blocked; review-passed; then, on every PR, the label stands
 * for a review of this head (#620): the account that added it is not the PR's author (the TM's own PRs excepted, grill R2
 * Q6, #118), that account's newest REVIEW_MARKER comment names this head, the comment was last edited no later than
 * the label went on, and the PR's base branch has not changed since the comment was posted (#624: the head stays the
 * same, but the change reviewed was the one against the old base; an edit of an old comment is not a new review);
 * then every check finished and green, and at least one check exists.
 * A head with no check is never merged; NO_CHECKS_GRACE_MS after review-passed was added its skip also carries `tell`,
 * and the pass says so on the PR (#613).
 * Once the base has changed (#628), only checks that test the head alone or started after that change count, and the PR
 * is merged only when it has also been reopened since (else "recheck"), REOPEN_SETTLE_MS ago or more, and every job that
 * ran against the old base has run again; NO_CHECKS_GRACE_MS after the reopen a skip for a job that has not also carries
 * `say`, the comment that asks for a push.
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
  const since = passed.retargetedAt;
  const c = since === null ? checksDoneAndGreen(pr) : doneAndGreenSince(pr, since);
  if (!c.green) return { kind: "skip", why: `checks failed: ${c.failed.join(", ")}` };
  if (!c.done) return { kind: "skip", why: `checks still running: ${c.pending.join(", ")}` };
  if (since === null) return { kind: "merge", sha: pr.headSha };
  const reopened = Date.parse(passed.reopenedAt ?? "");
  // both negated, so a time that cannot be read is no reopen
  if (!(reopened > Date.parse(since))) return { kind: "recheck", sha: pr.headSha, since };
  if (!(ctx.now - reopened >= REOPEN_SETTLE_MS)) return { kind: "skip", why: `reopened less than ${REOPEN_SETTLE_MS / 60_000} minutes ago: waiting for its checks to start` };
  const missing = jobsNotRunAgain(pr.checks, since);
  if (missing.length) {
    const overdue = ctx.now - reopened >= NO_CHECKS_GRACE_MS;
    return { kind: "skip", why: `checks have not run since its base changed (${since}): ${missing.join(", ")}`, ...(overdue ? { say: notRunAgainBody(since) } : {}) };
  }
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
      const reopened = ev.value.filter((e) => e.event === "reopened").pop();
      const when = (e: any) => (e ? String(e.created_at) : null);
      return ok(last ? { at: String(last.created_at), by: String(last.actor?.login ?? ""), retargetedAt: when(moved), reopenedAt: when(reopened) } : null);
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

/**
 * whether the hub, lately, names this machine and `login` as the triagemaster's. The merger asks for itself, from the live
 * state the daemon keeps: it outlives a daemon that died or hangs, and after a sleep its timer can beat the daemon's tick (#679)
 */
export function stillTriagemaster(io: Io, p: Paths, hive: string, login: string): boolean {
  const machine = loadMachine(io, p);
  const live = readJson<Live>(io, p.live(hive));
  const tm = currentTm(live.ok ? live.value : null, io.now());
  return machine.ok && !!tm && tm.machineId === machine.value.machineId && tm.login.toLowerCase() === login.toLowerCase();
}

const NOT_TM = "this machine is not the triagemaster's by the hub's latest word, so nothing more is merged or changed";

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
  o: { hive: string; repo: string; account: string; method: MergeMethod; prs: Result<Pr[]>; still: () => boolean },
): Promise<PassResult> {
  const res: PassResult = { at: io.now(), merged: [], asked: [], skipped: [], errors: [] };
  const notes: string[] = [];
  // merging usually deletes the head branch, at once or once the PRs on it are moved (#626), and they can then be
  // retargeted with their events not saying so yet (#624)
  const mayBeGone = new Set<string>();
  const holds: Holds = { kept: new Set(), owed: new Set(), waiting: new Set(), unread: new Set(), targets: new Set() };
  const state = readMergerState(io, p, o.hive, o.repo);
  if (!o.still()) return { ...res, skipNotes: [NOT_TM] };
  // before anything is merged, and also when the open PRs cannot be listed (#628)
  await reopenOwed(io, gh, o.account, o.repo, holds, res.errors, notes);
  if (!o.prs.ok) {
    res.errors.push(`cannot list PRs: ${o.prs.error}`);
  } else {
    const open = new Set(o.prs.value.map((x) => String(x.number)));
    for (const k of Object.keys(state.asked)) if (!open.has(k)) delete state.asked[k];
    for (const k of Object.keys(state.told ?? {})) if (!open.has(k)) delete state.told![k];
    // moves an earlier pass could not finish, or did not see, are owed by GitHub's record alone. A branch with a PR open
    // from it is asked about too: it may have been pushed to, or used again, since the merge (#626)
    await moveStacked(gh, o.account, o.repo, [...new Set(o.prs.value.map((x) => x.baseRef))], holds, res.errors);
    for (const pr of o.prs.value) {
      // asked again for each PR: a pass over many takes long enough for the role to move
      if (!o.still()) {
        notes.push(NOT_TM);
        break;
      }
      const held = mayBeGone.has(pr.baseRef) ? `the merger tried to merge its base branch ${pr.baseRef} in this pass, which can retarget it` : heldBy(holds, pr);
      if (held) {
        res.skipped.push({ pr: pr.number, why: held });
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
        if (v.say) {
          const said = await sayOnce(gh, o.account, o.repo, pr.number, v.say);
          if (!said.ok) res.errors.push(`#${pr.number}: could not say on the PR that its checks have not run: ${said.error}`);
        }
        continue;
      }
      if (v.kind === "recheck") {
        res.skipped.push({ pr: pr.number, why: `not reopened since its base changed (${v.since}): to be closed and reopened` });
        const again = await closeAndReopen(io, gh, o.account, o.repo, pr, v.since, holds);
        if (!again.ok) res.errors.push(`#${pr.number}: ${again.error}`);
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
      const branch = await branchPlan(gh, o.account, o.repo, pr, holds);
      if (!branch.ok) {
        res.errors.push(`#${pr.number}: not merged, ${branch.error}`);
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
      if (!o.still()) {
        notes.push(NOT_TM);
        break;
      }
      const m = await gh.run(o.account, ["pr", "merge", String(pr.number), "-R", o.repo, `--${o.method}`, "--match-head-commit", v.sha, ...(branch.value === "delete" ? ["--delete-branch"] : [])]);
      // gh merges first and deletes the branch after, so a failure can follow a merge: only a PR read as still OPEN keeps
      // its branch for sure. A refusal that repeats every pass must not hold the stacked PRs back for good. A fork's
      // branch name is not one of ours, and its branch is not deleted
      if (!pr.fork && branch.value !== "keep" && (m.ok || !(await stillOpen(gh, o.account, o.repo, pr.number)))) {
        mayBeGone.add(pr.headRef);
        if (branch.value === "move") await moveStacked(gh, o.account, o.repo, [pr.headRef], holds, res.errors);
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

/**
 * what merging a PR does with its head branch. Deleting a branch closes the open PRs based on it, so "delete" (at once,
 * with the merge) is only for one with none. "keep": the default branch (a PR from it into a release branch, say) and one
 * whose delete GitHub refused before are never deleted, and the PRs into them stay. "move": the PR now carries the notice, and its PRs are moved off the branch,
 * which is then deleted (#626)
 */
async function branchPlan(gh: GhAs, login: string, repo: string, pr: Pr, holds: Holds): Promise<Result<"delete" | "keep" | "move">> {
  if (pr.fork) return ok("delete");
  if (pr.headRef === holds.defaultBranch || holds.kept.has(pr.headRef)) return ok("keep");
  if (holds.closedUnread) return err(`cannot tell whether a PR the merger closed still needs ${pr.headRef}, which merging would delete`);
  const stacked = await stackedOn(gh, login, repo, pr.headRef);
  if (!stacked.ok) return err(`cannot list the PRs stacked on ${pr.headRef}: ${stacked.error}`);
  if (!stacked.value.length) return ok("delete");
  const said = await tellStacked(gh, login, repo, pr.number, pr.baseRef, stacked.value);
  return said.ok ? ok("move") : err(`could not say on the PR that other PRs are stacked on it: ${said.error}`);
}

/** the numbers of the open PRs based on a branch, as GitHub lists them now: the pass's snapshot can be too old (#626) */
async function stackedOn(gh: GhAs, login: string, repo: string, branch: string): Promise<Result<number[]>> {
  const r = await gh.api(login, `repos/${repo}/pulls?state=open&base=${encodeURIComponent(branch)}&per_page=100`, "--paginate", "--slurp");
  if (!r.ok) return r;
  try {
    const all = (JSON.parse(r.value) as { number: number; base: { ref: string } }[][]).flat();
    return ok(all.filter((x) => x.base.ref === branch).map((x) => x.number));
  } catch {
    return err("the PR list is not JSON");
  }
}

/**
 * says on PR n which PRs are stacked on its branch, unless notices that moveStacked would count already name them all,
 * also ones another TM machine posted (#626)
 */
async function tellStacked(gh: GhAs, login: string, repo: string, n: number, base: string, stacked: number[]): Promise<Result<void>> {
  const c = await gh.api(login, `repos/${repo}/issues/${n}/comments`, "--paginate", "--slurp");
  if (!c.ok) return c;
  try {
    const all = (JSON.parse(c.value) as { body?: string; author_association?: string }[][]).flat();
    const named = namedIn(all.slice(-NOTICE_WINDOW).filter((x) => isStackedNotice(x.body, x.author_association)).map((x) => String(x.body)));
    if (stacked.every((s) => named.has(s))) return ok(undefined);
  } catch {
    return err("comments are not JSON");
  }
  const body = `${STACKED_NOTICE}: ${stacked.map((s) => `#${s}`).join(", ")}.\nWhen this PR merges, the merger moves them to ${base} and then deletes this branch if GitHub allows it.`;
  const r = await gh.run(login, ["pr", "comment", String(n), "-R", repo, "--body", body]);
  return r.ok ? ok(undefined) : r;
}

/** what moveStacked found, so that the pass does not merge a PR it would be wrong to merge now (#626) */
interface Holds {
  /** as the query about branches answered it */
  defaultBranch?: string;
  /** the closed PRs could not be read, so one left closed may need any branch: none is deleted (#628) */
  closedUnread?: boolean;
  /** branches GitHub refused to delete before */
  kept: Set<string>;
  /** merged branches that every PR had to be moved off, done or not */
  owed: Set<string>;
  /** PRs that had to be moved off a branch that stays: the others into it need not wait */
  waiting: Set<number>;
  /** branches that could not be read, so they may be merged ones */
  unread: Set<string>;
  /** where a move that did not finish leads, and the base of a PR left closed (#628): merging a PR from such a branch would delete it */
  targets: Set<string>;
}

function heldBy(h: Holds, pr: Pr): string | null {
  if (h.owed.has(pr.baseRef)) return `a PR from its base branch ${pr.baseRef} was merged, and PRs are being moved off that branch`;
  if (h.waiting.has(pr.number)) return `it has to be moved off ${pr.baseRef}, whose PR it was stacked on was merged`;
  if (h.unread.has(pr.baseRef)) return `cannot tell whether its base branch ${pr.baseRef} is already merged`;
  // the default branch is never deleted, so a PR from it has nothing to wait for
  if (!pr.fork && pr.headRef !== h.defaultBranch && h.targets.has(pr.headRef)) return `PRs still wait for its head branch ${pr.headRef} (to be moved to it, or reopened on it), which merging it would delete`;
  return null;
}

/**
 * Moves open PRs off each of these branches that is owed it: not the default branch, with a merged PR of ours from it that
 * carries the merger's notice; they go to that PR's base. A branch still at the merged commit, with no other PR of ours
 * open from it, is done with: every PR on it is moved, then it is deleted. One that was pushed to, is in use again or
 * whose delete GitHub refused stays, and only the PRs the notices name are moved. All of it is read from GitHub, so a later pass does what an earlier
 * one could not (#626)
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
async function moveStacked(gh: GhAs, login: string, repo: string, branches: string[], holds: Holds, errors: string[]): Promise<void> {
  if (!branches.length) return;
  const [owner, name] = repo.split("/");
  const each = (f: (i: number) => string) => branches.map((_, i) => f(i)).join(" ");
  const ref = (i: number) =>
    `b${i}:ref(qualifiedName:$b${i}){target{oid} associatedPullRequests(states:MERGED,last:50){nodes{number baseRefName headRefOid isCrossRepository comments(last:${NOTICE_WINDOW}){nodes{body authorAssociation}}}} open:associatedPullRequests(states:OPEN,last:10){nodes{number isCrossRepository}}}`;
  const query = `query($owner:String!,$name:String!,${each((i) => `$b${i}:String!`)}){repository(owner:$owner,name:$name){defaultBranchRef{name} ${each(ref)}}}`;
  const r = await gh.api(login, "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, ...branches.flatMap((b, i) => ["-f", `b${i}=refs/heads/${b}`]));
  let found: any;
  if (r.ok) {
    try {
      found = JSON.parse(r.value)?.data?.repository;
    } catch {
      // not JSON
    }
  }
  if (!found?.defaultBranchRef) {
    for (const b of branches) holds.unread.add(b);
    errors.push(`cannot tell whether these branches are merged ones with PRs still on them (${branches.join(", ")}): ${r.ok ? "GitHub's answer cannot be read" : r.error}`);
    return;
  }
  holds.defaultBranch = String(found.defaultBranchRef.name);
  const notices = (n: any): string[] => n.comments.nodes.filter((c: any) => isStackedNotice(c.body, c.authorAssociation)).map((c: any) => String(c.body));
  for (const [i, branch] of branches.entries()) {
    const at = found[`b${i}`];
    if (!at || branch === holds.defaultBranch) continue;
    const ours = at.associatedPullRequests.nodes.filter((n: any) => !n.isCrossRepository);
    // on any of its merged PRs: a later release from the same branch carries no note of its own
    if (ours.some((n: any) => n.comments.nodes.some((c: any) => isNotice(KEPT_NOTICE, c.body, c.authorAssociation)))) holds.kept.add(branch);
    const noticed = ours.filter((n: any) => notices(n).length);
    const merged = noticed.filter((n: any) => n.headRefOid === at.target.oid).pop() ?? noticed.pop();
    if (!merged) continue;
    const inUse = at.open.nodes.some((n: any) => !n.isCrossRepository && n.number !== merged.number);
    const whole = merged.headRefOid === at.target.oid && !inUse && !holds.kept.has(branch);
    const target: string = merged.baseRefName;
    const say = (what: string) => errors.push(`#${merged.number}: merged, but ${what}`);
    const stacked = await stackedOn(gh, login, repo, branch);
    if (!stacked.ok) {
      // which PRs are on it is not known, so both ends wait
      holds.owed.add(branch);
      holds.targets.add(target);
      say(`could not retarget the PRs stacked on ${branch} to ${target}, they cannot be listed: ${stacked.error}`);
      continue;
    }
    const named = namedIn(notices(merged));
    const move = whole ? stacked.value : stacked.value.filter((n) => named.has(n));
    if (!whole && !move.length) continue;
    if (whole) holds.owed.add(branch);
    else for (const n of move) holds.waiting.add(n);
    // a PR left closed may be based on it: the whole move waits, so that a later pass can still delete the branch (#628)
    if (whole && holds.closedUnread) continue;
    const stuck: string[] = [];
    for (const n of move) {
      const e = await gh.run(login, ["pr", "edit", String(n), "-R", repo, "--base", target]);
      if (!e.ok) stuck.push(`#${n} to ${target}: ${e.error}`);
    }
    if (stuck.length) {
      holds.targets.add(target);
      say(`could not retarget ${stuck.join("; ")}`);
      continue;
    }
    // nor while a PR based on it is left closed (#628): GitHub would not reopen that one
    if (!whole || holds.targets.has(branch)) continue;
    const d = await gh.api(login, `repos/${repo}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, "-X", "DELETE");
    // GitHub may have deleted it already. A delete that failed holds no target: every PR is off the branch
    if (d.ok || d.error.includes("Reference does not exist")) continue;
    say(`could not delete ${branch}: ${d.error}`);
    // 422 is a refusal (protection or a ruleset), not an outage: noted on GitHub, so every later pass knows it
    if (!d.error.includes("HTTP 422")) continue;
    const note = `${KEPT_NOTICE}: GitHub refused to delete ${branch}. The merger leaves it, and the PRs into it from now on.`;
    const c = await gh.run(login, ["pr", "comment", String(merged.number), "-R", repo, "--body", note]);
    if (!c.ok) say(`could not note that ${branch} is kept: ${c.error}`);
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** OPEN, CLOSED or MERGED */
async function prState(gh: GhAs, login: string, repo: string, n: number): Promise<Result<string>> {
  const r = await gh.run(login, ["pr", "view", String(n), "-R", repo, "--json", "state", "--jq", ".state"]);
  return r.ok ? ok(r.value.trim()) : r;
}

/** true only when GitHub says so: an answer that cannot be read is false */
async function stillOpen(gh: GhAs, login: string, repo: string, n: number): Promise<boolean> {
  const r = await prState(gh, login, repo, n);
  return r.ok && r.value === "OPEN";
}

async function commentsOf(gh: GhAs, login: string, repo: string, n: number): Promise<Result<{ body?: string; author_association?: string; created_at?: string }[]>> {
  const c = await gh.api(login, `repos/${repo}/issues/${n}/comments`, "--paginate", "--slurp");
  if (!c.ok) return c;
  try {
    return ok((JSON.parse(c.value) as { body?: string; author_association?: string; created_at?: string }[][]).flat());
  } catch {
    return err("comments are not JSON");
  }
}

/** posts the comment unless the PR already carries exactly it, so it is said once, also across TM machines */
async function sayOnce(gh: GhAs, login: string, repo: string, n: number, body: string): Promise<Result<void>> {
  const c = await commentsOf(gh, login, repo, n);
  if (!c.ok) return c;
  if (c.value.some((x) => x.body === body)) return ok(undefined);
  const r = await gh.run(login, ["pr", "comment", String(n), "-R", repo, "--body", body]);
  return r.ok ? ok(undefined) : r;
}

async function reopen(io: Io, gh: GhAs, login: string, repo: string, n: number): Promise<Result<string>> {
  const once = () => gh.run(login, ["pr", "reopen", String(n), "-R", repo]);
  let r = await once();
  for (let i = 1; i < REOPEN_TRIES && !r.ok; i++) {
    await io.sleep(REOPEN_RETRY_MS);
    r = await once();
  }
  return r;
}

/**
 * closes and reopens a PR so that CI runs against its new base (#628). The notice goes on first: by it a later pass knows
 * that a PR left closed is the merger's to reopen
 */
async function closeAndReopen(io: Io, gh: GhAs, login: string, repo: string, pr: Pr, since: string, holds: Holds): Promise<Result<void>> {
  const n = pr.number;
  const state = await prState(gh, login, repo, n);
  if (!state.ok) return err(`not closed, cannot read its state: ${state.error}`);
  if (state.value !== "OPEN") return ok(undefined);
  const body = recheckBody(pr.baseRef, since);
  const said = await commentsOf(gh, login, repo, n);
  if (!said.ok) return err(`not closed, cannot read its comments: ${said.error}`);
  // negated, so a comment time that cannot be read counts as just posted
  if (said.value.some((x) => x.body === body && isNotice(RECHECK_NOTICE, x.body, x.author_association) && !(io.now() - Date.parse(x.created_at ?? "") >= RECHECK_REPEAT_MS))) return ok(undefined);
  const posted = await gh.run(login, ["pr", "comment", String(n), "-R", repo, "--body", body]);
  if (!posted.ok) return err(`not closed, could not say on the PR why it would be: ${posted.error}`);
  // no --delete-branch: the PR comes straight back
  const closed = await gh.run(login, ["pr", "close", String(n), "-R", repo]);
  if (!closed.ok) {
    const now = await prState(gh, login, repo, n);
    if (!(now.ok && now.value === "CLOSED")) return err(`could not close it to run its checks again: ${closed.error}`);
  }
  const back = await reopen(io, gh, login, repo, n);
  if (back.ok) return ok(undefined);
  holds.targets.add(pr.baseRef);
  return err(`closed to run its checks again and could not be reopened, so it is left closed until a later pass can: ${back.error}`);
}

const CLOSED_PRS = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){closed: pullRequests(states: CLOSED, first: 20, orderBy: {field: UPDATED_AT, direction: DESC}){nodes{number closedAt baseRefName comments(last: 20){nodes{body createdAt authorAssociation}} timelineItems(last: 1, itemTypes: [REOPENED_EVENT]){nodes{... on ReopenedEvent{createdAt}}}}}}}`;

/**
 * reopens the PRs the merger closed and did not get reopened, this pass or an earlier one, on this machine or another:
 * all of it is read from GitHub. It looks at the 20 most recently updated closed PRs, for REOPEN_OWED_MS after the close
 * (#628)
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
async function reopenOwed(io: Io, gh: GhAs, login: string, repo: string, holds: Holds, errors: string[], notes: string[]): Promise<void> {
  const [owner, name] = repo.split("/");
  const r = await gh.api(login, "graphql", "-f", `query=${CLOSED_PRS}`, "-f", `owner=${owner}`, "-f", `name=${name}`);
  let found: any;
  if (r.ok) {
    try {
      found = JSON.parse(r.value)?.data?.repository;
    } catch {
      // not JSON
    }
  }
  const nodes = found?.closed?.nodes;
  if (!Array.isArray(nodes)) {
    holds.closedUnread = true;
    errors.push(`cannot tell whether a PR the merger closed is still closed: ${r.ok ? "GitHub's answer cannot be read" : r.error}`);
    return;
  }
  for (const pr of nodes) {
    const closedAt = Date.parse(pr.closedAt);
    if (!(io.now() - closedAt < REOPEN_OWED_MS)) continue;
    const reopenedAt = Date.parse(pr.timelineItems?.nodes?.[0]?.createdAt ?? "");
    const owed = (pr.comments?.nodes ?? []).some((c: any) => {
      if (!isNotice(RECHECK_NOTICE, c.body, c.authorAssociation)) return false;
      const at = Date.parse(c.createdAt);
      return closedAt >= at && closedAt - at <= NOTICE_TO_CLOSE_MS && !(reopenedAt >= at);
    });
    if (!owed) continue;
    const back = await reopen(io, gh, login, repo, pr.number);
    if (back.ok) {
      notes.push(`#${pr.number} reopened: the merger had closed it and it had stayed closed`);
      continue;
    }
    holds.targets.add(String(pr.baseRefName));
    errors.push(`#${pr.number}: the merger closed it and cannot reopen it, so it is left closed: ${back.error}`);
    const asked = await sayOnce(gh, login, repo, pr.number, leftClosedBody(String(pr.closedAt)));
    if (!asked.ok) errors.push(`#${pr.number}: could not ask on the PR for someone to reopen it: ${asked.error}`);
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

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
  return sayOnce(gh, login, repo, n, body);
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
 * goes stale and picks up conflicts). With no live state from the hub, or only an old one, there is no merger anywhere:
 * machines never elect themselves (spec section 5, #679).
 */
export function mergerLauncher(node: string, cli: string): Launcher {
  return (ctx) => {
    const tm = currentTm(ctx.live, ctx.now);
    if (!tm || tm.machineId !== ctx.machine.machineId || !ctx.accounts.includes(tm.login)) return [];
    return ctx.hive.projects.map((x) => ({ id: mergerId(ctx.hive.id, x.repo), kind: "merger", hive: ctx.hive.id, account: tm.login, project: x.repo, cmd: node, args: [cli, "merger", ctx.hive.id, x.repo, tm.login] }));
  };
}
