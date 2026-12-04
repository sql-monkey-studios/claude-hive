// git and gh calls the core makes, built on Io.run. gh always runs with the account's own login (no tokens are passed
// around: memory rule "no secret passing").
import { err, ok, type Result } from "../result.js";
import { runOk, type Io } from "./types.js";

export const git = (io: Io, dir: string, ...args: string[]) => runOk(io, "git", ["-C", dir, ...args]);

export async function gitLine(io: Io, dir: string, ...args: string[]): Promise<Result<string>> {
  const r = await git(io, dir, ...args);
  return r.ok ? ok(r.value.trim()) : r;
}

/** the remote's default branch as the clone knows it, e.g. "main" */
export async function defaultBranch(io: Io, dir: string): Promise<Result<string>> {
  const r = await gitLine(io, dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  if (!r.ok) return r;
  const b = r.value.replace(/^origin\//, "");
  return b ? ok(b) : err(`${dir}: origin/HEAD names no branch`);
}

export interface CheckoutState {
  branch: string;
  defaultBranch: string;
  clean: boolean;
  head: string;
  remoteHead: string;
}

/** what a checkout looks like right now, from its last fetch */
export async function checkoutState(io: Io, dir: string): Promise<Result<CheckoutState>> {
  if (!io.exists(dir)) return err(`${dir} does not exist`);
  const def = await defaultBranch(io, dir);
  if (!def.ok) return def;
  const branch = await gitLine(io, dir, "branch", "--show-current");
  if (!branch.ok) return branch;
  const status = await git(io, dir, "status", "--porcelain", "--untracked-files=no");
  if (!status.ok) return status;
  const head = await gitLine(io, dir, "rev-parse", "HEAD");
  if (!head.ok) return head;
  const remote = await gitLine(io, dir, "rev-parse", `origin/${def.value}`);
  if (!remote.ok) return remote;
  return ok({ branch: branch.value, defaultBranch: def.value, clean: status.value.trim() === "", head: head.value, remoteHead: remote.value });
}

export const gh = (io: Io, ...args: string[]) => runOk(io, "gh", args);

export async function ghJson<T>(io: Io, ...args: string[]): Promise<Result<T>> {
  const r = await gh(io, ...args);
  if (!r.ok) return r;
  try {
    return ok(JSON.parse(r.value) as T);
  } catch {
    return err(`gh ${args.slice(0, 3).join(" ")}: output is not JSON`);
  }
}
