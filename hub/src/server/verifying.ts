// Closing what nothing else closes (#457). Two kinds of claude-hive issue stayed open after all their work was done:
//   verifying  a ticket labelled `verifying` (hive rule 4.6): its code merged, its PRs said `Refs #N`, so GitHub did not close it, and
//              no pass ever looks at it again. The hub closes it when its live condition is met:
//                - it names a `Live check: <id>` (issue body or a comment): the fix runs everywhere (see below), and that check has
//                  passed on every machine with a fresh report for WATCH_SEC without a break;
//                - it names none: the fix runs everywhere.
//              "Runs everywhere": the ticket's newest merged PR touches machine code (core/, template/) and every machine with a fresh
//              report runs a release containing the merge; otherwise (hub, docs) the hub has redeployed since the merge.
//              A failing check keeps it open (it was not verified before, so it is not `fix-failed`).
//              A ticket the hub cannot judge (no merged PR names it; nothing reports its check) or whose check has failed for
//              ESCALATE_SEC is handed to a person after ESCALATE_SEC: a decision block, `ready-for-human`, no longer `verifying`.
//   epic       an open `epic` closes once every one of its sub-issues is closed.
// Comments name the evidence. Everything is retried by the next check; a GitHub error never stops the rest.
import type Database from "better-sqlite3";
import { DECISION_MARK } from "./decision-block.js";
import { HUB_RAISED_MARK } from "../shared/core/settled.js";
import type { GhComment, GhIssue, GhMergedPull } from "./github.js";
import { type CheckResult, HUB_DEPLOY_SEC, type MachineReport, MACHINE_FRESH_SEC, WATCH_SEC, isMachineCode, liveKeyOf, versionOf } from "./verify.js";

/** the question of the escalation block; core's `isHubRaised` knows it by the marker line (its wording patterns are only for blocks posted before the marker, which numbered the ticket) */
export const VERIFYING_QUESTION = (title: string): string => `Is "${title}" done: can it be closed, or what work is left?`;
export const ESCALATE_SEC = 24 * 3600;
export const CLOSE_EVERY_SEC = 600;
/** how far back the merged PRs that name a `verifying` ticket are read */
export const TICKET_PR_DAYS = 30;

export interface ClosureDeps {
  db: Database.Database;
  /** the claude-hive repo (owner/name), or null when the hub has no hive project */
  hiveRepo: () => string | null;
  github: {
    openIssues(repo: string): Promise<GhIssue[]>;
    issueComments(repo: string, n: number): Promise<GhComment[]>;
    mergedPulls(repo: string, days: number): Promise<GhMergedPull[]>;
    pullFiles(repo: string, n: number): Promise<string[]>;
    compare(repo: string, base: string, head: string): Promise<"ahead" | "behind" | "identical" | "diverged" | null>;
    epics(repo: string): Promise<GhIssue[]>;
    subIssues(repo: string, n: number): Promise<GhIssue[]>;
    comment(repo: string, n: number, body: string): Promise<void>;
    addLabel(repo: string, n: number, name: string, color?: string, description?: string): Promise<void>;
    setLabels(repo: string, n: number, labels: string[]): Promise<void>;
    close(repo: string, n: number): Promise<void>;
  };
  machines: () => MachineReport[];
  checks: () => CheckResult[];
  now?: () => number;
}

interface WatchRow {
  first_seen: number;
  quiet_since: number | null;
  bad_since: number | null;
  escalated: number;
}

const names = (i: GhIssue) => i.labels.map((l) => l.name);
const mentions = (text: string | null, n: number) => new RegExp(`(?<![\\w/])#${n}(?!\\d)`).test(text ?? "");

export class ClosureWatcher {
  private now: () => number;
  private checkedAt = 0;
  private busy = false;
  /** compare results that cannot change: "<merge>...<version>" -> contains */
  private contains = new Map<string, boolean>();
  /** what holds each open `verifying` ticket right now (kept for the tests and the logs; not a health reason) */
  readonly waiting = new Map<number, string>();

  constructor(private deps: ClosureDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    deps.db.exec(`CREATE TABLE IF NOT EXISTS verifying_watch (
      repo TEXT NOT NULL, issue INTEGER NOT NULL, first_seen INTEGER NOT NULL, quiet_since INTEGER, bad_since INTEGER,
      escalated INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (repo, issue));`);
  }

  /** run at most once per CLOSE_EVERY_SEC; one run at a time. Errors never escape (the next run retries). */
  async check(): Promise<void> {
    if (this.busy) return;
    const repo = this.deps.hiveRepo();
    if (!repo || this.now() - this.checkedAt < CLOSE_EVERY_SEC) return;
    this.busy = true;
    this.checkedAt = this.now();
    try {
      await this.closeVerifying(repo).catch(() => undefined);
      await this.closeEpics(repo).catch(() => undefined);
    } finally {
      this.busy = false;
    }
  }

  // ---------- verifying tickets ----------

  private row(repo: string, n: number): WatchRow {
    const now = this.now();
    this.deps.db.prepare("INSERT OR IGNORE INTO verifying_watch (repo, issue, first_seen) VALUES (?, ?, ?)").run(repo, n, now);
    return this.deps.db.prepare("SELECT first_seen, quiet_since, bad_since, escalated FROM verifying_watch WHERE repo = ? AND issue = ?").get(repo, n) as WatchRow;
  }

  private setRow(repo: string, n: number, quiet: number | null, bad: number | null): void {
    this.deps.db.prepare("UPDATE verifying_watch SET quiet_since = ?, bad_since = ? WHERE repo = ? AND issue = ?").run(quiet, bad, repo, n);
  }

  private async closeVerifying(repo: string): Promise<void> {
    const open = (await this.deps.github.openIssues(repo)).filter((i) => !i.pull_request && names(i).includes("verifying") && !names(i).includes("fix-failed"));
    this.waiting.clear();
    if (!open.length) return;
    const pulls = (await this.deps.github.mergedPulls(repo, TICKET_PR_DAYS)).filter((p) => p.merge_commit_sha && (!p.base || p.base.ref === (p.base.repo?.default_branch ?? "main")));
    for (const issue of open) await this.judge(repo, issue, pulls).catch(() => undefined);
  }

  private async judge(repo: string, issue: GhIssue, pulls: GhMergedPull[]): Promise<void> {
    const n = issue.number;
    const now = this.now();
    const w = this.row(repo, n);
    if (w.escalated) return await this.finishEscalation(repo, issue);
    const hold = (why: string) => void this.waiting.set(n, why);
    const stuck = (why: string, since: number) => (now - since >= ESCALATE_SEC ? this.escalate(repo, issue, why) : hold(why));

    const last = pulls.filter((p) => mentions(p.body, n) || mentions(p.title, n)).sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at))[0];
    if (!last) return stuck(`no merged PR in the last ${TICKET_PR_DAYS} days names this ticket, so the hub cannot tell what has to run`, w.first_seen);

    // is the newest merged PR running?
    const mergedAt = Math.floor(Date.parse(last.merged_at) / 1000);
    const machineCode = isMachineCode(await this.deps.github.pullFiles(repo, last.number));
    const fresh = this.freshMachines();
    let where: string;
    if (!machineCode) {
      if (now - mergedAt < HUB_DEPLOY_SEC) return hold("the hub is redeploying");
      where = "the hub (the merge touches no machine code)";
    } else {
      if (!fresh.length) return hold("no machine has a fresh report");
      const waiting: string[] = [];
      for (const m of fresh) {
        const v = versionOf(m.release);
        if (!v) waiting.push(`${m.machineId} reports no release`);
        else if (!(await this.includes(repo, last.merge_commit_sha!, v))) waiting.push(`${m.machineId} runs ${m.release}`);
      }
      if (waiting.length) {
        this.setRow(repo, n, null, w.bad_since);
        return hold(`waiting on ${waiting.join("; ")}`);
      }
      where = `every machine (${fresh.length} reporting ${[...new Set(fresh.map((m) => m.release))].join(", ")})`;
    }

    const key = await this.liveKey(repo, issue);
    if (!key) return await this.finish(repo, issue, `PR #${last.number} (merged ${last.merge_commit_sha!.slice(0, 7)}) runs on ${where}. This ticket names no \`Live check:\`, so that is the whole check.`);

    const freshIds = new Set(fresh.map((m) => m.machineId));
    const results = this.deps.checks().filter((c) => c.id.toLowerCase() === key && (!machineCode || freshIds.has(c.machineId)));
    if (!results.length) {
      this.setRow(repo, n, null, null);
      return stuck(`no machine reports its live check \`${key}\``, w.first_seen);
    }
    const bad = results.filter((c) => c.status !== "PASS");
    if (bad.length) {
      const badSince = w.bad_since ?? now;
      this.setRow(repo, n, null, badSince); // a failing check keeps the ticket open and restarts the quiet time
      return stuck(`its live check \`${key}\` is not passing: ${bad[0].machineId} reports ${bad[0].status}`, badSince);
    }
    const quiet = w.quiet_since ?? now;
    this.setRow(repo, n, quiet, null);
    if (now - quiet < WATCH_SEC) return hold(`its live check \`${key}\` has passed since ${new Date(quiet * 1000).toISOString()}; closes after ${Math.floor(WATCH_SEC / 3600)}h`);
    const machines = [...new Set(results.map((c) => c.machineId))].sort();
    await this.finish(
      repo,
      issue,
      `PR #${last.number} runs on ${where}, and its live check \`${key}\` has passed on ${machines.join(", ")} for ${Math.floor(WATCH_SEC / 3600)}h without a break.`,
    );
  }

  /** the `Live check:` a ticket names: its body first, then its comments oldest first */
  private async liveKey(repo: string, issue: GhIssue): Promise<string | null> {
    const inBody = liveKeyOf(issue.body);
    if (inBody) return inBody;
    const comments = await this.deps.github.issueComments(repo, issue.number);
    return liveKeyOf(...comments.map((c) => c.body ?? null));
  }

  private async includes(repo: string, merge: string, v: string): Promise<boolean> {
    const k = `${merge}...${v}`;
    const known = this.contains.get(k);
    if (known !== undefined) return known;
    const s = await this.deps.github.compare(repo, merge, v);
    const yes = s === "ahead" || s === "identical";
    if (s !== null) this.contains.set(k, yes);
    return yes;
  }

  private freshMachines(): MachineReport[] {
    const since = this.now() - MACHINE_FRESH_SEC;
    return this.deps.machines().filter((m) => m.reportedAt >= since);
  }

  private async finish(repo: string, issue: GhIssue, evidence: string): Promise<void> {
    await this.deps.github.comment(repo, issue.number, `✅ Verified live, closing: ${evidence}`);
    await this.deps.github.close(repo, issue.number);
    await this.deps.github.addLabel(repo, issue.number, "verified", "0e8a16", "the fix runs everywhere and its live check stayed quiet").catch(() => undefined);
    this.deps.db.prepare("DELETE FROM verifying_watch WHERE repo = ? AND issue = ?").run(repo, issue.number);
    this.waiting.delete(issue.number);
  }

  /** hand a ticket the hub cannot judge to a person: one decision block, then `ready-for-human` instead of `verifying` */
  private async escalate(repo: string, issue: GhIssue, why: string): Promise<void> {
    const n = issue.number;
    const body = [
      DECISION_MARK,
      HUB_RAISED_MARK,
      `**Question:** ${VERIFYING_QUESTION(issue.title)}`,
      "**Context:**",
      `All the code for this ticket merged, and it was labelled \`verifying\` so the hub would close it once the fix is seen working live.`,
      `The hub cannot do that: ${why}.`,
      `It has waited more than ${Math.floor(ESCALATE_SEC / 3600)} hours, so it is handed to a person.`,
      "**Options:**",
      "- Close it: the fix works (or the remaining step is done)",
      "- Keep it open and say what is left to do or check",
      "**Recommended:** Close it if you have seen the fix working; otherwise answer with what is left, and the hive will turn it back into work.",
    ].join("\n");
    await this.deps.github.comment(repo, n, body);
    this.deps.db.prepare("UPDATE verifying_watch SET escalated = 1 WHERE repo = ? AND issue = ?").run(repo, n);
    await this.finishEscalation(repo, issue);
  }

  private async finishEscalation(repo: string, issue: GhIssue): Promise<void> {
    const labels = names(issue).filter((l) => l !== "verifying" && l !== "ready-for-agent");
    if (!labels.includes("ready-for-human")) labels.push("ready-for-human");
    await this.deps.github.setLabels(repo, issue.number, labels);
    this.deps.db.prepare("DELETE FROM verifying_watch WHERE repo = ? AND issue = ?").run(repo, issue.number);
    this.waiting.delete(issue.number);
  }

  // ---------- epics ----------

  private async closeEpics(repo: string): Promise<void> {
    for (const e of (await this.deps.github.epics(repo)).filter((i) => i.state !== "closed" && !i.pull_request)) {
      try {
        const subs = await this.deps.github.subIssues(repo, e.number);
        // a full page may have more behind it: never close on a part
        if (!subs.length || subs.length >= 100 || subs.some((s) => s.state !== "closed")) continue;
        await this.deps.github.comment(repo, e.number, `✅ Every sub-issue is closed (${subs.map((s) => `#${s.number}`).join(", ")}), so this epic is done. Closing it.`);
        await this.deps.github.close(repo, e.number);
      } catch {
        /* retried by the next run */
      }
    }
  }
}
