// HTTP routes: GitHub login, the JSON API with a live event stream per project, and the built web app.
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import type { Me, ProjectState, ProjectSummary } from "../shared/types.js";
import {
  SESSION_COOKIE,
  SESSION_DAYS,
  STATE_COOKIE,
  authorizeUrl,
  loginForCode,
  newState,
  signSession,
  verifySession,
} from "./auth.js";
import type { HubConfig, HubEnv } from "./config.js";

export interface StoreView {
  projects(): ProjectSummary[];
  state(id: string): ProjectState | null;
  onChange(id: string, fn: () => void): () => void;
  allowedHandles(): Set<string>;
}

export interface AppDeps {
  config: HubConfig;
  env: HubEnv;
  store: StoreView;
  loginForCode?: typeof loginForCode;
}

type Vars = { Variables: { login: string } };

export function createApp(deps: AppDeps): Hono<Vars> {
  const { config, env, store } = deps;
  const exchange = deps.loginForCode ?? loginForCode;
  const redirectUri = `${env.baseUrl}/auth/callback`;
  const secure = env.baseUrl.startsWith("https://");
  const app = new Hono<Vars>();

  const sessionLogin = (c: Context) => {
    if (env.devUser) return env.devUser;
    const login = verifySession(getCookie(c, SESSION_COOKIE), env.sessionSecret);
    // the roster can change: a handle removed from every project loses access on its next request
    return login && store.allowedHandles().has(login.toLowerCase()) ? login : null;
  };

  app.get("/healthz", (c) => c.text("ok"));

  app.get("/auth/login", (c) => {
    const state = newState();
    setCookie(c, STATE_COOKIE, state, { httpOnly: true, secure, sameSite: "Lax", path: "/auth", maxAge: 600 });
    return c.redirect(authorizeUrl(env.githubClientId, redirectUri, state));
  });

  app.get("/auth/callback", async (c) => {
    const state = getCookie(c, STATE_COOKIE);
    deleteCookie(c, STATE_COOKIE, { path: "/auth" });
    const code = c.req.query("code");
    if (!code || !state || c.req.query("state") !== state) return c.text("Login expired. Go back and try again.", 400);
    let login: string;
    try {
      login = await exchange(code, env.githubClientId, env.githubClientSecret, redirectUri);
    } catch {
      return c.text("GitHub login failed. Go back and try again.", 502);
    }
    if (!store.allowedHandles().has(login.toLowerCase()))
      return c.text(`${login} is not in this hive's roster (tools/agents/accounts/${login}.conf in any project).`, 403);
    setCookie(c, SESSION_COOKIE, signSession(login, env.sessionSecret), {
      httpOnly: true,
      secure,
      sameSite: "Lax",
      path: "/",
      maxAge: SESSION_DAYS * 86400,
    });
    return c.redirect("/");
  });

  app.post("/auth/logout", (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.body(null, 204);
  });

  app.use("/api/*", async (c, next) => {
    const login = sessionLogin(c);
    if (!login) return c.json({ error: "login required" }, 401);
    c.set("login", login);
    await next();
  });

  app.get("/api/me", (c) => c.json<Me>({ login: c.get("login"), hiveName: config.hiveName, studioName: config.studioName }));

  app.get("/api/projects", (c) => c.json(store.projects()));

  app.get("/api/projects/:id/state", (c) => {
    const s = store.state(c.req.param("id"));
    return s ? c.json(s) : c.json({ error: "no such project" }, 404);
  });

  app.get("/api/projects/:id/events", (c) => {
    const id = c.req.param("id");
    if (!store.state(id)) return c.json({ error: "no such project" }, 404);
    return streamSSE(c, async (stream) => {
      let pending = false;
      const send = async () => {
        pending = false;
        const s = store.state(id);
        if (s) await stream.writeSSE({ event: "state", data: JSON.stringify(s) });
      };
      // coalesce bursts (a backfill can add hundreds of messages) into one push
      const off = store.onChange(id, () => {
        if (!pending) {
          pending = true;
          setTimeout(() => void send(), 250);
        }
      });
      stream.onAbort(off);
      await send();
      while (!stream.aborted) {
        await stream.sleep(25_000);
        if (!stream.aborted) await stream.writeSSE({ event: "ping", data: "" });
      }
      off();
    });
  });

  return app;
}
