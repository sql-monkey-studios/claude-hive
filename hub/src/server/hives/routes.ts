// The multi-hive routes (spec section 5, issue #326): everything about a hive lives under /h/<owner>/<config-repo>/,
// and every request checks that the signed-in GitHub login is a collaborator on that config repo (cached 5 minutes).
// Anyone else gets the same 404 a hive that does not exist gets, so not even a hive's name leaks. A membership check
// that fails is a 503, never a yes and never cached.
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { Parsed } from "../../shared/core/protocol.js";
import type { HiveDecisions } from "./decisions.js";
import type { HiveProtocol } from "./protocol.js";
import type { ConfigWriter, WriteResult } from "./writes.js";

export interface HiveRoutesDeps {
  protocol: Pick<HiveProtocol, "hive" | "memberHives" | "view" | "live">;
  membership: { isMember(hive: string, login: string): Promise<Parsed<boolean>> };
  /** the config repo's decisions (#327): read for the settings page */
  decisions?: { get(hive: string): Promise<{ decisions: HiveDecisions | null; error: string | null }> };
  /** writes to the config repo (#327); missing: the write routes answer 404 */
  writer?: Pick<ConfigWriter, "addProject" | "removeProject" | "orderProjects" | "updateProject" | "updateAccount" | "updateSettings">;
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

  // ---- the config repo (#327): read, and every change committed as the signed-in member ----

  /** the hive's decisions as the config repo has them; `error` when the hub could not read it (then the last good read) */
  h.get("/h/:owner/:repo/api/config", async (c) => {
    if (!d.decisions) return notFound(c);
    return c.json(await d.decisions.get(c.get("hive")));
  });

  const body = async (c: Context): Promise<Record<string, unknown> | null> => {
    const b = (await c.req.json().catch(() => null)) as unknown;
    return typeof b === "object" && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  };
  const answer = (c: Context, r: WriteResult) => (r.ok ? c.json({ ok: true }) : c.json({ error: r.error, fire: r.status !== 400 }, r.status));
  const write = (fn: (w: NonNullable<HiveRoutesDeps["writer"]>, c: Context<HiveVars>, b: Record<string, unknown>) => Promise<WriteResult>) => async (c: Context<HiveVars>) => {
    if (!d.writer) return notFound(c);
    const b = await body(c);
    if (!b) return c.json({ error: "the body must be a JSON object" }, 400);
    return answer(c, await fn(d.writer, c, b));
  };

  /** add a project: {repo} */
  h.post("/h/:owner/:repo/api/projects", write((w, c, b) => w.addProject(c.get("hive"), c.get("login"), b.repo)));
  /** remove a project: {repo} */
  h.delete("/h/:owner/:repo/api/projects", write((w, c, b) => w.removeProject(c.get("hive"), c.get("login"), b.repo)));
  /** pause or unpause a project, or set its ticket-maker: {repo, paused?, ticketMaker?} */
  h.patch("/h/:owner/:repo/api/projects", write((w, c, b) => w.updateProject(c.get("hive"), c.get("login"), b.repo, b)));
  /** the projects in their new priority order: {order: [owner/name, …]}, every project exactly once */
  h.put("/h/:owner/:repo/api/projects/order", write((w, c, b) => w.orderProjects(c.get("hive"), c.get("login"), b.order)));
  /** an account's settings: {succession?, paused?, maxWorkers?, limits?} */
  h.put("/h/:owner/:repo/api/accounts/:login", write((w, c, b) => w.updateAccount(c.get("hive"), c.get("login"), c.req.param("login"), b)));
  /** the hive's settings: {release?, autoUpgrade?, ntfyTopic?, drill?} */
  h.put("/h/:owner/:repo/api/settings", write((w, c, b) => w.updateSettings(c.get("hive"), c.get("login"), b)));
}
