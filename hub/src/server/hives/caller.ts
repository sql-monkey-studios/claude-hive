// Who is calling a hive route that is signed in with a member's own GitHub token instead of the site's cookie (the call
// recorder's /calls, the `hive` CLI's /hives/...): the same caller check as every hive route, a collaborator on the config repo.
import { createHash } from "node:crypto";
import type { Parsed } from "../../shared/core/protocol.js";

const digest = (s: string) => createHash("sha256").update(s).digest();
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type CallerResult = { ok: true; login: string } | { ok: false; status: 401 | 403 | 503; error: string };

export interface CallerAuthOptions {
  /** the login a GitHub token belongs to, or null (GitHub.loginOf); the token is never kept */
  verify: (token: string) => Promise<string | null>;
  /** whether a login is a member of the site's hive (a collaborator on its config repo) */
  isMember: (login: string) => Promise<Parsed<boolean>>;
  now?: () => number;
}

export class CallerAuth {
  /** token hash -> login, so a caller's requests do not each ask GitHub who it is */
  private logins = new Map<string, { login: string; until: number }>();

  constructor(private o: CallerAuthOptions) {}

  /**
   * `Authorization: GitHub <token>` (or `Bearer <token>`) with the member's own GitHub token, the way hive machines sign in.
   * The login is cached 10 minutes by a hash of the token (never the token); membership is re-checked through the site's
   * cached collaborator check. 401 no or a bad token, 403 not a member, 503 GitHub could not say.
   */
  async authenticate(header: string | undefined): Promise<CallerResult> {
    const m = /^(?:GitHub|Bearer) (\S+)$/.exec((header ?? "").trim());
    if (!m) return { ok: false, status: 401, error: "sign in with your GitHub token" };
    const now = (this.o.now ?? Date.now)();
    const key = digest(m[1]!).toString("hex");
    let hit = this.logins.get(key);
    if (!hit || hit.until < now) {
      const login = await this.o.verify(m[1]!).catch(() => null);
      if (!login) return { ok: false, status: 401, error: "GitHub did not accept that token" };
      hit = { login, until: now + 10 * 60_000 };
      this.logins.set(key, hit);
    }
    const member = await this.o.isMember(hit.login).catch((e: unknown) => ({ ok: false as const, error: errText(e) }));
    if (!member.ok) return { ok: false, status: 503, error: "the hub could not check hive membership; try again" };
    if (!member.value) return { ok: false, status: 403, error: `${hit.login} is not a member of the hive` };
    return { ok: true, login: hit.login };
  }
}
