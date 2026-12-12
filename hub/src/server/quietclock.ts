// The quiet clock of a human claim (epic #488, ticket #494). A member who claims a ticket builds it themselves; a claim that
// goes quiet must not hold the ticket for ever.
//   activity   a push to the claim's branch (`<ticket>-<slug>`, ADR 0005), an update to its open PR, or a comment from the
//              claimant on the ticket or its PR. The `[CLAIM]` comment starts the clock.
//   24 hours   the hub raises a Decision for the claimant (keep or release): a decision block on the ticket, labelled
//              `ready-for-human` so the Decisions panel shows it. Answering "keep" resets the clock; answering "release"
//              releases it at once. Any activity after the Decision was raised withdraws it.
//   48 hours   the hub releases the claim: removes `claimed-by-human` (and the Decision's `ready-for-human`), unassigns the
//              member and comments with the branch, the PR and the last push. The ticket returns to the triagemaster's pool.
// Wall-clock hours, weekends included. Shaped like the `verifying` job (verifying.ts): a throttled check, one row per ticket
// in the hub's database, a GitHub error on one ticket never stops the rest, and the next run retries.
import type Database from "better-sqlite3";
import { DECISION_MARK } from "./decision-block.js";
import type { GhComment, GhIssue } from "./github.js";
import { isoToEpoch, linkedIssues } from "./parse.js";

export const QUIET_DECISION_SEC = 24 * 3600;
export const QUIET_RELEASE_SEC = 48 * 3600;
export const QUIET_EVERY_SEC = 300;

export const HUMAN_LABEL = "claimed-by-human";
const READY_FOR_HUMAN = "ready-for-human";
/** how the Decisions panel words an answer (store.ts decide): the comment the hub posts for a member's answer */
const ANSWER = /^\s*Decision \(via site, ([^)]+)\):\s*([\s\S]*)$/i;

export const KEEP_OPTION = "Keep it: I am still working on it";
export const RELEASE_OPTION = "Release it: let the hive take it back";

export interface QuietClockDeps {
  db: Database.Database;
  /** the repos (owner/name) of the hive's projects, looked up each run: the projects follow the hive's project list */
  repos: () => string[];
  github: {
    openIssues(repo: string): Promise<GhIssue[]>;
    issueComments(repo: string, n: number): Promise<GhComment[]>;
    claimBranch(repo: string, n: number): Promise<{ name: string; pushedAt: number | null } | null>;
    comment(repo: string, n: number, body: string): Promise<void>;
    setLabels(repo: string, n: number, labels: string[]): Promise<void>;
    unassign(repo: string, n: number, logins: string[]): Promise<void>;
  };
  now?: () => number;
}

interface ClockRow {
  claimant: string;
  first_seen: number;
  decision_at: number | null;
  kept_at: number | null;
}

type Answer = { at: number; release: boolean };

const names = (i: GhIssue) => i.labels.map((l) => l.name);
const hours = (sec: number) => Math.floor(sec / 3600);
const when = (t: number) => new Date(t * 1000).toISOString();

/** what a member answered, from the comment's text: only an answer that starts with "release" releases (the option, or the member's own words) */
function isRelease(answerText: string): boolean {
  const t = answerText
    .replace(/^(?:>\s*)+/gm, "")
    .replace(/^\s*yes,\s*go with the recommendation:\s*/i, "")
    .trim();
  return /^release\b/i.test(t);
}

export class QuietClock {
  private now: () => number;
  private checkedAt = 0;
  private busy = false;
  /** why each claim is where it is right now (kept for the tests and the logs; not a health reason) */
  readonly status = new Map<string, string>();

  constructor(private deps: QuietClockDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    deps.db.exec(`CREATE TABLE IF NOT EXISTS quiet_clock (
      repo TEXT NOT NULL, issue INTEGER NOT NULL, claimant TEXT NOT NULL, first_seen INTEGER NOT NULL,
      decision_at INTEGER, kept_at INTEGER, PRIMARY KEY (repo, issue));`);
  }

  /** run at most once per QUIET_EVERY_SEC; one run at a time. Errors never escape (the next run retries). */
  async check(): Promise<void> {
    if (this.busy || this.now() - this.checkedAt < QUIET_EVERY_SEC) return;
    this.busy = true;
    this.checkedAt = this.now();
    try {
      for (const repo of this.deps.repos()) await this.repo(repo).catch(() => undefined);
    } finally {
      this.busy = false;
    }
  }

  private async repo(repo: string): Promise<void> {
    const all = await this.deps.github.openIssues(repo);
    const claimed = all.filter((i) => !i.pull_request && i.state !== "closed" && names(i).includes(HUMAN_LABEL));
    const live = new Set(claimed.map((i) => i.number));
    // a ticket that is no longer under a claim (released by hand, closed, merged) has no clock
    for (const r of this.deps.db.prepare("SELECT issue FROM quiet_clock WHERE repo = ?").all(repo) as { issue: number }[]) {
      if (!live.has(r.issue)) {
        this.deps.db.prepare("DELETE FROM quiet_clock WHERE repo = ? AND issue = ?").run(repo, r.issue);
        this.status.delete(`${repo}#${r.issue}`);
      }
    }
    const prs = all.filter((i) => i.pull_request && i.state !== "closed");
    for (const issue of claimed) await this.judge(repo, issue, prs).catch(() => undefined);
  }

  private row(repo: string, issue: GhIssue, claimant: string): ClockRow {
    const now = this.now();
    const db = this.deps.db;
    const had = db.prepare("SELECT claimant FROM quiet_clock WHERE repo = ? AND issue = ?").get(repo, issue.number) as { claimant: string } | undefined;
    // a new claimant starts a new claim: nothing of the last one's clock carries over
    if (had && had.claimant.toLowerCase() !== claimant.toLowerCase()) db.prepare("DELETE FROM quiet_clock WHERE repo = ? AND issue = ?").run(repo, issue.number);
    db.prepare("INSERT OR IGNORE INTO quiet_clock (repo, issue, claimant, first_seen) VALUES (?, ?, ?, ?)").run(repo, issue.number, claimant, now);
    return db.prepare("SELECT claimant, first_seen, decision_at, kept_at FROM quiet_clock WHERE repo = ? AND issue = ?").get(repo, issue.number) as ClockRow;
  }

  private async judge(repo: string, issue: GhIssue, prs: GhIssue[]): Promise<void> {
    const n = issue.number;
    const key = `${repo}#${n}`;
    const now = this.now();
    const stored = this.deps.db.prepare("SELECT claimant FROM quiet_clock WHERE repo = ? AND issue = ?").get(repo, n) as { claimant: string } | undefined;
    const claimant = issue.assignees[0]?.login ?? stored?.claimant;
    if (!claimant) return void this.status.set(key, "claimed but assigned to nobody: nothing to time");
    const w = this.row(repo, issue, claimant);
    const me = claimant.toLowerCase();

    const comments = await this.deps.github.issueComments(repo, n);
    const pr = prs.find((p) => linkedIssues(`${p.title}\n${p.body ?? ""}`).includes(n)) ?? null;
    const prComments = pr ? await this.deps.github.issueComments(repo, pr.number) : [];
    const branch = await this.deps.github.claimBranch(repo, n);

    // when the claim started (its newest [CLAIM] comment), then every kind of activity
    const stamp = (c: GhComment) => isoToEpoch(c.created_at) ?? null;
    const times: number[] = [];
    const claimAt = comments.filter((c) => /^\s*\[CLAIM\]/i.test(c.body ?? "")).map(stamp).filter((t): t is number => t !== null);
    if (claimAt.length) times.push(Math.max(...claimAt));
    // the hub's own comments (a Decision, an answer posted for a member) are not the claimant's work
    const mine = (c: GhComment) => c.user?.login.toLowerCase() === me && !(c.body ?? "").includes(DECISION_MARK) && !ANSWER.test(c.body ?? "");
    for (const c of [...comments, ...prComments]) if (mine(c)) times.push(stamp(c) ?? 0);
    if (pr?.updated_at) times.push(isoToEpoch(pr.updated_at) ?? 0);
    if (branch?.pushedAt) times.push(branch.pushedAt);
    if (w.kept_at) times.push(w.kept_at);
    const lastActivity = () => (times.length ? Math.max(...times) : w.first_seen);

    // a member's answer to the Decision this job raised
    if (w.decision_at) {
      const answers: Answer[] = comments.flatMap((c) => {
        const m = ANSWER.exec(c.body ?? "");
        const at = stamp(c);
        return m && at !== null && at >= w.decision_at! ? [{ at, release: isRelease(m[2]!) }] : [];
      });
      const answer = answers.sort((a, b) => b.at - a.at)[0];
      if (answer?.release) return await this.release(repo, issue, claimant, pr, branch, lastActivity(), "its claimant answered the Decision: release it");
      if (answer) {
        // keep: the clock starts again at the answer. The panel already took the Decision off (its label); do it here too for an answer given any other way.
        this.deps.db.prepare("UPDATE quiet_clock SET decision_at = NULL, kept_at = ? WHERE repo = ? AND issue = ?").run(answer.at, repo, n);
        w.decision_at = null;
        w.kept_at = answer.at;
        times.push(answer.at);
        if (names(issue).includes(READY_FOR_HUMAN)) await this.deps.github.setLabels(repo, n, names(issue).filter((l) => l !== READY_FOR_HUMAN));
      }
    }

    const last = lastActivity();
    const quiet = now - last;
    if (quiet >= QUIET_RELEASE_SEC) return await this.release(repo, issue, claimant, pr, branch, last, `no activity for ${hours(quiet)} hours`);
    if (quiet < QUIET_DECISION_SEC) {
      // activity after a Decision was raised: it is moot, so take it off the panel
      if (w.decision_at) {
        this.deps.db.prepare("UPDATE quiet_clock SET decision_at = NULL WHERE repo = ? AND issue = ?").run(repo, n);
        if (names(issue).includes(READY_FOR_HUMAN)) await this.deps.github.setLabels(repo, n, names(issue).filter((l) => l !== READY_FOR_HUMAN));
      }
      return void this.status.set(key, `active: last activity ${when(last)}`);
    }
    if (w.decision_at) return void this.status.set(key, `quiet since ${when(last)}: the Decision is waiting for ${claimant}`);
    await this.raise(repo, issue, claimant, last);
    this.status.set(key, `quiet since ${when(last)}: the Decision was raised for ${claimant}`);
  }

  /** the Decision: a block on the ticket, and `ready-for-human` so the Decisions panel shows it */
  private async raise(repo: string, issue: GhIssue, claimant: string, last: number): Promise<void> {
    const n = issue.number;
    const body = [
      DECISION_MARK,
      `**Question:** ${claimant}, are you still working on #${n}?`,
      "**Context:**",
      `#${n} (${issue.title}) is claimed by ${claimant} to build themselves, outside the hive. Nothing has happened on it since ${when(last)}: no push to its branch, no update to its PR, no comment from ${claimant}.`,
      `If it stays quiet for ${hours(QUIET_RELEASE_SEC)} hours in all, the hub releases the claim and the hive continues on the branch and PR.`,
      "**Options:**",
      `- ${KEEP_OPTION}`,
      `- ${RELEASE_OPTION}`,
      "**Recommended:** Keep it if you are still on it: the clock starts again. Otherwise release it, so the hive can pick it up where you stopped.",
    ].join("\n");
    await this.deps.github.comment(repo, n, body);
    // recorded as soon as the comment is posted, so a failing label call below never posts a second block
    this.deps.db.prepare("UPDATE quiet_clock SET decision_at = ? WHERE repo = ? AND issue = ?").run(this.now(), repo, n);
    const labels = names(issue);
    if (!labels.includes(READY_FOR_HUMAN)) await this.deps.github.setLabels(repo, n, [...labels, READY_FOR_HUMAN]);
  }

  /** end the claim: the ticket returns to the triagemaster's pool (it keeps `ready-for-agent`), the Decision (if any) is closed */
  private async release(repo: string, issue: GhIssue, claimant: string, pr: GhIssue | null, branch: { name: string; pushedAt: number | null } | null, last: number, why: string): Promise<void> {
    const n = issue.number;
    const lines = [
      `Releasing the human claim on #${n}: ${why}. ${claimant} no longer holds it, and it returns to the triagemaster's pool.`,
      `- Branch: ${branch ? `\`${branch.name}\`${branch.pushedAt ? ` (last push ${when(branch.pushedAt)})` : ""}` : "none found"}`,
      `- PR: ${pr ? `#${pr.number}` : "none"}`,
      `- Last activity: ${when(last)}`,
      "Whoever the ticket goes to next continues on that branch and PR.",
    ];
    if (issue.assignees.length) await this.deps.github.unassign(repo, n, issue.assignees.map((a) => a.login));
    await this.deps.github.comment(repo, n, lines.join("\n"));
    await this.deps.github.setLabels(repo, n, names(issue).filter((l) => l !== HUMAN_LABEL && l !== READY_FOR_HUMAN));
    this.deps.db.prepare("DELETE FROM quiet_clock WHERE repo = ? AND issue = ?").run(repo, n);
    this.status.delete(`${repo}#${n}`);
  }
}
