// GitHub login. A session is a signed cookie "<login>.<expiry>.<hmac>"; only roster handles get one.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Fetch } from "./github.js";

export const SESSION_COOKIE = "hub_session";
export const STATE_COOKIE = "hub_oauth_state";
export const SESSION_DAYS = 30;

const mac = (secret: string, v: string) => createHmac("sha256", secret).update(v).digest("base64url");

export function signSession(login: string, secret: string, now = Date.now()): string {
  const v = `${login}.${Math.floor(now / 1000) + SESSION_DAYS * 86400}`;
  return `${v}.${mac(secret, v)}`;
}

/** the login in a valid, unexpired session cookie, else null */
export function verifySession(cookie: string | undefined, secret: string, now = Date.now()): string | null {
  if (!cookie) return null;
  const parts = cookie.split(".");
  if (parts.length !== 3) return null;
  const [login, exp, sig] = parts;
  const want = Buffer.from(mac(secret, `${login}.${exp}`));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  if (!/^\d+$/.test(exp) || Number(exp) * 1000 < now) return null;
  return login;
}

export const newState = () => randomBytes(16).toString("base64url");

export function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state, allow_signup: "false" });
  return `https://github.com/login/oauth/authorize?${q}`;
}

/** exchanges the OAuth code for the user's login; the user token is used once and never stored */
export async function loginForCode(
  code: string,
  clientId: string,
  clientSecret: string,
  redirectUri: string,
  fetchImpl: Fetch = fetch,
): Promise<string> {
  const t = await fetchImpl("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri }),
  });
  const tok = (await t.json()) as { access_token?: string; error?: string };
  if (!tok.access_token) throw new Error(`GitHub login failed: ${tok.error ?? t.status}`);
  const u = await fetchImpl("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${tok.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "hive-hub" },
  });
  const user = (await u.json()) as { login?: string };
  if (!user.login) throw new Error("GitHub login failed: no user");
  return user.login;
}
