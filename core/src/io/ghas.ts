// gh calls made as a specific account on this machine (memory rule "no secret passing": the token comes from the
// machine's own gh login, is used for the call, and is never written or logged).
import { err, ok, type Result } from "../result.js";
import { runOk, type Io } from "./types.js";

/**
 * gh as a given account: uses that account's own token from this machine's gh login, for this one call. The token is
 * never written anywhere or logged.
 */
export class GhAs {
  private tokens = new Map<string, Result<string>>();
  constructor(private io: Io) {}
  private async token(login: string): Promise<Result<string>> {
    const have = this.tokens.get(login);
    if (have) return have;
    const t = await runOk(this.io, "gh", ["auth", "token", "--user", login]);
    const v: Result<string> = t.ok ? (t.value.trim() ? ok(t.value.trim()) : err(`gh has no token for ${login}`)) : err(`gh has no login for ${login}`);
    this.tokens.set(login, v);
    return v;
  }
  /** drop the cached token (and a cached read error), so the next call asks gh again */
  forget(login: string): void {
    this.tokens.delete(login);
  }
  /** the environment a child needs to act on GitHub as `login` (its own token from this machine's gh login) */
  async envFor(login: string): Promise<Result<Record<string, string>>> {
    const t = await this.token(login);
    return t.ok ? ok({ GH_TOKEN: t.value }) : t;
  }
  /** the hub's machine sign-in for `login` (Authorization: GitHub <its token>); held in memory, never written */
  async authHeader(login: string): Promise<Result<string>> {
    const t = await this.token(login);
    return t.ok ? ok(`GitHub ${t.value}`) : t;
  }
  /** any gh command as `login` (null: the machine's active gh login); a non-zero exit is an error with gh's last line */
  async run(login: string | null, args: string[]): Promise<Result<string>> {
    let env: Record<string, string> | undefined;
    if (login) {
      const t = await this.token(login);
      if (!t.ok) return t;
      env = { GH_TOKEN: t.value };
    }
    const r = await this.io.run("gh", args, { env });
    if (!r.ok) return r;
    if (r.value.code !== 0) return err((r.value.stderr || r.value.stdout).trim().split("\n").pop() || `gh ${args[0]} exited ${r.value.code}`);
    return ok(r.value.stdout);
  }
  api(login: string | null, ...args: string[]): Promise<Result<string>> {
    return this.run(login, ["api", ...args]);
  }
  /** true/false for "does this exist / can I see it"; a 404 is false, any other failure is an error */
  async visible(login: string | null, path: string, jq?: string): Promise<Result<boolean>> {
    const r = await this.api(login, path, ...(jq ? ["--jq", jq] : []));
    if (r.ok) return ok(jq ? r.value.trim() === "true" : true);
    return /HTTP 404|Not Found/i.test(r.error) ? ok(false) : r;
  }
}
