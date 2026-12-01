// Fix verification (2026-12-01): a hive fix is done when it works on the live hive, not when its PR merges. Fixes kept merging while
// the same problems went on, because a merged fix never reached the machines and nothing looked afterwards. Every claude-hive PR that
// merges with `Fixes #N` (or Closes / Resolves) is tracked here:
//   deploying  merged; waiting until every machine checkout with a fresh beacon runs a hive version that contains the merge commit
//              (the beacon's hive=, compared on GitHub). Still deploying after DEPLOY_AMBER_SEC: an amber health reason.
//   watching   on every machine; the issue (or PR) named a `Live check: <health key>`, a health reason key prefix such as tm-quiet or
//              old-code. If a reason with that key shows up after the fix is everywhere, the fix failed. Quiet for WATCH_SEC: verified.
//   verified   commented on the issue and labelled `verified`. A fix with no live check is verified once it runs on every machine.
//   failed     the live check fired after the fix was everywhere: the issue is reopened and labelled `fix-failed`, the hive tab is
//              told, and a red health reason stays for FAILED_RED_SEC (rule 31: file a root-cause ticket, not another patch).
import type Database from "better-sqlite3";
import type { ChatMessage } from "../shared/types.js";
import type { HealthReason } from "../shared/health.js";
import type { GhMergedPull } from "./github.js";

export const DEPLOY_AMBER_SEC = 6 * 3600;
export const WATCH_SEC = 24 * 3600;
export const FAILED_RED_SEC = 24 * 3600;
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
  /** a health reason key prefix, from `Live check: <key>` in the PR or issue body; null when none was named */
  liveKey: string | null;
  status: FixStatus;
  deployedAt: number | null;
  doneAt: number | null;
}

/** a machine checkout's hive version, from a fresh beacon */
export interface Checkout {
  handle: string;
  game: string;
  version: string | null;
  modified: boolean;
}

export interface VerifyDeps {
  db: Database.Database;
  /** the claude-hive repo (owner/name), or null when the hub has no hive project */
  hiveRepo: () => string | null;
  github: {
    mergedPulls(repo: string, days: number): Promise<GhMergedPull[]>;
    issue(repo: string, n: number): Promise<{ body: string | null; title: string } | null>;
    compare(repo: string, base: string, head: string): Promise<"ahead" | "behind" | "identical" | "diverged" | null>;
    comment(repo: string, n: number, body: string): Promise<void>;
    addLabel(repo: string, n: number, name: string, color?: string, description?: string): Promise<void>;
    reopen(repo: string, n: number): Promise<void>;
  };
  /** every machine checkout with a fresh beacon (store.liveCheckouts) */
  checkouts: () => Checkout[];
  /** the current health reasons, studio-wide (the verifier's own are left out) */
  reasons: () => HealthReason[];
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

/** the health key prefix a `Live check: <key>` line names, or null */
export function liveKeyOf(...bodies: (string | null)[]): string | null {
  for (const b of bodies) {
    const m = LIVE.exec(b ?? "");
    if (m && !m[1].startsWith("fix-")) return m[1].toLowerCase();
  }
  return null;
}

interface Row {
  repo: string;
  issue: number;
  pr: number;
  merge_sha: string;
  merged_at: number;
  title: string;
  live_key: string | null;
  status: FixStatus;
  deployed_at: number | null;
  done_at: number | null;
}
const toFix = (r: Row): Fix => ({
  repo: r.repo, issue: r.issue, pr: r.pr, mergeSha: r.merge_sha, mergedAt: r.merged_at, title: r.title, liveKey: r.live_key,
  status: r.status, deployedAt: r.deployed_at, doneAt: r.done_at,
});

export class FixVerifier {
  private now: () => number;
  private pulledAt = 0;
  /** compare results that cannot change: "<merge>...<version>" -> contains */
  private contains = new Map<string, boolean>();
  private busy = false;

  constructor(private deps: VerifyDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    deps.db.exec(`CREATE TABLE IF NOT EXISTS fix_verify (
      repo TEXT NOT NULL, issue INTEGER NOT NULL, pr INTEGER NOT NULL, merge_sha TEXT NOT NULL, merged_at INTEGER NOT NULL,
      title TEXT NOT NULL, live_key TEXT, status TEXT NOT NULL, deployed_at INTEGER, done_at INTEGER,
      PRIMARY KEY (repo, issue))`);
  }

  /** every tracked fix, newest merge first */
  list(): Fix[] {
    return (this.deps.db.prepare("SELECT * FROM fix_verify ORDER BY merged_at DESC").all() as Row[]).map(toFix);
  }

  /** fixes not verified yet, plus failures in their red window: what the chat and the hive tab show */
  open(): Fix[] {
    const now = this.now();
    return this.list().filter((f) => f.status === "deploying" || f.status === "watching" || (f.status === "failed" && now - (f.doneAt ?? 0) < FAILED_RED_SEC));
  }

  /** what the chat sees: every fix not finished, plus those verified or failed in the last `days` days */
  recent(days = 7): Fix[] {
    const since = this.now() - days * 86400;
    return this.list().filter((f) => f.status === "deploying" || f.status === "watching" || (f.doneAt ?? 0) >= since);
  }

  /** the health reasons fix verification adds: a failed fix (red), a fix not on every machine after DEPLOY_AMBER_SEC (amber) */
  reasons(): HealthReason[] {
    const now = this.now();
    const out: HealthReason[] = [];
    for (const f of this.open()) {
      if (f.status === "failed")
        out.push({ level: "red", key: `fix-failed:${f.issue}`, text: `hive fix #${f.issue} (PR #${f.pr}) did not work: "${f.liveKey}" came back after it reached every machine; it is reopened` });
      else if (f.status === "deploying" && now - f.mergedAt >= DEPLOY_AMBER_SEC)
        out.push({ level: "amber", key: `fix-undeployed:${f.issue}`, text: `hive fix #${f.issue} (PR #${f.pr}) merged ${Math.floor((now - f.mergedAt) / 3600)}h ago and is not on every machine yet: install it into the games` });
    }
    return out;
  }

  /** read new merges, then move every open fix forward. Errors are swallowed (the next call retries); one call at a time. */
  async check(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const repo = this.deps.hiveRepo();
      if (!repo) return;
      if (this.now() - this.pulledAt >= PULL_EVERY_SEC) {
        await this.readMerges(repo);
        this.pulledAt = this.now();
      }
      for (const f of this.list()) {
        if (f.status === "deploying") await this.checkDeployed(f).catch(() => undefined);
        else if (f.status === "watching") await this.checkWatching(f).catch(() => undefined);
      }
    } catch {
      /* GitHub down: try again next time */
    } finally {
      this.busy = false;
    }
  }

  private async readMerges(repo: string): Promise<void> {
    const pulls = await this.deps.github.mergedPulls(repo, PULL_DAYS);
    const get = this.deps.db.prepare("SELECT * FROM fix_verify WHERE repo = ? AND issue = ?");
    const put = this.deps.db.prepare(`INSERT OR REPLACE INTO fix_verify (repo, issue, pr, merge_sha, merged_at, title, live_key, status, deployed_at, done_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'deploying', NULL, NULL)`);
    for (const p of [...pulls].reverse()) {
      if (!p.merge_commit_sha) continue;
      const mergedAt = Math.floor(Date.parse(p.merged_at) / 1000);
      for (const n of closedBy(p.body)) {
        const had = get.get(repo, n) as Row | undefined;
        // a later merge for the same issue (a second attempt after a failure) starts it again; the same or an older one is known
        if (had && had.merged_at >= mergedAt) continue;
        const issue = await this.deps.github.issue(repo, n).catch(() => null);
        put.run(repo, n, p.number, p.merge_commit_sha, mergedAt, issue?.title ?? p.title, liveKeyOf(p.body, issue?.body ?? null));
      }
    }
  }

  private set(f: Fix, status: FixStatus, at: { deployedAt?: number; doneAt?: number }): void {
    this.deps.db
      .prepare("UPDATE fix_verify SET status = ?, deployed_at = COALESCE(?, deployed_at), done_at = COALESCE(?, done_at) WHERE repo = ? AND issue = ?")
      .run(status, at.deployedAt ?? null, at.doneAt ?? null, f.repo, f.issue);
  }

  /** does hive version `v` contain the merge commit? cached, since the answer never changes */
  private async includes(repo: string, merge: string, v: string): Promise<boolean> {
    const k = `${merge}...${v}`;
    const known = this.contains.get(k);
    if (known !== undefined) return known;
    const s = await this.deps.github.compare(repo, merge, v);
    const yes = s === "ahead" || s === "identical";
    if (s !== null) this.contains.set(k, yes);
    return yes;
  }

  private async checkDeployed(f: Fix): Promise<void> {
    const cs = this.deps.checkouts();
    if (!cs.length) return;
    for (const c of cs) {
      if (!c.version || c.modified) return;
      if (!(await this.includes(f.repo, f.mergeSha, c.version))) return;
    }
    const now = this.now();
    if (!f.liveKey) {
      this.set(f, "verified", { deployedAt: now, doneAt: now });
      await this.deps.github.comment(f.repo, f.issue, `✅ Verified live: the fix (PR #${f.pr}) runs on every machine (${cs.length} checkouts). This ticket named no \`Live check:\`, so that is the whole check.`).catch(() => undefined);
      await this.deps.github.addLabel(f.repo, f.issue, "verified", "0e8a16", "the fix runs on every machine and its live check stayed quiet").catch(() => undefined);
      return;
    }
    this.set(f, "watching", { deployedAt: now });
  }

  private async checkWatching(f: Fix): Promise<void> {
    const now = this.now();
    const hit = this.deps.reasons().find((r) => !r.key.startsWith("fix-") && r.key.toLowerCase().startsWith(f.liveKey!));
    if (hit) {
      this.set(f, "failed", { doneAt: now });
      await this.deps.github.reopen(f.repo, f.issue).catch(() => undefined);
      await this.deps.github.addLabel(f.repo, f.issue, "fix-failed", "b60205", "the fix reached every machine and the problem came back").catch(() => undefined);
      await this.deps.github
        .comment(f.repo, f.issue, `❌ Reopened: the fix (PR #${f.pr}) reached every machine, and its live check \`${f.liveKey}\` fired again: "${hit.text}". Per rule 31, file a root-cause ticket rather than another patch.`)
        .catch(() => undefined);
      this.deps.post({ author: "hive", text: `❌ Hive fix #${f.issue} (${f.title}) did not work: after it reached every machine, \`${f.liveKey}\` came back (${hit.text}). I reopened #${f.issue}.`, tab: this.deps.tab, status: "done", replyTo: null, host: null, redacted: false });
      return;
    }
    if (f.deployedAt !== null && now - f.deployedAt >= WATCH_SEC) {
      this.set(f, "verified", { doneAt: now });
      await this.deps.github.comment(f.repo, f.issue, `✅ Verified live: the fix (PR #${f.pr}) has run on every machine for ${Math.floor(WATCH_SEC / 3600)}h and its live check \`${f.liveKey}\` stayed quiet.`).catch(() => undefined);
      await this.deps.github.addLabel(f.repo, f.issue, "verified", "0e8a16", "the fix runs on every machine and its live check stayed quiet").catch(() => undefined);
    }
  }
}
