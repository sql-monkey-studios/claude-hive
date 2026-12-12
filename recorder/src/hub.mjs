// The hub's side of the recorder (hub/src/server/calls.ts): sign in with the member's own GitHub token, fetch the bot's token
// and server (kept in memory only), read and write the shared opt-out list, and send the finished call.
import { execFile } from "node:child_process";

/** the member's GitHub token from `gh auth token` (never stored, never printed) */
export function ghToken(exec = execFile) {
  return new Promise((resolve, reject) => {
    exec("gh", ["auth", "token"], { timeout: 15_000 }, (err, out) => {
      const t = err ? "" : String(out).trim();
      if (!t) reject(new Error("could not read your GitHub token: run `gh auth login` first"));
      else resolve(t);
    });
  });
}

export class HubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** a hub client; `fetchFn` and `token` are injected so tests need no network and no gh */
export function makeHub({ url, token, fetchFn = fetch }) {
  const base = url.replace(/\/+$/, "");
  async function call(method, path, body) {
    let res;
    try {
      res = await fetchFn(`${base}${path}`, {
        method,
        headers: { Authorization: `GitHub ${await token()}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new HubError(`the hub could not be reached: ${e instanceof Error ? e.message : e}`, 0);
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* not JSON */
    }
    if (!res.ok) throw new HubError(`the hub said ${res.status}${json?.error ? `: ${json.error}` : ""}`, res.status);
    return json;
  }
  return {
    /** {token, guildId}: the bot's login for this call */
    bot: () => call("GET", "/calls/bot"),
    optouts: async () => new Set((await call("GET", "/calls/optouts"))?.users ?? []),
    setOptout: (user, out) => call("POST", "/calls/optouts", { user, out }),
    /** {issue, url} */
    postCall: (payload) => call("POST", "/calls", payload),
  };
}

/** whether a failed send is worth keeping the transcript for: the hub was unreachable or had a bad moment, not "your call is invalid" */
export const retryable = (e) => !(e instanceof HubError) || e.status === 0 || e.status === 409 || e.status === 429 || e.status >= 500;
