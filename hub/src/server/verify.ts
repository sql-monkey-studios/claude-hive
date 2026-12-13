// Fix verification (2026-12-01, hive.md rule 33; reads the new hive's reports since #388): a hive fix is done when it works on the live hive, not when its PR merges. Fixes kept
// merging while the same problems went on, because a merged fix never reached the machines and nothing looked afterwards. Every
// claude-hive PR merged into the default branch with `Fixes #N` (or Closes / Resolves) after the verifier first started is tracked:
//   deploying  merged; waiting until it runs. A PR that changes core/ or template/ (machine code) runs when every machine with a fresh report
//              runs a release containing the merge commit (the report's release: a tag, or dev@<sha> for a checkout, compared on GitHub).
//              A PR that touches neither (the hub, docs) runs once the hub has redeployed (HUB_DEPLOY_SEC after the merge).
//              Still deploying after DEPLOY_AMBER_SEC: amber, naming what blocks it.
//   watching   running everywhere, and the issue or PR names a `Live check: <check id>` (e.g. H02, D06). A FAIL or UNKNOWN of that
//              check on a fresh machine counts as the problem coming back only after WATCH_GRACE_SEC (the old result needs a report
//              or two to clear). FAIL is a hit at once; UNKNOWN only once it has lasted HIT_PERSIST_SEC (a passing blip is not a
//              failure). Quiet for WATCH_SEC: verified.
//   verified   commented on the issue (with the releases it was seen on) and labelled `verified`. A fix with no live check is
//              verified once it runs everywhere.
//   failed     the problem came back: the issue is reopened and labelled `fix-failed`, the hive tab is told, and a red health reason
//              stays for FAILED_RED_SEC (rule 31: file a root-cause ticket, not another patch).
import type Database from "better-sqlite3";
import type { ChatMessage } from "../shared/types.js";
import type { HealthReason } from "../shared/health.js";
import { PROTOCOL_TICK_MS, STALE_TICKS, type CheckStatus } from "../shared/core/protocol.js";
import type { GhMergedPull } from "./github.js";

export const DEPLOY_AMBER_SEC = 6 * 3600;
export const HUB_DEPLOY_SEC = 15 * 60;
export const WATCH_SEC = 24 * 3600;
export const WATCH_GRACE_SEC = 75 * 60;
export const HIT_PERSIST_SEC = 30 * 60;
export const FAILED_RED_SEC = 24 * 3600;
/** a machine whose newest report is older than this runs nothing as far as the hub knows (the protocol's stale window) */
export const MACHINE_FRESH_SEC = (STALE_TICKS * PROTOCOL_TICK_MS) / 1000;
/** how far back merged PRs are read, and how often (the pull list is a few GitHub calls) */
export const PULL_DAYS = 3;
export const PULL_EVERY_SEC = 600;

export type FixStatus = "deploying" | "watching" | "verified" | "failed";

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
    issue(repo: string, n: number): Promise<{ body: string | null; title: string } | null>;
    compare(repo: string, base: string, head: string): Promise<"ahead" | "behind" | "identical" | "diverged" | null>;
    comment(repo: string, n: number, body: string): Promise<void>;
    addLabel(repo: string, n: number, name: string, color?: string, description?: string): Promise<void>;
    reopen(repo: string, n: number): Promise<void>;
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
}
const toFix = (r: Row): Fix => ({
  repo: r.repo, issue: r.issue, pr: r.pr, mergeSha: r.merge_sha, mergedAt: r.merged_at, title: r.title, liveKey: r.live_key,
  machineCode: r.machine_code !== 0, status: r.status, deployedAt: r.deployed_at, doneAt: r.done_at,
});

export class FixVerifier {
  private now: () => number;
  private pulledAt = 0;
  /** compare results that cannot change: "<merge>...<version>" -> contains */
  private contains = new Map<string, boolean>();
  /** per fix (repo#issue): what holds its deploy (shown in the amber text), and since when its live check has been hit */
  private blockers = new Map<string, string>();
  private hitSince = new Map<string, number>();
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
    return this.list().filter((f) => f.status === "deploying" || f.status === "watching" || (f.status === "failed" && now - (f.doneAt ?? 0) < FAILED_RED_SEC));
  }

  /** what the chat sees: every fix not finished, plus those verified or failed in the last `days` days */
  recent(days = 7): Fix[] {
    const since = this.now() - days * 86400;
    return this.list().filter((f) => f.status === "deploying" || f.status === "watching" || (f.doneAt ?? 0) >= since);
  }

  /** the health reasons fix verification adds: a failed fix (red), a fix not running everywhere after DEPLOY_AMBER_SEC (amber) */
  reasons(): HealthReason[] {
    const now = this.now();
    const out: HealthReason[] = [];
    for (const f of this.open()) {
      if (f.status === "failed")
        out.push({ level: "red", key: `fix-failed:${f.issue}`, text: `hive fix #${f.issue} (PR #${f.pr}) did not work: "${f.liveKey}" came back after it reached every machine; it is reopened` });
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

  /** the worst result of the live check on a fresh machine: a FAIL (red) if any, else an UNKNOWN (amber); undefined when none is not PASS */
  private liveHit(key: string): { level: "red" | "amber"; text: string } | undefined {
    const fresh = new Set(this.freshMachines().map((m) => m.machineId));
    const bad = this.deps.checks().filter((c) => fresh.has(c.machineId) && c.status !== "PASS" && c.id.toLowerCase() === key);
    const red = bad.find((c) => c.status === "FAIL");
    const c = red ?? bad[0];
    return c ? { level: red ? "red" : "amber", text: `${c.machineId} reports ${c.id} (${c.scope}) ${c.status}: ${c.detail}` } : undefined;
  }

  private async checkWatching(f: Fix): Promise<void> {
    const now = this.now();
    const id = `${f.repo}#${f.issue}`;
    const deployedAt = f.deployedAt ?? now;
    const hit = now - deployedAt < WATCH_GRACE_SEC ? undefined : this.liveHit(f.liveKey!);
    if (hit) {
      const since = this.hitSince.get(id) ?? now;
      this.hitSince.set(id, since);
      if (hit.level !== "red" && now - since < HIT_PERSIST_SEC) return; // hit, not lasting yet: neither verified nor failed
      this.hitSince.delete(id);
      this.set(f, "failed", { doneAt: now });
      await this.deps.github.reopen(f.repo, f.issue).catch(() => undefined);
      await this.deps.github.addLabel(f.repo, f.issue, "fix-failed", "b60205", "the fix reached every machine and the problem came back").catch(() => undefined);
      await this.deps.github
        .comment(f.repo, f.issue, `❌ Reopened: the fix (PR #${f.pr}) runs everywhere, and its live check \`${f.liveKey}\` fired again: "${hit.text}". Per rule 31, file a root-cause ticket rather than another patch.`)
        .catch(() => undefined);
      this.deps.post({ author: "hive", text: `❌ Hive fix #${f.issue} (${f.title}) did not work: after it reached every machine, \`${f.liveKey}\` came back (${hit.text}). I reopened #${f.issue}.`, tab: this.deps.tab, status: "done", replyTo: null, host: null, redacted: false });
      return;
    }
    this.hitSince.delete(id);
    if (now - deployedAt >= WATCH_SEC) {
      this.set(f, "verified", { doneAt: now });
      await this.deps.github.comment(f.repo, f.issue, `✅ Verified live: the fix (PR #${f.pr}) has run everywhere for ${Math.floor(WATCH_SEC / 3600)}h and its live check \`${f.liveKey}\` stayed quiet.`).catch(() => undefined);
      await this.deps.github.addLabel(f.repo, f.issue, "verified", "0e8a16", "the fix runs everywhere and its live check stayed quiet").catch(() => undefined);
    }
  }
}
