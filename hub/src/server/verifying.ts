// Closing what nothing else closes (#457). Two kinds of issue stayed open after all their work was done. In the hive's own repo
// (claude-hive) they are:
//   verifying  a ticket labelled `verifying` (hive rule 4.6): its code merged, its PRs said `Refs #N`, so GitHub did not close it, and
//              no pass ever looks at it again. The hub closes it when its live condition is met:
//                - it names a `Live check: <id>` (issue body or a comment): the fix runs everywhere (see below), and that check has
//                  passed on every machine with a fresh report for WATCH_SEC without a break;
//                - it names none: the fix runs everywhere.
//              "Runs everywhere": the ticket's newest merged PR touches machine code (core/, template/) and every machine with a fresh
//              report runs a release containing the merge; otherwise (hub, docs) the hub has redeployed since the merge.
//              A failing check keeps it open (it was not verified before, so it is not `fix-failed`).
//              A ticket the hub cannot judge (no merged PR names it; nothing reports its check) or whose check has failed for
//              ESCALATE_SEC goes to the triagemaster (below); the hub goes on closing it if its condition is met later.
//   epic       an open `epic` closes once every one of its sub-issues is closed.
// In every other project (#661) only `verifying` tickets are watched, and none is ever closed: the hub cannot check another project's fix
// live, so it reads no `Live check:` line. After ESCALATE_SEC the ticket goes to the triagemaster.
// The triagemaster (#710): a member is never asked whether a ticket is done or what work is left. The hub comments once and adds
// `needs-triage`, leaving `verifying` and `ready-for-agent` on, and the triagemaster judges it (hive-triage). While the ticket
// carries `needs-triage` or `ready-for-human` its clock does not run. One the hub has asked about before, in any repo, is asked
// about again only after REASK_SEC.
// In every repo the clock of a ticket ends when it is no longer open and `verifying`, so labelling it again starts a new one.
// Comments name the evidence. Everything is retried by the next check; a GitHub error never stops the rest.
import type Database from "better-sqlite3";
import { DECISION_MARK, parseDecisionBlock } from "./decision-block.js";
import { HUB_RAISED_MARK } from "../shared/core/settled.js";
import type { GhComment, GhIssue, GhMergedPull } from "./github.js";
import { type CheckResult, HUB_DEPLOY_SEC, INSIDERS, type MachineReport, MACHINE_FRESH_SEC, WATCH_SEC, isMachineCode, liveKeyOf, versionOf } from "./verify.js";

/** the question the hub asked members before #710; kept only to recognise those old blocks (`askedBefore`) */
export const VERIFYING_QUESTION = (title: string): string => `Is "${title}" done: can it be closed, or what work is left?`;
export const ESCALATE_SEC = 24 * 3600;
/** how long after its clock started again a ticket the hub has asked about before is asked about a second time */
export const REASK_SEC = 7 * 24 * 3600;
export const CLOSE_EVERY_SEC = 600;
/** how far back the merged PRs that name a `verifying` ticket are read */
export const TICKET_PR_DAYS = 30;
/** the first line of the hub's comment to the triagemaster starts with this, then the start of the ticket's clock */
const CHECK_MARK = "<!-- hive-verifying-check ";

export interface ClosureDeps {
  db: Database.Database;
  /** the claude-hive repo (owner/name), or null when the hub has no hive project */
  hiveRepo: () => string | null;
  /** every project's repo (owner/name); the hive's own may be among them */
  repos: () => string[];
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
  /** the comment is posted and `needs-triage` is not yet on */
  escalated: number;
}

const names = (i: GhIssue) => i.labels.map((l) => l.name);
const mentions = (text: string | null, n: number) => new RegExp(`(?<![\\w/])#${n}(?!\\d)`).test(text ?? "");

/** with the triagemaster or a person: nothing to ask, and the clock does not run */
const parked = (i: GhIssue) => names(i).some((l) => l === "needs-triage" || l === "ready-for-human");

/** the hub asked about the ticket in this comment: its comment to the triagemaster, or a decision block it raised before #710 */
function askedBefore(c: GhComment): boolean {
  const body = c.body ?? "";
  if (body.startsWith(CHECK_MARK)) return true;
  if (!body.includes(DECISION_MARK) || !body.includes(HUB_RAISED_MARK)) return false;
  const [head, tail] = VERIFYING_QUESTION("\0").split("\0") as [string, string];
  const question = parseDecisionBlock(body)?.question ?? "";
  return question.startsWith(head) && question.endsWith(tail);
}

/**
 * The options and recommendation of a check question. Every one-click answer must name a result: the panel adds its own
 * "Yes" button to a block whose recommendation names no option, and that click would say nothing about what was seen
 */
export const CHECK_OPTIONS = ["It works", "It does not", "Not tried yet"] as const;
export const CHECK_RECOMMENDED = "Not tried yet. Try it first, then answer with what happened.";

/** the comment that hands a ticket to the triagemaster. Complete by itself: a machine on an older release has the old skill */
function triageComment(mark: string, why: string): string {
  return [
    mark,
    `**For the triagemaster: judge this \`verifying\` ticket.** Its code merged and it waits to be seen working. ${why} It has waited more than ${Math.floor(ESCALATE_SEC / 3600)} hours.`,
    "",
    "No member is asked whether it is done or what work is left: find that out from the ticket, its PRs and what is running. Then do one of these four, and comment why. This comment, not the usual Discord report or call-notes triage step, says what to do with this ticket:",
    "",
    "- **There is evidence that it works:** close the ticket, naming the evidence.",
    `- **It waits on an event that has not happened yet** (the next dev call, say): take off \`needs-triage\` only and ask nothing. The hub asks you again after ${REASK_SEC / 86400} days.`,
    `- **A person can do or see something now:** comment a decision block (hive rules section 2, item 9) whose question names that check in plain words, with the options ${CHECK_OPTIONS.map((o) => `"${o}"`).join(", ")} and the recommendation "${CHECK_RECOMMENDED}"; add \`ready-for-human\`; take off \`verifying\`, \`needs-triage\`, \`ready-for-agent\` and the assignee (a \`claimed-by-human\` ticket keeps its assignee). When the answer comes back, never assign a ticket that works: close it. "Not tried yet" is no result: add \`verifying\` back.`,
    "- **Code work is left:** take off `verifying` and `needs-triage`, and keep or add `ready-for-agent`.",
  ].join("\n");
}

export class ClosureWatcher {
  private now: () => number;
  private checkedAt = 0;
  private busy = false;
  /** compare results that cannot change: "<merge>...<version>" -> contains */
  private contains = new Map<string, boolean>();
  /** what holds each open `verifying` ticket right now, by `owner/name#n` (kept for the tests and the logs; not a health reason) */
  readonly waiting = new Map<string, string>();

  constructor(private deps: ClosureDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    deps.db.exec(`CREATE TABLE IF NOT EXISTS verifying_watch (
      repo TEXT NOT NULL, issue INTEGER NOT NULL, first_seen INTEGER NOT NULL, quiet_since INTEGER, bad_since INTEGER,
      escalated INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (repo, issue));`);
  }

  /** run at most once per CLOSE_EVERY_SEC; one run at a time. Errors never escape (the next run retries). */
  async check(): Promise<void> {
    if (this.busy || this.now() - this.checkedAt < CLOSE_EVERY_SEC) return;
    const hive = this.deps.hiveRepo();
    const others = this.deps.repos().filter((r) => r.toLowerCase() !== hive?.toLowerCase());
    if (!hive && !others.length) return;
    this.busy = true;
    this.checkedAt = this.now();
    try {
      if (hive) {
        await this.closeVerifying(hive).catch(() => undefined);
        await this.closeEpics(hive).catch(() => undefined);
      }
      for (const repo of others) await this.handOverVerifying(repo).catch(() => undefined);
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

  /** the ticket's clock. A parked ticket's starts when the triagemaster or the person is done with it */
  private clock(repo: string, issue: GhIssue): WatchRow {
    const w = this.row(repo, issue.number);
    if (!parked(issue)) return w;
    const now = this.now();
    const bad = w.bad_since === null ? null : now;
    this.deps.db.prepare("UPDATE verifying_watch SET first_seen = ?, bad_since = ?, escalated = 0 WHERE repo = ? AND issue = ?").run(now, bad, repo, issue.number);
    return { ...w, first_seen: now, bad_since: bad, escalated: 0 };
  }

  private forget(repo: string, n: number): void {
    this.deps.db.prepare("DELETE FROM verifying_watch WHERE repo = ? AND issue = ?").run(repo, n);
    this.waiting.delete(`${repo}#${n}`);
  }

  /** a repo's open `verifying` tickets; the clocks of its other tickets are dropped (only once the list was read) */
  private async watched(repo: string): Promise<GhIssue[]> {
    const open = (await this.deps.github.openIssues(repo)).filter((i) => !i.pull_request && names(i).includes("verifying") && !names(i).includes("fix-failed"));
    const live = new Set(open.map((i) => i.number));
    for (const r of this.deps.db.prepare("SELECT issue FROM verifying_watch WHERE repo = ?").all(repo) as { issue: number }[]) {
      if (!live.has(r.issue)) this.forget(repo, r.issue);
    }
    for (const key of this.waiting.keys()) if (key.startsWith(`${repo}#`)) this.waiting.delete(key);
    return open;
  }

  private async closeVerifying(repo: string): Promise<void> {
    const open = await this.watched(repo);
    if (!open.length) return;
    const pulls = (await this.deps.github.mergedPulls(repo, TICKET_PR_DAYS)).filter((p) => p.merge_commit_sha && (!p.base || p.base.ref === (p.base.repo?.default_branch ?? "main")));
    for (const issue of open) await this.judge(repo, issue, pulls).catch(() => undefined);
  }

  private async judge(repo: string, issue: GhIssue, pulls: GhMergedPull[]): Promise<void> {
    const n = issue.number;
    const now = this.now();
    const w = this.clock(repo, issue);
    if (w.escalated) return await this.addTriage(repo, n);
    const hold = (why: string) => void this.waiting.set(`${repo}#${n}`, why);
    const stuck = (why: string, since: number) =>
      now - since >= ESCALATE_SEC ? this.askTriage(repo, issue, w, `The hub cannot tell that the fix works: ${why}.`) : hold(why);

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
    this.forget(repo, issue.number);
  }

  // ---------- verifying tickets of the other projects ----------

  private async handOverVerifying(repo: string): Promise<void> {
    for (const issue of await this.watched(repo)) await this.handOver(repo, issue).catch(() => undefined);
  }

  /** a ticket the hub has no way to check: after ESCALATE_SEC, the triagemaster */
  private async handOver(repo: string, issue: GhIssue): Promise<void> {
    const w = this.clock(repo, issue);
    if (w.escalated) return await this.addTriage(repo, issue.number);
    if (this.now() - w.first_seen < ESCALATE_SEC) return void this.waiting.set(`${repo}#${issue.number}`, "waits on a live check the hub cannot make");
    await this.askTriage(repo, issue, w, "The hub cannot check this project's fix live.");
  }

  // ---------- the triagemaster ----------

  /** comment once, then `needs-triage`; a ticket asked about before waits REASK_SEC */
  private async askTriage(repo: string, issue: GhIssue, w: WatchRow, why: string): Promise<void> {
    const n = issue.number;
    const said = (await this.deps.github.issueComments(repo, n)).filter((c) => INSIDERS.has(c.author_association ?? ""));
    const mark = `${CHECK_MARK}${w.first_seen} -->`;
    // this clock's comment landed although its call failed, or the hub stopped before noting it: only the label is missing
    if (!said.some((c) => c.body?.startsWith(mark))) {
      if (this.now() - w.first_seen < REASK_SEC && said.some(askedBefore)) return void this.waiting.set(`${repo}#${n}`, "asked about before: asked again later");
      await this.deps.github.comment(repo, n, triageComment(mark, why));
    }
    this.deps.db.prepare("UPDATE verifying_watch SET escalated = 1 WHERE repo = ? AND issue = ?").run(repo, n);
    await this.addTriage(repo, n);
  }

  /** added, not set, so a label changed meanwhile is not overwritten; then the clock starts again */
  private async addTriage(repo: string, n: number): Promise<void> {
    await this.deps.github.addLabel(repo, n, "needs-triage", "d4c5f9", "waits for the triagemaster");
    this.deps.db.prepare("UPDATE verifying_watch SET first_seen = ?, escalated = 0 WHERE repo = ? AND issue = ?").run(this.now(), repo, n);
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
