// The multi-hive routes (spec section 5, issue #326): everything about a hive lives under /h/<owner>/<config-repo>/,
// and every request checks that the signed-in GitHub login is a collaborator on that config repo (cached 5 minutes).
// Anyone else gets the same 404 a hive that does not exist gets, so not even a hive's name leaks. A membership check
// that fails is a 503, never a yes and never cached.
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { Parsed } from "../../shared/core/protocol.js";
import type { HiveProtocol } from "./protocol.js";

export interface HiveRoutesDeps {
  protocol: Pick<HiveProtocol, "hive" | "memberHives" | "view" | "live">;
  membership: { isMember(hive: string, login: string): Promise<Parsed<boolean>> };
  /** the signed-in GitHub login from the session cookie, roster or not; null when signed out */
  login: (c: Context) => string | null;
  log?: (line: string) => void;
}

type HiveVars = { Variables: { login: string; hive: string } };

const notFound = (c: Context) => c.json({ error: "not found" }, 404);

export function mountHiveRoutes<V extends HiveVars>(app: Hono<V>, d: HiveRoutesDeps): void {
  const guard: MiddlewareHandler<HiveVars> = async (c, next) => {
    if (c.get("hive")) return next();
    const login = d.login(c);
    const hive = d.protocol.hive(`${c.req.param("owner")}/${c.req.param("repo")}`);
    if (!login || !hive) return notFound(c);
    const m = await d.membership.isMember(hive, login);
    if (!m.ok) {
      d.log?.(`hives: membership check for ${login} failed: ${m.error}`);
      return c.json({ error: "cannot check membership right now; try again" }, 503);
    }
    if (!m.value) return notFound(c);
    c.set("login", login);
    c.set("hive", hive);
    await next();
  };
  const h = app as unknown as Hono<HiveVars>;
  h.use("/h/:owner/:repo", guard);
  h.use("/h/:owner/:repo/*", guard);

  /** the hives on this hub the signed-in login is a member of */
  h.get("/h", async (c) => {
    const login = d.login(c);
    if (!login) return notFound(c);
    const r = await d.protocol.memberHives(login);
    if (r.errors.length) {
      d.log?.(`hives: membership check for ${login} failed: ${r.errors.join("; ")}`);
      return c.json({ error: "cannot check membership right now; try again" }, 503);
    }
    return c.json({ login, hives: r.hives });
  });

  h.get("/h/:owner/:repo/api/me", (c) => c.json({ login: c.get("login"), hive: c.get("hive") }));
  /** the hive's machines, accounts, TM, failing checks and FIREs */
  h.get("/h/:owner/:repo/api/hive", async (c) => c.json(await d.protocol.view(c.get("hive"))));
  /** what the hive's machines are told (`live`) */
  h.get("/h/:owner/:repo/api/live", async (c) => c.json(await d.protocol.live(c.get("hive"))));
}
