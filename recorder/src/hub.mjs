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
export function makeHub({ url, token, fetchFn = fetch, log = () => {}, liveTimeoutMs = 5_000 }) {
  const base = url.replace(/\/+$/, "");
  async function call(method, path, body, signal) {
    let res;
    try {
      res = await fetchFn(`${base}${path}`, {
        method,
        signal,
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
  /** a call with a deadline: aborts the request, and also gives up on a fetch or token read that ignores the abort */
  function within(ms, run) {
    const ac = new AbortController();
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        reject(new HubError(`the hub did not answer within ${ms / 1000} s`, 0));
      }, ms);
    });
    return Promise.race([run(ac.signal), late]).finally(() => clearTimeout(timer));
  }
  return {
    /** {token, guildId}: the bot's login for this call */
    bot: () => call("GET", "/calls/bot"),
    optouts: async () => new Set((await call("GET", "/calls/optouts"))?.users ?? []),
    setOptout: (user, out) => call("POST", "/calls/optouts", { user, out }),
    /** {issue, url} */
    postCall: (payload) => call("POST", "/calls", payload),
    /**
     * Registers the call for game state (#536): {code, expiresAt}, or null when there is no code to show (an older hub answers 404,
     * a timeout, or any other error). It never throws: game state must not stop a recording.
     */
    live: async (id, clientNow) => {
      try {
        const r = await within(liveTimeoutMs, (signal) => call("POST", "/calls/live", { id, clientNow }, signal));
        if (typeof r?.code === "string" && r.code) return r;
        log("the hub gave no call code, so game state is off for this call");
      } catch (e) {
        log(e instanceof HubError && e.status === 404 ? "this hub has no game state (404), so there is no call code" : `could not get a call code: ${e instanceof Error ? e.message : e}`);
      }
      return null;
    },
    /** closes the call's code (best effort: the hub also closes it after 4 hours) */
    closeLive: async (id) => {
      try {
        await within(liveTimeoutMs, (signal) => call("POST", `/calls/live/${encodeURIComponent(id)}/close`, undefined, signal));
      } catch (e) {
        log(`could not close the call code: ${e instanceof Error ? e.message : e}`);
      }
    },
  };
}

/** whether a failed send is worth keeping the transcript for: the hub was unreachable or had a bad moment, not "your call is invalid" */
export const retryable = (e) => !(e instanceof HubError) || e.status === 0 || e.status === 409 || e.status === 429 || e.status >= 500;

/** closes the call's code after every stop that did not end in an accepted POST /calls (nothing transcribed, refused, or saved as pending) */
export async function settleLive(hub, id, outcome) {
  if (!outcome.url) await hub.closeLive(id);
}
