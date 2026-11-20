// GitHub reads for a project: open issues and PRs, and the account roster (tools/agents/accounts/*.conf).
import { handleFromConfName, parseConf } from "./parse.js";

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
  pull_request?: unknown;
}

export interface Account {
  handle: string;
  displayName: string;
  rank: number;
  reserve: boolean;
}

export type Fetch = typeof fetch;

export class GitHub {
  constructor(
    private token: string,
    private fetchImpl: Fetch = fetch,
  ) {}

  private async get(url: string, accept = "application/vnd.github+json"): Promise<Response> {
    const res = await this.fetchImpl(url.startsWith("http") ? url : `https://api.github.com${url}`, {
      headers: {
        Accept: accept,
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "hive-hub",
      },
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} for ${url.replace(/\?.*/, "")}`);
    return res;
  }

  /** every open issue and PR (GitHub's issues endpoint returns both) */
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

  async roster(repo: string): Promise<Account[]> {
    const dir = (await (await this.get(`/repos/${repo}/contents/tools/agents/accounts`)).json()) as { name: string; path: string }[];
    const accounts: Account[] = [];
    for (const f of dir) {
      const handle = handleFromConfName(f.name);
      if (!handle) continue;
      const conf = parseConf(await (await this.get(`/repos/${repo}/contents/${f.path}`, "application/vnd.github.raw+json")).text());
      accounts.push({
        handle,
        displayName: conf.DISPLAY_NAME || handle,
        rank: /^\d+$/.test(conf.SUCCESSION_RANK ?? "") ? Number(conf.SUCCESSION_RANK) : 9,
        reserve: conf.RESERVE === "1",
      });
    }
    return accounts.sort((a, b) => a.rank - b.rank || a.handle.localeCompare(b.handle));
  }
}
