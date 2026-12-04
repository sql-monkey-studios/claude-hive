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

  private call(path: string, accept = "application/vnd.github+json"): Promise<Response> {
    return this.fetchImpl(`https://api.github.com${path}`, {
      headers: { Accept: accept, Authorization: `Bearer ${this.token}`, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "hive-hub" },
    });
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
