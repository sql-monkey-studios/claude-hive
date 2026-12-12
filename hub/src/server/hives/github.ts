// What the multi-hive hub (#326) reads from GitHub with the hub's own token: whether a login is a collaborator on a
// config repo (membership, grill round 8 item 8), and the config repo's files (people's decisions, ADR 0002). Nothing
// here throws: every failure comes back as an error the caller must handle, never as "not a member" or "no file".
import type { Fetch } from "../github.js";
import type { Parsed } from "../../shared/core/protocol.js";

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class HiveGitHub {
  constructor(
    private token: string,
    private fetchImpl: Fetch = fetch,
  ) {}

  private call(path: string, accept = "application/vnd.github+json", init: { method?: string; body?: unknown } = {}): Promise<Response> {
    return this.fetchImpl(`https://api.github.com${path}`, {
      method: init.method ?? "GET",
      headers: {
        Accept: accept,
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "hive-hub",
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  }

  /** a file's text and blob sha (for a write that must not overwrite someone else's); null when it does not exist */
  async fileWithSha(hive: string, path: string): Promise<Parsed<{ text: string; sha: string } | null>> {
    try {
      const res = await this.call(`/repos/${hive}/contents/${path}`);
      if (res.status === 404) return { ok: true, value: null };
      if (!res.ok) return { ok: false, error: `GitHub answered ${res.status} for ${hive}/${path}` };
      const j = (await res.json()) as { content?: unknown; sha?: unknown; encoding?: unknown };
      if (typeof j.content !== "string" || typeof j.sha !== "string") return { ok: false, error: `${hive}/${path} is not a file` };
      return { ok: true, value: { text: Buffer.from(j.content, "base64").toString("utf8"), sha: j.sha } };
    } catch (e) {
      return { ok: false, error: `GitHub unreachable reading ${hive}/${path}: ${errorText(e)}` };
    }
  }

  /**
   * commit a text file over blob `sha` (null: create it), authored by the member who made the change. "conflict": the
   * file changed since it was read (GitHub 409, or 422 for a create over an existing file).
   */
  async putFile(hive: string, path: string, text: string, sha: string | null, message: string, author: { name: string; email: string }): Promise<Parsed<"done" | "conflict">> {
    try {
      const res = await this.call(`/repos/${hive}/contents/${path}`, undefined, {
        method: "PUT",
        body: { message, content: Buffer.from(text, "utf8").toString("base64"), author, ...(sha ? { sha } : {}) },
      });
      if (res.ok) return { ok: true, value: "done" };
      if (res.status === 409 || (res.status === 422 && !sha)) return { ok: true, value: "conflict" };
      const why = ((await res.json().catch(() => ({}))) as { message?: unknown }).message;
      return { ok: false, error: `GitHub answered ${res.status} writing ${hive}/${path}${typeof why === "string" ? `: ${why}` : ""}` };
    } catch (e) {
      return { ok: false, error: `GitHub unreachable writing ${hive}/${path}: ${errorText(e)}` };
    }
  }

  /** a repo's tag names, newest pages first (auto-upgrade, #521): up to 300 */
  async tags(repo: string): Promise<Parsed<string[]>> {
    if (!REPO_RE.test(repo)) return { ok: false, error: `${repo} is not owner/name` };
    const out: string[] = [];
    try {
      for (let page = 1; page <= 3; page++) {
        const res = await this.call(`/repos/${repo}/tags?per_page=100&page=${page}`);
        if (!res.ok) return { ok: false, error: `GitHub answered ${res.status} listing ${repo}'s tags` };
        const j = (await res.json()) as { name?: unknown }[];
        if (!Array.isArray(j)) return { ok: false, error: `GitHub gave no tag list for ${repo}` };
        for (const t of j) if (typeof t.name === "string") out.push(t.name);
        if (j.length < 100) break;
      }
      return { ok: true, value: out };
    } catch (e) {
      return { ok: false, error: `GitHub unreachable listing ${repo}'s tags: ${errorText(e)}` };
    }
  }

  /** the login the hub's own token belongs to */
  async login(): Promise<Parsed<string>> {
    try {
      const res = await this.call("/user");
      if (!res.ok) return { ok: false, error: `GitHub answered ${res.status} for the hub token's user` };
      const j = (await res.json()) as { login?: unknown };
      return typeof j.login === "string" ? { ok: true, value: j.login } : { ok: false, error: "GitHub gave no login for the hub token" };
    } catch (e) {
      return { ok: false, error: `GitHub unreachable reading the hub token's user: ${errorText(e)}` };
    }
  }

  /** a login's GitHub user id, for its noreply commit address */
  async userId(login: string): Promise<Parsed<number>> {
    if (!LOGIN_RE.test(login)) return { ok: false, error: `${login} is not a GitHub login` };
    try {
      const res = await this.call(`/users/${encodeURIComponent(login)}`);
      if (!res.ok) return { ok: false, error: `GitHub answered ${res.status} looking up ${login}` };
      const j = (await res.json()) as { id?: unknown };
      return typeof j.id === "number" ? { ok: true, value: j.id } : { ok: false, error: `GitHub gave no id for ${login}` };
    } catch (e) {
      return { ok: false, error: `GitHub unreachable looking up ${login}: ${errorText(e)}` };
    }
  }

  /** whether the hub can see a repo: true, false (404), or an error */
  async repoVisible(repo: string): Promise<Parsed<boolean>> {
    if (!REPO_RE.test(repo)) return { ok: true, value: false };
    try {
      const res = await this.call(`/repos/${repo}`);
      if (res.ok) return { ok: true, value: true };
      if (res.status === 404) return { ok: true, value: false };
      return { ok: false, error: `GitHub answered ${res.status} for ${repo}` };
    } catch (e) {
      return { ok: false, error: `GitHub unreachable checking ${repo}: ${errorText(e)}` };
    }
  }

  /** 204: a collaborator. 404: not one (or the repo is not visible to the hub). Anything else is an error. */
  async isCollaborator(hive: string, login: string): Promise<Parsed<boolean>> {
    if (!REPO_RE.test(hive) || !LOGIN_RE.test(login)) return { ok: true, value: false };
    const [owner, repo] = hive.split("/") as [string, string];
    try {
      const res = await this.call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(login)}`);
      if (res.status === 204) return { ok: true, value: true };
      if (res.status === 404) return { ok: true, value: false };
      return { ok: false, error: `GitHub answered ${res.status} checking ${login} on ${hive}` };
    } catch (e) {
      return { ok: false, error: `GitHub unreachable checking ${login} on ${hive}: ${errorText(e)}` };
    }
  }

  /** a file's text; null only when GitHub says the path does not exist */
  async file(hive: string, path: string): Promise<Parsed<string | null>> {
    try {
      const res = await this.call(`/repos/${hive}/contents/${path}`, "application/vnd.github.raw+json");
      if (res.status === 404) return { ok: true, value: null };
      if (!res.ok) return { ok: false, error: `GitHub answered ${res.status} for ${hive}/${path}` };
      return { ok: true, value: await res.text() };
    } catch (e) {
      return { ok: false, error: `GitHub unreachable reading ${hive}/${path}: ${errorText(e)}` };
    }
  }

  /** the file names in a directory; null only when GitHub says it does not exist */
  async dir(hive: string, path: string): Promise<Parsed<string[] | null>> {
    try {
      const res = await this.call(`/repos/${hive}/contents/${path}`);
      if (res.status === 404) return { ok: true, value: null };
      if (!res.ok) return { ok: false, error: `GitHub answered ${res.status} listing ${hive}/${path}` };
      const body = (await res.json()) as unknown;
      if (!Array.isArray(body)) return { ok: false, error: `${hive}/${path} is not a directory` };
      return { ok: true, value: body.filter((f) => f && f.type === "file" && typeof f.name === "string").map((f) => f.name as string) };
    } catch (e) {
      return { ok: false, error: `GitHub unreachable listing ${hive}/${path}: ${errorText(e)}` };
    }
  }
}

export interface MembershipSource {
  isCollaborator(hive: string, login: string): Promise<Parsed<boolean>>;
}

export const MEMBERSHIP_TTL_MS = 5 * 60_000;

/**
 * Membership is collaborator access on the config repo (spec section 4), checked on every request and cached 5 minutes.
 * A yes and a no are cached; a failed check is not, so the next request asks GitHub again.
 */
export class Membership {
  private cache = new Map<string, { member: boolean; until: number }>();

  constructor(
    private source: MembershipSource,
    private now: () => number = Date.now,
    private ttlMs = MEMBERSHIP_TTL_MS,
  ) {}

  async isMember(hive: string, login: string): Promise<Parsed<boolean>> {
    const key = `${hive.toLowerCase()} ${login.toLowerCase()}`;
    const hit = this.cache.get(key);
    if (hit && hit.until > this.now()) return { ok: true, value: hit.member };
    const r = await this.source.isCollaborator(hive, login);
    if (r.ok) this.cache.set(key, { member: r.value, until: this.now() + this.ttlMs });
    return r;
  }
}
