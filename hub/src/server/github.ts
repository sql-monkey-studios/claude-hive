// GitHub access: open issues and PRs, account rosters, and reading/committing the studio repo's hive config files.
import { handleFromConfName, parseConf } from "./parse.js";
import type { Dep } from "./state.js";

export interface GhLabel {
  name: string;
}
export interface GhIssue {
  number: number;
  title: string;
  html_url: string;
  body: string | null;
  labels: GhLabel[];
  assignees: { login: string }[];
  user: { login: string } | null;
  /** the writer's relation to the repo, as on a comment */
  author_association?: string;
  /** set on a pull request; merged_at is null until it merges */
  pull_request?: { merged_at?: string | null };
  state?: "open" | "closed";
  /** set on a pull request */
  draft?: boolean;
  closed_at?: string | null;
  created_at?: string;
  updated_at?: string;
  sub_issues_summary?: { total: number; completed: number; percent_completed: number };
  issue_dependencies_summary?: { blocked_by: number; total_blocked_by?: number };
}

export interface GhComment {
  id?: number;
  body?: string | null;
  user: { login: string } | null;
  created_at?: string;
  /** the writer's relation to the repo: OWNER, MEMBER, COLLABORATOR, NONE, … */
  author_association?: string;
}

export interface GhMergedPull {
  number: number;
  title: string;
  html_url: string;
  body: string | null;
  user: { login: string } | null;
  merged_at: string;
  /** the commit the merge made on the base branch (the REST pull list carries it) */
  merge_commit_sha?: string | null;
  /** the branch it merged into, and the repo's default branch */
  base?: { ref: string; repo?: { default_branch?: string } | null };
}

export interface Account {
  handle: string;
  displayName: string;
  rank: number;
}

export type Fetch = typeof fetch;

export class GitHubError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** how long a repo's canonical name is kept (#577) */
const CANONICAL_TTL_MS = 60 * 60 * 1000;

export class GitHub {
  /** the login a member's own token belongs to (voice runner sign-in), or null. The token is not kept. */
  static async loginOf(token: string, fetchImpl: Fetch = fetch): Promise<string | null> {
    const res = await fetchImpl("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "hive-hub" },
    });
    if (!res.ok) return null;
    const u = (await res.json()) as { login?: unknown };
    return typeof u.login === "string" ? u.login : null;
  }

  constructor(
    private token: string,
    private fetchImpl: Fetch = fetch,
  ) {}

  private async call(url: string, init: { accept?: string; method?: string; body?: unknown } = {}): Promise<Response> {
    return this.fetchImpl(url.startsWith("http") ? url : `https://api.github.com${url}`, {
      method: init.method ?? "GET",
      headers: {
        Accept: init.accept ?? "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "hive-hub",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  }

  private async get(url: string, accept?: string): Promise<Response> {
    const res = await this.call(url, { accept });
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status} for ${url.replace(/\?.*/, "")}`);
    return res;
  }

  /** PRs merged in the last `days` days, newest first */
  async recentMerges(repo: string, days = 7): Promise<{ number: number; title: string; html_url: string; user: { login: string } | null; merged_at: string }[]> {
    const res = await this.get(`/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=50`);
    const since = Date.now() - days * 86400_000;
    const all = (await res.json()) as { number: number; title: string; html_url: string; user: { login: string } | null; merged_at: string | null }[];
    return all
      .filter((p): p is typeof p & { merged_at: string } => !!p.merged_at && Date.parse(p.merged_at) >= since)
      .sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at));
  }

  /** PRs merged in the last `days` days with their bodies, newest first; pages back as far as `days` needs (What's new) */
  async mergedPulls(repo: string, days: number): Promise<GhMergedPull[]> {
    const since = Date.now() - days * 86400_000;
    const out: GhMergedPull[] = [];
    for (let page = 1; page <= 12; page++) {
      const res = await this.get(`/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`);
      const batch = (await res.json()) as (GhMergedPull & { merged_at: string | null; updated_at: string })[];
      for (const p of batch) if (p.merged_at && Date.parse(p.merged_at) >= since) out.push(p as GhMergedPull);
      // sorted by last update, and a merge is never later than that: once a whole page is older, no merge in range is left
      if (batch.length < 100 || Date.parse(batch[batch.length - 1]!.updated_at) < since) break;
    }
    return out.sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at));
  }

  /** issues (not PRs) closed in the last `days` days, with labels */
  async closedIssues(repo: string, days: number): Promise<GhIssue[]> {
    const since = new Date(Date.now() - days * 86400_000).toISOString();
    const out: GhIssue[] = [];
    for (let page = 1; page <= 8; page++) {
      const res = await this.get(`/repos/${repo}/issues?state=closed&since=${since}&per_page=100&page=${page}`);
      const batch = (await res.json()) as GhIssue[];
      out.push(...batch.filter((i) => !i.pull_request && i.closed_at && Date.parse(i.closed_at) >= Date.parse(since)));
      if (batch.length < 100) break;
    }
    return out;
  }

  /** a text file and its blob sha, or null when it does not exist */
  async file(repo: string, path: string): Promise<{ text: string; sha: string } | null> {
    const res = await this.call(`/repos/${repo}/contents/${path}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status} for ${repo}/${path}`);
    const j = (await res.json()) as { content: string; sha: string };
    return { text: Buffer.from(j.content, "base64").toString("utf8"), sha: j.sha };
  }

  /** every open issue and PR (GitHub's issues endpoint returns both) */
  private async write(url: string, method: string, body: unknown): Promise<Response> {
    const res = await this.call(url, { method, body });
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status} for ${method} ${url}`);
    return res;
  }

  /** a new issue; returns its number and page URL */
  async createIssue(repo: string, title: string, body: string, labels: string[]): Promise<{ number: number; html_url: string }> {
    const res = await this.write(`/repos/${repo}/issues`, "POST", { title, body, labels });
    return (await res.json()) as { number: number; html_url: string };
  }

  async comment(repo: string, n: number, body: string): Promise<void> {
    await this.write(`/repos/${repo}/issues/${n}/comments`, "POST", { body });
  }

  /** adds a label, creating it in the repo first when it does not exist */
  async addLabel(repo: string, n: number, name: string, color = "0e8a16", description = ""): Promise<void> {
    const res = await this.call(`/repos/${repo}/issues/${n}/labels`, { method: "POST", body: { labels: [name] } });
    if (res.ok) return;
    if (res.status !== 404 && res.status !== 422) throw new GitHubError(res.status, `GitHub ${res.status} labelling ${repo}#${n}`);
    const made = await this.call(`/repos/${repo}/labels`, { method: "POST", body: { name, color, description } });
    if (!made.ok && made.status !== 422) throw new GitHubError(made.status, `GitHub ${made.status} creating label ${name}`);
    await this.write(`/repos/${repo}/issues/${n}/labels`, "POST", { labels: [name] });
  }

  /** replaces an issue's whole label set in one call (labels that do not exist yet are created by GitHub) */
  async setLabels(repo: string, n: number, labels: string[]): Promise<void> {
    await this.write(`/repos/${repo}/issues/${n}`, "PATCH", { labels });
  }

  /** takes `logins` off an issue's assignees */
  async unassign(repo: string, n: number, logins: string[]): Promise<void> {
    await this.write(`/repos/${repo}/issues/${n}/assignees`, "DELETE", { assignees: logins });
  }

  /**
   * The branch a human claim's ticket is built on, and the time of its newest commit (epoch seconds, null when GitHub gave no
   * date). A human claim's branch is named `<type>/issue-<ticket>-<slug>` like every hive branch (ADR 0005, corrected by #504); the
   * older bare `<ticket>-<slug>` form still counts, for claims made before that. The newest of the matching branches; null when
   * there is none.
   */
  async claimBranch(repo: string, n: number): Promise<{ name: string; pushedAt: number | null } | null> {
    const refs: { ref: string; object: { sha: string } }[] = [];
    for (const prefix of [`${n}-`, ...["feat", "fix", "docs", "chore", "test", "refactor"].map((t) => `${t}/issue-${n}-`)]) {
      const res = await this.call(`/repos/${repo}/git/matching-refs/heads/${prefix}`);
      if (res.status === 404 || res.status === 410) continue;
      if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status} for ${repo} branches of #${n}`);
      refs.push(...((await res.json()) as { ref: string; object: { sha: string } }[]));
    }
    let best: { name: string; pushedAt: number | null } | null = null;
    for (const r of refs) {
      const c = await this.call(`/repos/${repo}/commits/${r.object.sha}`);
      if (!c.ok) throw new GitHubError(c.status, `GitHub ${c.status} for ${repo} commit of ${r.ref}`);
      const j = (await c.json()) as { commit?: { committer?: { date?: string }; author?: { date?: string } } };
      const t = Date.parse(j.commit?.committer?.date ?? j.commit?.author?.date ?? "");
      const pushedAt = Number.isNaN(t) ? null : Math.floor(t / 1000);
      if (!best || (pushedAt ?? 0) > (best.pushedAt ?? 0)) best = { name: r.ref.replace(/^refs\/heads\//, ""), pushedAt };
    }
    return best;
  }

  /**
   * When `login` acted on a PR (epoch seconds), read from the PR's timeline: a comment, a review, a label, a commit they made, any
   * event whose actor is them. Only their own activity: events by the triagemaster or the merger do not count. Newest 300 events.
   */
  async prActivityBy(repo: string, n: number, login: string): Promise<number[]> {
    const me = login.toLowerCase();
    const out: number[] = [];
    for (let page = 1; page <= 3; page++) {
      const res = await this.get(`/repos/${repo}/issues/${n}/timeline?per_page=100&page=${page}`);
      const batch = (await res.json()) as {
        event?: string;
        created_at?: string;
        submitted_at?: string;
        actor?: { login?: string } | null;
        user?: { login?: string } | null;
        author?: { email?: string; date?: string } | null;
      }[];
      for (const e of batch) {
        // a review carries its author as `user` and its time as `submitted_at`; every other event has an `actor`
        const who = (e.actor?.login ?? e.user?.login ?? "").toLowerCase();
        const at = Date.parse(e.submitted_at ?? e.created_at ?? "");
        if (who === me && !Number.isNaN(at)) out.push(Math.floor(at / 1000));
      }
      if (batch.length < 100) break;
    }
    return out;
  }

  /** whether any check on a PR's head commit has not finished (a check run still queued or running, or a commit status pending) */
  async checksPending(repo: string, n: number): Promise<boolean> {
    const pull = (await (await this.get(`/repos/${repo}/pulls/${n}`)).json()) as { head?: { sha?: string } };
    const sha = pull.head?.sha;
    if (!sha) return false;
    const runs = (await (await this.get(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`)).json()) as { check_runs?: { status?: string }[] };
    if ((runs.check_runs ?? []).some((c) => c.status !== "completed")) return true;
    const status = (await (await this.get(`/repos/${repo}/commits/${sha}/status`)).json()) as { state?: string; total_count?: number };
    return (status.total_count ?? 0) > 0 && status.state === "pending";
  }

  /** the paths a PR changed (up to 300) */
  async pullFiles(repo: string, n: number): Promise<string[]> {
    const out: string[] = [];
    for (let page = 1; page <= 3; page++) {
      const res = await this.get(`/repos/${repo}/pulls/${n}/files?per_page=100&page=${page}`);
      const batch = (await res.json()) as { filename: string }[];
      out.push(...batch.map((f) => f.filename));
      if (batch.length < 100) break;
    }
    return out;
  }

  async reopen(repo: string, n: number): Promise<void> {
    await this.write(`/repos/${repo}/issues/${n}`, "PATCH", { state: "open" });
  }

  /** how `head` relates to `base` in one repo ("ahead" or "identical": head contains base); null when GitHub cannot compare them */
  async compare(repo: string, base: string, head: string): Promise<"ahead" | "behind" | "identical" | "diverged" | null> {
    const res = await this.call(`/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`);
    if (res.status === 404 || res.status === 422) return null;
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status} comparing ${repo} ${base}...${head}`);
    const j = (await res.json()) as { status?: string };
    return j.status === "ahead" || j.status === "behind" || j.status === "identical" || j.status === "diverged" ? j.status : null;
  }

  /** closes an issue as completed */
  async close(repo: string, n: number): Promise<void> {
    await this.write(`/repos/${repo}/issues/${n}`, "PATCH", { state: "closed", state_reason: "completed" });
  }

  async closeNotPlanned(repo: string, n: number): Promise<void> {
    await this.write(`/repos/${repo}/issues/${n}`, "PATCH", { state: "closed", state_reason: "not_planned" });
  }

  /** whether a repo is private: true or false as GitHub says, null when the token cannot see it */
  async repoPrivate(repo: string): Promise<boolean | null> {
    const res = await this.call(`/repos/${repo}`);
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status} for ${repo}`);
    return ((await res.json()) as { private?: boolean }).private === true;
  }

  private canonical = new Map<string, { full: string; at: number }>();

  /**
   * the name GitHub knows a repo by now (`full_name`). A repo that moved owner still answers REST and GraphQL under its old
   * name (a redirect), but search does not: `repo:<old name>` is HTTP 422. Cached for an hour, so a move is noticed; a repo that cannot be read keeps the name given.
   */
  async canonicalName(repo: string): Promise<string> {
    const have = this.canonical.get(repo.toLowerCase());
    if (have && Date.now() - have.at < CANONICAL_TTL_MS) return have.full;
    try {
      const res = await this.call(`/repos/${repo}`);
      if (!res.ok) return repo;
      const full = ((await res.json()) as { full_name?: unknown }).full_name;
      if (typeof full !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(full)) return repo;
      this.canonical.set(repo.toLowerCase(), { full, at: Date.now() });
      return full;
    } catch {
      return repo;
    }
  }

  /** up to `n` open issues in `repo` that match `words` (GitHub's issue search, best match first) */
  async searchOpenIssues(repo: string, words: string, n = 3): Promise<{ number: number; title: string; html_url: string }[]> {
    const q = `repo:${await this.canonicalName(repo)} is:issue is:open ${words.replace(/["\\:]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200)}`;
    const res = await this.get(`/search/issues?q=${encodeURIComponent(q)}&per_page=${n}`);
    return ((await res.json()) as { items?: { number: number; title: string; html_url: string }[] }).items?.slice(0, n) ?? [];
  }

  /** one issue, or null when it does not exist */
  async issue(repo: string, n: number): Promise<GhIssue | null> {
    const res = await this.call(`/repos/${repo}/issues/${n}`);
    if (res.status === 404 || res.status === 410) return null;
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status} for ${repo}#${n}`);
    return (await res.json()) as GhIssue;
  }

  /** an issue's comments, oldest first, every page (the newest is last, so a short read would hand out a stale decision block) */
  async issueComments(repo: string, n: number): Promise<GhComment[]> {
    const out: GhComment[] = [];
    for (let page = 1; page <= 50; page++) {
      const res = await this.call(`/repos/${repo}/issues/${n}/comments?per_page=100&page=${page}`);
      if (res.status === 404 || res.status === 410) return page === 1 ? [] : out;
      if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status} for ${repo}#${n} comments`);
      const batch = (await res.json()) as GhComment[];
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  /** an issue's sub-issues (up to 100) */
  async subIssues(repo: string, n: number): Promise<GhIssue[]> {
    const res = await this.call(`/repos/${repo}/issues/${n}/sub_issues?per_page=100`);
    if (res.status === 404 || res.status === 410) return [];
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status} for ${repo}#${n} sub-issues`);
    return (await res.json()) as GhIssue[];
  }

  /** what GitHub's "blocked by" links say this issue waits on: a number for an issue in this repo, a ForeignDep for one in another */
  async blockedBy(repo: string, n: number): Promise<Dep[]> {
    const res = await this.call(`/repos/${repo}/issues/${n}/dependencies/blocked_by?per_page=100`);
    if (!res.ok) return [];
    const list = (await res.json()) as (GhIssue & { repository_url?: string })[];
    return list.flatMap((i): Dep[] => {
      if (!i.repository_url || sameRepoName(i.repository_url, repo)) return [i.number];
      const m = /\/repos\/([^/]+\/[^/]+)\/?$/.exec(i.repository_url);
      return m ? [{ repo: m[1].toLowerCase(), number: i.number }] : [];
    });
  }

  /** issues labelled epic, open and closed (up to 100) */
  async epics(repo: string): Promise<GhIssue[]> {
    const res = await this.call(`/repos/${repo}/issues?state=all&labels=epic&per_page=100`);
    if (res.status === 404 || res.status === 410) return [];
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status} for ${repo} epics`);
    return ((await res.json()) as GhIssue[]).filter((i) => !i.pull_request);
  }

  async openIssues(repo: string): Promise<GhIssue[]> {
    const out: GhIssue[] = [];
    let url: string | null = `/repos/${repo}/issues?state=open&per_page=100`;
    for (let page = 0; url && page < 20; page++) {
      const res = await this.get(url);
      out.push(...((await res.json()) as GhIssue[]));
      url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1] ?? null;
    }
    return out;
  }

  /** account confs in `dir` (default: a game repo's tools/agents/accounts) */
  async roster(repo: string, dir = "tools/agents/accounts"): Promise<Account[]> {
    const files = (await (await this.get(`/repos/${repo}/contents/${dir}`)).json()) as { name: string; path: string }[];
    const accounts: Account[] = [];
    for (const f of files) {
      const handle = handleFromConfName(f.name);
      if (!handle) continue;
      const conf = parseConf(await (await this.get(`/repos/${repo}/contents/${f.path}`, "application/vnd.github.raw+json")).text());
      accounts.push({
        handle,
        displayName: conf.DISPLAY_NAME || handle,
        rank: /^\d+$/.test(conf.SUCCESSION_RANK ?? "") ? Number(conf.SUCCESSION_RANK) : 9,
      });
    }
    return accounts.sort((a, b) => a.rank - b.rank || a.handle.localeCompare(b.handle));
  }
}

/**
 * a GitHub API repository URL names the same repo as `repo` (owner/name), compared by name only: a stored name keeps
 * working after the repo moves owner (GitHub redirects the old owner, as when the studio moved its repos into an org)
 */
export function sameRepoName(repositoryUrl: string, repo: string): boolean {
  const name = (s: string) => s.replace(/\/+$/, "").split("/").pop()!.toLowerCase();
  return name(repositoryUrl) === name(repo);
}
