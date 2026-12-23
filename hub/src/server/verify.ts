// Fix verification (2026-12-01, hive.md rule 33; reads the new hive's reports since #388): a hive fix is done when it works on the live hive, not when its PR merges. Fixes kept
// merging while the same problems went on, because a merged fix never reached the machines and nothing looked afterwards. Every
// claude-hive PR merged into the default branch with `Fixes #N` (or Closes / Resolves) after the verifier first started is tracked:
//   deploying  merged; waiting until it runs. A PR that changes core/ or template/ (machine code) runs when every machine with a fresh report
//              runs a release containing the merge commit (the report's release: a tag, or dev@<sha> for a checkout, compared on GitHub).
//              A PR that touches neither (the hub, docs) runs once the hub has redeployed (HUB_DEPLOY_SEC after the merge).
//              Still deploying after DEPLOY_AMBER_SEC: amber, naming what blocks it.
//   watching   running everywhere, and the issue or PR names a `Live check: <check id>` (e.g. H02, D06). A FAIL or UNKNOWN of that
//              check on a fresh machine counts only after WATCH_GRACE_SEC (the old result needs a report or two to clear). FAIL is a
//              hit at once; UNKNOWN only once it has lasted HIT_PERSIST_SEC (a passing blip is not a failure). A hit is not proof that
//              the problem came back, since one check covers many causes (#668): it becomes a question. Quiet for WATCH_SEC: verified.
//   asked      the check failed again: the hub opened a question ticket (`needs-triage`, so it is standing work for the triagemaster until
//              it is answered) with the failure text. An insider answers it in a comment: `Same cause` (failed) or `Another cause: <why>`
//              (the reason goes on the fix's ticket, and that failure no longer counts; WATCH_SEC starts again once the check passes).
//              Until then the ticket stays closed and is neither failed nor verified; a question closed with no answer is reopened.
//   verified   commented on the issue (with the releases it was seen on) and labelled `verified`. A fix with no live check is
//              verified once it runs everywhere.
//   failed     the problem came back (the answer was `Same cause`): the issue is reopened and labelled `fix-failed`, free for the
//              triagemaster to assign (no `claimed-by-human`, no assignee), the hive tab is told, and a red health reason stays for FAILED_RED_SEC (rule 31: file a root-cause ticket, not another patch).
import type Database from "better-sqlite3";
import type { ChatMessage } from "../shared/types.js";
import type { HealthReason } from "../shared/health.js";
import { PROTOCOL_TICK_MS, STALE_TICKS, type CheckStatus } from "../shared/core/protocol.js";
import type { GhComment, GhIssue, GhMergedPull } from "./github.js";
import { HUMAN_LABEL, READY_FOR_HUMAN } from "./quietclock.js";

export const DEPLOY_AMBER_SEC = 6 * 3600;
export const HUB_DEPLOY_SEC = 15 * 60;
export const WATCH_SEC = 24 * 3600;
export const WATCH_GRACE_SEC = 75 * 60;
export const HIT_PERSIST_SEC = 30 * 60;
export const FAILED_RED_SEC = 24 * 3600;
/** how often an open question is read for its answer, and how long it may wait before the health light says so */
export const ANSWER_EVERY_SEC = 300;
export const ASKED_AMBER_SEC = 2 * 3600;
/** a machine whose newest report is older than this runs nothing as far as the hub knows (the protocol's stale window) */
export const MACHINE_FRESH_SEC = (STALE_TICKS * PROTOCOL_TICK_MS) / 1000;
/** how far back merged PRs are read, and how often (the pull list is a few GitHub calls) */
export const PULL_DAYS = 3;
export const PULL_EVERY_SEC = 600;

export type FixStatus = "deploying" | "watching" | "asked" | "verified" | "failed";

export interface Fix {
  repo: string;
  issue: number;
  pr: number;
  mergeSha: string;
  mergedAt: number;
  title: string;
  /** a check id, from `Live check: <id>` in the PR or issue body; null when none was named */
  liveKey: string | null;
  /** the PR changes core/ or template/ (code the machines run); false: hub or docs only, running once the hub redeploys */
  machineCode: boolean;
  status: FixStatus;
  deployedAt: number | null;
  doneAt: number | null;
  /** while `asked`: the question ticket (null until GitHub has it), and since when */
  question: number | null;
  askedAt: number | null;
}

/** a machine's newest report (across the hives it serves): the release it runs and when it arrived, epoch s */
export interface MachineReport {
  machineId: string;
  /** a release tag (vX.Y.Z), or dev@<sha> for a checkout run from git; "" when the report names none */
  release: string;
  reportedAt: number;
}

/** one check result a machine reported; FAIL and UNKNOWN both count as not passing */
export interface CheckResult {
  machineId: string;
  id: string;
  scope: string;
  status: CheckStatus;
  detail: string;
}

export interface VerifyDeps {
  db: Database.Database;
  /** the claude-hive repo (owner/name), or null when the hub has no hive project */
  hiveRepo: () => string | null;
  github: {
    mergedPulls(repo: string, days: number): Promise<GhMergedPull[]>;
    pullFiles(repo: string, n: number): Promise<string[]>;
    /** null when the issue does not exist; throws on any other GitHub error */
    issue(repo: string, n: number): Promise<Pick<GhIssue, "body" | "title" | "state" | "labels" | "assignees"> | null>;
    openIssues(repo: string): Promise<Pick<GhIssue, "number" | "body" | "pull_request" | "author_association">[]>;
    issueComments(repo: string, n: number): Promise<GhComment[]>;
    createIssue(repo: string, title: string, body: string, labels: string[]): Promise<{ number: number }>;
    compare(repo: string, base: string, head: string): Promise<"ahead" | "behind" | "identical" | "diverged" | null>;
    comment(repo: string, n: number, body: string): Promise<void>;
    addLabel(repo: string, n: number, name: string, color?: string, description?: string): Promise<void>;
    setLabels(repo: string, n: number, labels: string[]): Promise<void>;
    unassign(repo: string, n: number, logins: string[]): Promise<void>;
    reopen(repo: string, n: number): Promise<void>;
    close(repo: string, n: number): Promise<void>;
  };
  /** every machine's newest report, across hives (the stale ones are left to the verifier to skip) */
  machines: () => MachineReport[];
  /** every check result on every machine, across hives */
  checks: () => CheckResult[];
  /** add a hive message to a chat tab */
  post: (m: Omit<ChatMessage, "id" | "time">) => void;
  /** the chat tab that hears about hive fixes */
  tab: string;
  now?: () => number;
}

const CLOSES = /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\s*:?\s+#(\d{1,7})\b/gi;
const LIVE = /^\s*(?:[-*]\s*)?live check:\s*`?([a-z][a-z0-9:@._-]{1,80})`?/im;

/** the issue numbers a PR body closes (Fixes / Closes / Resolves #N) */
export function closedBy(body: string | null): number[] {
  return [...new Set([...(body ?? "").matchAll(CLOSES)].map((m) => Number(m[1])))];
}

/** words that say a ticket has no live check ("Live check: none (verified when ...)"): not a check id */
const NO_CHECK = new Set(["none", "n/a", "na", "no", "nothing"]);

/** the check id (lower-cased) a `Live check: <id>` line names, or null; `Live check: none` names no check */
export function liveKeyOf(...bodies: (string | null)[]): string | null {
  for (const b of bodies) {
    const m = LIVE.exec(b ?? "");
    if (!m) continue;
    const key = m[1].toLowerCase();
    return NO_CHECK.has(key) ? null : key;
  }
  return null;
}

/**
 * does a PR's file list change code the machines run? That is `core/` (the daemon, plugin rules and skills) and `template/` (the old
 * scripts), not their tests. Machine code runs once every machine runs a release containing the merge; anything else (the hub, docs)
 * runs once the hub has redeployed. (Before #457 only `template/` counted, so a `core/` fix was judged by the hub's redeploy.)
 */
export function isMachineCode(files: string[]): boolean {
  return files.some((f) => (f.startsWith("core/") || f.startsWith("template/")) && !/(^|\/)tests?\//.test(f));
}

/** the writers whose words the hub acts on: the hive's repo is public, so anyone can open an issue or comment on one */
export const INSIDERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const insider = (x: { author_association?: string }) => INSIDERS.has(x.author_association ?? "");
const REASON_MAX = 1000;
/** GitHub refuses a title over 256 characters, and the question's own words take about 50 */
const TITLE_MAX = 180;

export type Answer = { same: true } | { same: false; reason: string };

/**
 * the answer a comment gives on its first line: `Same cause`, or `Another cause: <why>` (the why is required), after an optional
 * `[TAG]` or `[TAG] name:`. Null when it gives none. `Same cause` with more on its line ("Same cause: no, ...") is not taken as an
 * answer, since that one reopens a ticket: the hub asks for it again.
 */
export function answerOf(body: string | null | undefined): Answer | null {
  const text = (body ?? "").trim();
  for (const t of [text, text.replace(/^\[[^\]\n]{1,40}\]/, ""), text.replace(/^\[[^\]\n]{1,40}\][^\n:]{0,60}:/, "")]) {
    const said = t.replace(/^[\s*_`-]+/, "");
    if (/^same cause[*_`]*(?:[.!]|[ \t]*(?:\n|$))/i.test(said)) return { same: true };
    const other = /^another cause\b[*_`\s]*[:\u2013\u2014-]+[\s*_`]*([\s\S]*)$/i.exec(said);
    const reason = other?.[1].replace(/[\s*_`]+$/, "");
    if (reason) return { same: false, reason: reason.length > REASON_MAX ? `${reason.slice(0, REASON_MAX - 1)}…` : reason };
  }
  return null;
}

/** on every comment the hub itself writes on a question, so it never reads one as an answer it could not understand */
const ASK_NOTE = "<!-- hive-fix-check-note -->";
const HOW = "Comment again with `Same cause` alone on the first line, or `Another cause: <why>`, and the hub closes this.";

/** the checks that read the same thing on GitHub from every machine, so one failure shows on all of them */
const SHARED_CHECKS = new Set(["p03", "p04", "p05", "p06", "p07", "p09"]);
/**
 * one failure of a check: where, and its text with the numbers taken out (a count or a time in it is not a new failure; a ticket
 * number is). The machine is part of it whatever the scope (M05 reports one machine's release under its hive), and "" only for a
 * shared check. One missing from that list costs a second question; one wrongly on it would hide a real failure.
 */
type Failure = [machine: string, scope: string, detail: string];
const failureOf = (c: CheckResult): Failure => [SHARED_CHECKS.has(c.id.toLowerCase()) ? "" : c.machineId, c.scope, c.detail.replace(/(?<![#\d])\d+/g, "#")];
const sameFailure = (a: readonly unknown[], b: Failure) => b.every((x, i) => x === a[i]);
/** a failure answered `Another cause`, and when it was last seen (epoch s) */
type Excused = [...Failure, seen: number];
const parsed = <T>(json: string | null): T[] => (json ? (JSON.parse(json) as T[]) : []);

/** the version a release string is compared by: a dev checkout's sha, or the tag; null when there is none */
export function versionOf(release: string): string | null {
  const v = release.startsWith("dev@") ? release.slice(4) : release;
  return v ? v : null;
}

interface Row {
  repo: string;
  issue: number;
  pr: number;
  merge_sha: string;
  merged_at: number;
  title: string;
  live_key: string | null;
  machine_code: number;
  status: FixStatus;
  deployed_at: number | null;
  done_at: number | null;
  question: number | null;
  asked_at: number | null;
  /** what the open question is about: JSON Failure[], and the lines it shows */
  asked_about: string | null;
  asked_text: string | null;
  /** JSON Excused[]: failures answered `Another cause` that have not cleared yet; and when the last one cleared */
  excused: string | null;
  quiet_from: number | null;
}
const toFix = (r: Row): Fix => ({
  repo: r.repo, issue: r.issue, pr: r.pr, mergeSha: r.merge_sha, mergedAt: r.merged_at, title: r.title, liveKey: r.live_key,
  machineCode: r.machine_code !== 0, status: r.status, deployedAt: r.deployed_at, doneAt: r.done_at,
  question: r.question, askedAt: r.asked_at,
});

export class FixVerifier {
  private now: () => number;
  private pulledAt = 0;
  /** compare results that cannot change: "<merge>...<version>" -> contains */
  private contains = new Map<string, boolean>();
  /** per fix (repo#issue): what holds its deploy (shown in the amber text), and since when its live check has been hit */
  private blockers = new Map<string, string>();
  private hitSince = new Map<string, number>();
  /** when each open question was last read for its answer */
  private lookedAt = new Map<string, number>();
  private busy = false;
  /** merges before this (epoch s, the verifier's first start) are history, never tracked */
  private readonly since: number;

  constructor(private deps: VerifyDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    deps.db.exec(`CREATE TABLE IF NOT EXISTS fix_verify (
      repo TEXT NOT NULL, issue INTEGER NOT NULL, pr INTEGER NOT NULL, merge_sha TEXT NOT NULL, merged_at INTEGER NOT NULL,
      title TEXT NOT NULL, live_key TEXT, machine_code INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, deployed_at INTEGER, done_at INTEGER,
      PRIMARY KEY (repo, issue));
    CREATE TABLE IF NOT EXISTS fix_verify_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const cols = new Set((deps.db.prepare("PRAGMA table_info(fix_verify)").all() as { name: string }[]).map((c) => c.name));
    for (const [col, type] of [["question", "INTEGER"], ["asked_at", "INTEGER"], ["asked_about", "TEXT"], ["asked_text", "TEXT"], ["excused", "TEXT"], ["quiet_from", "INTEGER"]])
      if (!cols.has(col)) deps.db.exec(`ALTER TABLE fix_verify ADD COLUMN ${col} ${type}`);
    deps.db.prepare("INSERT OR IGNORE INTO fix_verify_meta (key, value) VALUES ('since', ?)").run(String(this.now()));
    this.since = Number((deps.db.prepare("SELECT value FROM fix_verify_meta WHERE key = 'since'").get() as { value: string }).value);
  }

  /** every tracked fix, newest merge first */
  list(): Fix[] {
    return (this.deps.db.prepare("SELECT * FROM fix_verify ORDER BY merged_at DESC").all() as Row[]).map(toFix);
  }

  /** fixes not verified yet, plus failures in their red window */
  open(): Fix[] {
    const now = this.now();
    return this.list().filter((f) => f.status === "deploying" || f.status === "watching" || f.status === "asked" || (f.status === "failed" && now - (f.doneAt ?? 0) < FAILED_RED_SEC));
  }

  /** what the chat sees: every fix not finished, plus those verified or failed in the last `days` days */
  recent(days = 7): Fix[] {
    const since = this.now() - days * 86400;
    return this.list().filter((f) => f.status === "deploying" || f.status === "watching" || f.status === "asked" || (f.doneAt ?? 0) >= since);
  }

  /** the health reasons fix verification adds: a failed fix (red), a fix not running everywhere after DEPLOY_AMBER_SEC, a question unanswered for ASKED_AMBER_SEC (amber) */
  reasons(): HealthReason[] {
    const now = this.now();
    const out: HealthReason[] = [];
    for (const f of this.open()) {
      if (f.status === "failed")
        out.push({ level: "red", key: `fix-failed:${f.issue}`, text: `hive fix #${f.issue} (PR #${f.pr}) did not work: "${f.liveKey}" came back after it reached every machine; it is reopened` });
      else if (f.status === "asked" && now - (f.askedAt ?? now) >= ASKED_AMBER_SEC)
        out.push({ level: "amber", key: `fix-question:${f.issue}`, text: `the triagemaster has not said for ${Math.floor((now - f.askedAt!) / 3600)}h whether a new failure of "${f.liveKey}" has the cause hive fix #${f.issue} was for: answer ${f.question === null ? "the question ticket (not on GitHub yet)" : `#${f.question}`}` });
      else if (f.status === "deploying" && now - f.mergedAt >= DEPLOY_AMBER_SEC) {
        const why = this.blockers.get(`${f.repo}#${f.issue}`) ?? "install it into the games";
        out.push({ level: "amber", key: `fix-undeployed:${f.issue}`, text: `hive fix #${f.issue} (PR #${f.pr}) merged ${Math.floor((now - f.mergedAt) / 3600)}h ago and does not run everywhere yet: ${why}` });
      }
    }
    return out;
  }

  /** read new merges, then move every open fix forward. Errors never stop the rest (the next call retries); one call at a time. */
  async check(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const repo = this.deps.hiveRepo();
      if (!repo) return;
      if (this.now() - this.pulledAt >= PULL_EVERY_SEC) {
        // its own try: a GitHub outage on the pull list must not stop fixes already tracked from moving (or failing)
        // pulledAt moves on failure too, so an outage retries every PULL_EVERY_SEC, not on every call
        this.pulledAt = this.now();
        try {
          await this.readMerges(repo);
        } catch {
          /* retried after PULL_EVERY_SEC */
        }
      }
      for (const f of this.list()) {
        if (f.status === "deploying") await this.checkDeployed(f).catch(() => undefined);
        else if (f.status === "watching") await this.checkWatching(f).catch(() => undefined);
        else if (f.status === "asked") await this.checkAsked(f).catch(() => undefined);
      }
    } catch {
      /* a SQLite or config error: never an unhandled rejection (index.ts calls this with void) */
    } finally {
      this.busy = false;
    }
  }

  private async readMerges(repo: string): Promise<void> {
    const pulls = await this.deps.github.mergedPulls(repo, PULL_DAYS);
    const get = this.deps.db.prepare("SELECT * FROM fix_verify WHERE repo = ? AND issue = ?");
    const put = this.deps.db.prepare(`INSERT OR REPLACE INTO fix_verify (repo, issue, pr, merge_sha, merged_at, title, live_key, machine_code, status, deployed_at, done_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'deploying', NULL, NULL)`);
    for (const p of [...pulls].reverse()) {
      if (!p.merge_commit_sha) continue;
      // only what reached the default branch: a PR merged into a feature branch never runs on its own
      if (p.base && p.base.ref !== (p.base.repo?.default_branch ?? "main")) continue;
      const mergedAt = Math.floor(Date.parse(p.merged_at) / 1000);
      if (mergedAt < this.since) continue; // history from before the verifier ran: not judged
      const issues = closedBy(p.body).filter((n) => {
        const had = get.get(repo, n) as Row | undefined;
        // a later merge for the same issue (a second attempt after a failure) starts it again; the same or an older one is known
        return !had || had.merged_at < mergedAt;
      });
      if (!issues.length) continue;
      // a failed read throws here and the row is not written, so the next pull retries (never tracked with a lost live check)
      const files = await this.deps.github.pullFiles(repo, p.number);
      const machineCode = isMachineCode(files);
      for (const n of issues) {
        const issue = await this.deps.github.issue(repo, n);
        const had = get.get(repo, n) as Row | undefined;
        if (had?.status === "asked") {
          const q = had.question ?? (await this.landed(toFix(had)));
          if (q !== null) {
            await this.deps.github.comment(repo, q, `${ASK_NOTE}\nNo answer is needed any more: a newer fix (PR #${p.number}) merged for #${n}.`);
            await this.deps.github.close(repo, q);
          }
        }
        put.run(repo, n, p.number, p.merge_commit_sha, mergedAt, issue?.title ?? p.title, liveKeyOf(p.body, issue?.body ?? null), machineCode ? 1 : 0);
      }
    }
  }

  private set(f: Fix, status: FixStatus, at: { deployedAt?: number; doneAt?: number }): void {
    this.deps.db
      .prepare("UPDATE fix_verify SET status = ?, deployed_at = COALESCE(?, deployed_at), done_at = COALESCE(?, done_at) WHERE repo = ? AND issue = ?")
      .run(status, at.deployedAt ?? null, at.doneAt ?? null, f.repo, f.issue);
  }

  /** does release `v` contain the merge commit? cached, since the answer never changes */
  private async includes(repo: string, merge: string, v: string): Promise<boolean> {
    const k = `${merge}...${v}`;
    const known = this.contains.get(k);
    if (known !== undefined) return known;
    const s = await this.deps.github.compare(repo, merge, v);
    const yes = s === "ahead" || s === "identical";
    if (s !== null) this.contains.set(k, yes);
    return yes;
  }

  /** the machines whose newest report is fresh, with their reports */
  private freshMachines(): MachineReport[] {
    const since = this.now() - MACHINE_FRESH_SEC;
    return this.deps.machines().filter((m) => m.reportedAt >= since);
  }

  private async checkDeployed(f: Fix): Promise<void> {
    const id = `${f.repo}#${f.issue}`;
    const now = this.now();
    let ms: MachineReport[] = [];
    if (!f.machineCode) {
      if (now - f.mergedAt < HUB_DEPLOY_SEC) return this.block(id, "the hub is redeploying");
    } else {
      ms = this.freshMachines();
      if (!ms.length) return this.block(id, "no machine has a fresh report");
      const waiting: string[] = [];
      for (const m of ms) {
        const v = versionOf(m.release);
        if (!v) waiting.push(`${m.machineId} reports no release`);
        else if (!(await this.includes(f.repo, f.mergeSha, v))) waiting.push(`${m.machineId} runs ${m.release}`);
      }
      if (waiting.length) return this.block(id, `waiting on ${waiting.join("; ")}`);
    }
    this.blockers.delete(id);
    const where = f.machineCode ? `every machine (${ms.length} reporting ${[...new Set(ms.map((m) => m.release))].join(", ")})` : "the hub";
    if (!f.liveKey) {
      this.set(f, "verified", { deployedAt: now, doneAt: now });
      await this.deps.github.comment(f.repo, f.issue, `✅ Verified live: the fix (PR #${f.pr}) runs on ${where}. This ticket named no \`Live check:\`, so that is the whole check.`).catch(() => undefined);
      await this.deps.github.addLabel(f.repo, f.issue, "verified", "0e8a16", "the fix runs everywhere and its live check stayed quiet").catch(() => undefined);
      return;
    }
    this.set(f, "watching", { deployedAt: now });
  }

  private block(id: string, why: string): void {
    this.blockers.set(id, why);
  }

  private row(f: Fix): Row {
    return this.deps.db.prepare("SELECT * FROM fix_verify WHERE repo = ? AND issue = ?").get(f.repo, f.issue) as Row;
  }

  /**
   * the live check's failures on fresh machines that count: not those already answered `Another cause`. Such an answer covers a
   * failure until the check passes everywhere it was seen (or it was not seen for WATCH_SEC: its machine or project is gone); then
   * the quiet time starts again, and the next failure is asked about anew.
   */
  private liveHits(f: Fix): { hits: CheckResult[]; excused: boolean; quietFrom: number } {
    const now = this.now();
    const fresh = new Set(this.freshMachines().map((m) => m.machineId));
    const results = this.deps.checks().filter((c) => fresh.has(c.machineId) && c.id.toLowerCase() === f.liveKey);
    const bad = results.filter((c) => c.status !== "PASS");
    const row = this.row(f);
    const had = parsed<Excused>(row.excused);
    const excused = had.flatMap((e): Excused[] => {
      if (bad.some((c) => sameFailure(e, failureOf(c)))) return [[e[0], e[1], e[2], now]];
      const there = results.filter((c) => c.scope === e[1] && (!e[0] || c.machineId === e[0]));
      // the daemon's own checks (D..) mostly send a row only while they fail: gone from a fresh report is a pass
      const passes = there.length > 0 ? there.every((c) => c.status === "PASS") : f.liveKey!.startsWith("d") && fresh.has(e[0]);
      return passes || now - e[3] >= WATCH_SEC ? [] : [e];
    });
    const quietFrom = excused.length < had.length ? now : (row.quiet_from ?? 0);
    if (had.length)
      this.deps.db.prepare("UPDATE fix_verify SET excused = ?, quiet_from = ? WHERE repo = ? AND issue = ?").run(excused.length ? JSON.stringify(excused) : null, quietFrom || null, f.repo, f.issue);
    return { hits: bad.filter((c) => !excused.some((e) => sameFailure(e, failureOf(c)))), excused: excused.length > 0, quietFrom };
  }

  private async checkWatching(f: Fix): Promise<void> {
    const now = this.now();
    const id = `${f.repo}#${f.issue}`;
    const deployedAt = f.deployedAt ?? now;
    if (now - deployedAt < WATCH_GRACE_SEC) return;
    const { hits, excused, quietFrom } = this.liveHits(f);
    if (hits.length) {
      const since = this.hitSince.get(id) ?? now;
      this.hitSince.set(id, since);
      if (!hits.some((c) => c.status === "FAIL") && now - since < HIT_PERSIST_SEC) return; // hit, not lasting yet: neither verified nor asked about
      return await this.ask(f, hits);
    }
    this.hitSince.delete(id);
    if (excused) return; // failing for another cause: the check cannot show that this fix works until it passes again
    if (now - Math.max(deployedAt, quietFrom) >= WATCH_SEC) {
      this.set(f, "verified", { doneAt: now });
      await this.deps.github.comment(f.repo, f.issue, `✅ Verified live: the fix (PR #${f.pr}) runs everywhere and its live check \`${f.liveKey}\` stayed quiet for ${Math.floor(WATCH_SEC / 3600)}h.`).catch(() => undefined);
      await this.deps.github.addLabel(f.repo, f.issue, "verified", "0e8a16", "the fix runs everywhere and its live check stayed quiet").catch(() => undefined);
    }
  }

  /** did the problem come back, or does its check fail for another reason? Noted before GitHub is asked, so the question cannot get lost on the way */
  private async ask(f: Fix, hits: CheckResult[]): Promise<void> {
    const text = hits.map((c) => `- ${c.machineId} reports ${c.id} (${c.scope}) ${c.status}: ${c.detail.replace(/\s+/g, " ")}`).join("\n");
    this.deps.db
      .prepare("UPDATE fix_verify SET status = 'asked', question = NULL, asked_at = ?, asked_about = ?, asked_text = ? WHERE repo = ? AND issue = ?")
      .run(this.now(), JSON.stringify(hits.map(failureOf)), text, f.repo, f.issue);
    this.hitSince.delete(`${f.repo}#${f.issue}`);
    await this.openQuestion(toFix(this.row(f)));
  }

  private mark(f: Fix): string {
    return `<!-- hive-fix-check ${f.issue}/${f.pr}/${f.askedAt} -->`;
  }

  /** this question's ticket when GitHub has it although the call that made it failed; never an outsider's */
  private async landed(f: Fix): Promise<number | null> {
    const open = await this.deps.github.openIssues(f.repo);
    return open.find((i) => !i.pull_request && insider(i) && i.body?.startsWith(this.mark(f)))?.number ?? null;
  }

  private async openQuestion(f: Fix): Promise<void> {
    const key = f.liveKey!.toUpperCase();
    const body = [
      this.mark(f),
      `The fix for #${f.issue} (PR #${f.pr}) runs everywhere, and the check its ticket names, \`${key}\`, failed again. One check covers many causes, so this is not yet proof that the fix failed.`,
      "",
      "**What failed:**",
      this.row(f).asked_text ?? "",
      "",
      `**For the triagemaster:** compare this with the cause in #${f.issue}, then comment here. The first line decides:`,
      "- `Same cause` (nothing else on that line): the hub reopens the ticket as `fix-failed`, for you to assign.",
      "- `Another cause: <why>`: the ticket stays closed, the hub writes your reason on it and keeps watching.",
      "",
      "The hub reads the answer within minutes and closes this ticket. Do not assign, relabel or close it: with no answer it is raised again.",
    ].join("\n");
    const q = (await this.landed(f)) ?? (await this.deps.github.createIssue(f.repo, `Did the fix for "${f.title.length > TITLE_MAX ? `${f.title.slice(0, TITLE_MAX - 1)}…` : f.title}" fail? Its check ${key} failed again`, body, ["needs-triage", "high"])).number;
    this.deps.db.prepare("UPDATE fix_verify SET question = ? WHERE repo = ? AND issue = ?").run(q, f.repo, f.issue);
  }

  /** read an open question's answer and act on it. Every step before the state changes can be repeated, so an error is retried whole. */
  private async checkAsked(f: Fix): Promise<void> {
    if (f.question === null) return await this.openQuestion(f);
    const id = `${f.repo}#${f.issue}`;
    const now = this.now();
    if (now - (this.lookedAt.get(id) ?? 0) < ANSWER_EVERY_SEC) return;
    this.lookedAt.set(id, now);
    const gh = this.deps.github;
    const q = await gh.issue(f.repo, f.question);
    // deleted: back to watching, so a failure that is still there is asked about again
    if (!q) return this.endQuestion(f, "watching", null);
    const said = (await gh.issueComments(f.repo, f.question)).filter(insider);
    const answer = said.flatMap((c) => answerOf(c.body) ?? []).at(-1);
    if (!answer) {
      const note = (text: string) => gh.comment(f.repo, f.question!, `${ASK_NOTE}\n${text} ${HOW}`);
      if (q.state === "closed") {
        await gh.reopen(f.repo, f.question);
        await note("Reopened: this has no answer yet.");
      } else if (/\b(?:same|another) cause\b/i.test(said.at(-1)?.body ?? "") && !said.at(-1)!.body!.startsWith(ASK_NOTE)) await note("The hub could not read that as an answer.");
      if (!q.labels.some((l) => l.name === "needs-triage")) await gh.addLabel(f.repo, f.question, "needs-triage");
      return;
    }
    await gh.close(f.repo, f.question);
    if (answer.same) return await this.fail(f);
    await gh.comment(f.repo, f.issue, `Its live check \`${f.liveKey}\` failed again, for another cause than this fix's (#${f.question}): ${answer.reason}\n\nThis stays closed, and the hub keeps watching.`);
    const row = this.row(f);
    this.endQuestion(f, "watching", [...parsed<Excused>(row.excused), ...parsed<Failure>(row.asked_about).map((x): Excused => [...x, now])]);
  }

  private endQuestion(f: Fix, status: FixStatus, excused: Excused[] | null): void {
    this.deps.db
      .prepare("UPDATE fix_verify SET status = ?, question = NULL, asked_at = NULL, asked_about = NULL, asked_text = NULL, excused = COALESCE(?, excused) WHERE repo = ? AND issue = ?")
      .run(status, excused && JSON.stringify(excused), f.repo, f.issue);
    this.lookedAt.delete(`${f.repo}#${f.issue}`);
  }

  /** the problem came back: the ticket is work again, for the triagemaster to assign */
  private async fail(f: Fix): Promise<void> {
    const gh = this.deps.github;
    await gh.reopen(f.repo, f.issue);
    const ticket = await gh.issue(f.repo, f.issue);
    if (ticket) {
      if (ticket.assignees.length) await gh.unassign(f.repo, f.issue, ticket.assignees.map((a) => a.login));
      const had = ticket.labels.map((l) => l.name);
      // on a claimed ticket `ready-for-human` is the quiet clock's question to the claimant: it goes with the claim
      const labels = had.includes(HUMAN_LABEL) ? had.filter((l) => l !== HUMAN_LABEL && l !== READY_FOR_HUMAN) : had;
      if (!labels.includes("ready-for-agent") && !labels.includes(READY_FOR_HUMAN)) labels.push("ready-for-agent");
      await gh.setLabels(f.repo, f.issue, labels);
    }
    await gh.addLabel(f.repo, f.issue, "fix-failed", "b60205", "the fix reached every machine and the problem came back");
    this.endQuestion(f, "failed", null);
    this.set(f, "failed", { doneAt: this.now() });
    await gh
      .comment(f.repo, f.issue, `❌ Reopened: the fix (PR #${f.pr}) runs everywhere, and its live check \`${f.liveKey}\` failed again for the same cause (#${f.question}). File a root-cause ticket rather than another patch.`)
      .catch(() => undefined);
    this.deps.post({ author: "hive", text: `❌ Hive fix #${f.issue} (${f.title}) did not work: after it reached every machine, \`${f.liveKey}\` failed again for the same cause (#${f.question}). I reopened #${f.issue}.`, tab: this.deps.tab, status: "done", replyTo: null, host: null, redacted: false });
  }
}
