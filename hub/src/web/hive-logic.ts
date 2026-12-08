// The hive page's logic (issue #327), kept apart from React so it is tested on its own: which hive a path names, the
// shapes the /h/ API returns, project reordering and the calls that change the config repo.

/** the config repo a /h/<owner>/<repo>/ path names, or null */
export function hiveFromPath(pathname: string): string | null {
  const m = /^\/h\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/|$)/.exec(pathname);
  return m ? `${m[1]}/${m[2]}` : null;
}

export interface HiveProject {
  repo: string;
  paused: boolean;
  ticketMaker: "full" | "suggestions" | "off";
}

export interface HiveAccount {
  succession: number | null;
  paused: boolean;
  maxWorkers: number | null;
  limits: Record<string, number>;
}

export interface HiveConfig {
  name: string;
  hubUrl: string;
  release: string;
  autoUpgrade: boolean;
  ntfyTopic: string | null;
  projects: HiveProject[];
  accounts: Record<string, HiveAccount>;
}

export interface HiveFire {
  id: number;
  key: string;
  source: string;
  text: string;
  raisedAt: number;
  clearedAt: number | null;
  delivery: string | null;
}

export interface HiveViewData {
  hive: string;
  name: string | null;
  tm: { login: string; machineId: string; since: number } | null;
  machines: { machineId: string; signedIn: string; release: string; reportedAt: number; stale: boolean }[];
  accounts: { login: string; machineId: string; live: boolean; reportedAt: number }[];
  failing: { machineId: string; id: string; scope: string; status: string; detail: string; since: number }[];
  passing: number;
  fires: HiveFire[];
  error: string | null;
}

/** the project list with the one at `i` moved one place up (-1) or down (+1); the same list when it cannot move */
export function moveProject(repos: string[], i: number, dir: -1 | 1): string[] {
  const j = i + dir;
  if (i < 0 || i >= repos.length || j < 0 || j >= repos.length) return repos;
  const next = repos.slice();
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}

/**
 * The account body that makes an account a reserve, or takes the flag off (#390). The writer replaces the whole limits
 * object, so the account's other limits (its stops) go along unchanged.
 */
export function reserveBody(limits: Record<string, number>, reserve: boolean): { limits: Record<string, number> } {
  return { limits: { ...limits, reserve: reserve ? 1 : 0 } };
}

/** the open FIREs, newest first */
export const openFires = (fires: HiveFire[]) => fires.filter((f) => f.clearedAt === null).sort((a, b) => b.raisedAt - a.raisedAt);

/** "3 min ago", "2 h ago" */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return `${s} s ago`;
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export class WriteFailed extends Error {
  constructor(
    message: string,
    /** the hub raised a FIRE for it (GitHub refused or could not take the write), as opposed to a bad request */
    public fire: boolean,
  ) {
    super(message);
  }
}

/** a change to the config repo; throws WriteFailed with the hub's reason */
export async function hiveWrite(hive: string, method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body: unknown, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(`/h/${hive}/api/${path}`, {
    method,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.ok) return;
  const j = (await res.json().catch(() => ({}))) as { error?: unknown; fire?: unknown };
  throw new WriteFailed(typeof j.error === "string" ? j.error : `the hub answered ${res.status}`, j.fire === true);
}

export async function hiveGet<T>(hive: string, path: string, fetchImpl: typeof fetch = fetch): Promise<T> {
  const res = await fetchImpl(`/h/${hive}/api/${path}`, { credentials: "same-origin" });
  if (!res.ok) throw new Error(res.status === 404 ? "not found, or you are not a member of this hive" : `the hub answered ${res.status}`);
  return (await res.json()) as T;
}
