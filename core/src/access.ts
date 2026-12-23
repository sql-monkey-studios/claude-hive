// Access sync (spec module 17, #334; grill round 9 item 1): every project's collaborators follow the hive's
// membership, which is collaborator access on the config repo (spec section 4). The TM's daemon runs it at most every
// ACCESS_REFRESH_MS with an admin member's own gh login on that machine (no tokens are passed anywhere); it writes
// cache/<hive>.access.json and check P08 reads that file. Whatever it cannot do (no admin login, an unreadable list, a
// refused invite or removal) is a FAIL with the reason, which reaches the team as a FIRE.
//
// Rules, each a lesson from the live hive on 2026-12-07:
//  - a login with a pending invitation to the config repo is becoming a member: it is never removed from a project
//    (schans2 had project access but had not accepted the config repo's invite yet);
//  - a member who is not a direct collaborator and has no pending project invitation is invited with push access;
//  - a direct collaborator who is neither a member nor invited to the config repo is removed, and a pending project
//    invitation for such a login is withdrawn;
//  - the project's owner and the acting admin login are never touched;
//  - it fails closed: an empty member list, or one that names none of this machine's accounts, changes nothing.
import type { CheckResult } from "./checks/types.js";
import type { GhAs } from "./io/ghas.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { liveStale, type Live } from "./resolve.js";
import { err, ok, type Result } from "./result.js";
import type { HiveConfig } from "./shared/config.js";

export const ACCESS_REFRESH_MS = 10 * 60_000;
/** a sync result older than this is a FAIL on the TM's machine: the sync stopped running */
export const ACCESS_STALE_MS = 30 * 60_000;

export interface ProjectAccess {
  repo: string;
  ok: boolean;
  detail: string;
  /** the admin login the sync ran as; null when none could be used */
  actor: string | null;
  invited: string[];
  removed: string[];
  withdrawn: string[];
}

export interface AccessFile {
  version: 1;
  at: number;
  projects: ProjectAccess[];
}

export interface AccessPlan {
  invite: string[];
  remove: string[];
  /** project invitations to withdraw, by invitee login */
  withdraw: string[];
}

const lower = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase()));

/** what to change on one project so its collaborators equal the members. Pure; logins compare case-insensitively. */
export function planAccess(o: {
  members: string[];
  pendingMembers: string[];
  direct: string[];
  invited: string[];
  /** never touched: the project's owner and the login the sync acts as */
  untouchable: string[];
}): AccessPlan {
  const members = lower(o.members);
  const keep = lower([...o.members, ...o.pendingMembers]);
  const have = lower([...o.direct, ...o.invited]);
  const fixed = lower(o.untouchable);
  const uniq = (xs: string[]) => [...new Map(xs.map((x) => [x.toLowerCase(), x])).values()];
  return {
    invite: uniq(o.members.filter((m) => !have.has(m.toLowerCase()) && !fixed.has(m.toLowerCase()))),
    remove: uniq(o.direct.filter((d) => !keep.has(d.toLowerCase()) && !fixed.has(d.toLowerCase()))),
    withdraw: uniq(o.invited.filter((i) => !members.has(i.toLowerCase()) && !keep.has(i.toLowerCase()) && !fixed.has(i.toLowerCase()))),
  };
}

export const accessFile = (p: Paths, hive: string) => p.access(hive);

const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);

/** is it time to sync this hive again */
export function accessDue(io: Io, p: Paths, hive: string): boolean {
  const r = readAccess(io, p, hive);
  return !r.ok || io.now() - r.value.at >= ACCESS_REFRESH_MS || r.value.at > io.now();
}

/**
 * One sync of every project of a hive, as the first of `accounts` that is an admin of each project. `accounts` are this
 * machine's accounts serving the hive, the TM's first. Writes and returns the result.
 */
export async function syncAccess(io: Io, p: Paths, gh: GhAs, hive: string, config: HiveConfig, accounts: string[]): Promise<AccessFile> {
  const reader = accounts[0] ?? null;
  const fail = (repo: string, detail: string, actor: string | null = null): ProjectAccess => ({ repo, ok: false, detail, actor, invited: [], removed: [], withdrawn: [] });
  const projects: ProjectAccess[] = [];

  const members = await gh.api(reader, `repos/${hive}/collaborators`, "--paginate", "--jq", ".[].login");
  const pending = await gh.api(reader, `repos/${hive}/invitations`, "--paginate", "--jq", ".[] | .invitee.login // empty");
  let why: string | null = null;
  if (!members.ok) why = `cannot read the members of ${hive}: ${members.error}`;
  else if (!pending.ok) why = `cannot read the pending invitations of ${hive}: ${pending.error}`;
  else if (!lines(members.value).length) why = `${hive} lists no members, so nothing is changed`;
  else if (!accounts.some((a) => lower(lines(members.value)).has(a.toLowerCase())))
    why = `the member list of ${hive} names none of this machine's accounts (${accounts.join(", ")}), so nothing is changed`;

  for (const proj of config.projects) {
    if (why || !members.ok || !pending.ok) {
      projects.push(fail(proj.repo, why ?? "member list unreadable"));
      continue;
    }
    projects.push(await syncProject(gh, proj.repo, lines(members.value), lines(pending.value), accounts));
  }
  const file: AccessFile = { version: 1, at: io.now(), projects };
  writeJson(io, accessFile(p, hive), file);
  return file;
}

async function adminOf(gh: GhAs, repo: string, accounts: string[]): Promise<{ actor: string | null; problems: string[] }> {
  const problems: string[] = [];
  for (const a of accounts) {
    const r = await gh.api(a, `repos/${repo}`, "--jq", ".permissions.admin");
    if (r.ok && r.value.trim() === "true") return { actor: a, problems };
    problems.push(r.ok ? `${a} is not an admin` : `${a}: ${r.error}`);
  }
  return { actor: null, problems };
}

async function syncProject(gh: GhAs, repo: string, members: string[], pendingMembers: string[], accounts: string[]): Promise<ProjectAccess> {
  const fail = (detail: string, actor: string | null = null): ProjectAccess => ({ repo, ok: false, detail, actor, invited: [], removed: [], withdrawn: [] });
  const { actor, problems } = await adminOf(gh, repo, accounts);
  if (!actor) return fail(`no account on the TM's machine can manage ${repo}'s collaborators (${problems.join("; ") || "no accounts"}): an admin member must serve this hive on the TM's machine`);

  const direct = await gh.api(actor, `repos/${repo}/collaborators?affiliation=direct`, "--paginate", "--jq", ".[].login");
  if (!direct.ok) return fail(`cannot read ${repo}'s collaborators: ${direct.error}`, actor);
  const inv = await gh.api(actor, `repos/${repo}/invitations`, "--paginate", "--jq", '.[] | select(.invitee.login) | "\\(.id) \\(.invitee.login)"');
  if (!inv.ok) return fail(`cannot read ${repo}'s invitations: ${inv.error}`, actor);
  const invitations = lines(inv.value).map((l) => {
    const [id, login] = l.split(/\s+/);
    return { id: id ?? "", login: login ?? "" };
  });

  const plan = planAccess({
    members,
    pendingMembers,
    direct: lines(direct.value),
    invited: invitations.map((i) => i.login),
    untouchable: [repo.split("/")[0] ?? "", actor],
  });
  const errors: string[] = [];
  const done = { invited: [] as string[], removed: [] as string[], withdrawn: [] as string[] };
  for (const login of plan.invite) {
    const r = await gh.api(actor, "-X", "PUT", `repos/${repo}/collaborators/${login}`, "-f", "permission=push", "--silent");
    if (r.ok) done.invited.push(login);
    else errors.push(`could not invite ${login}: ${r.error}`);
  }
  for (const login of plan.remove) {
    const r = await gh.api(actor, "-X", "DELETE", `repos/${repo}/collaborators/${login}`, "--silent");
    if (r.ok) done.removed.push(login);
    else errors.push(`could not remove ${login}: ${r.error}`);
  }
  for (const login of plan.withdraw) {
    const id = invitations.find((i) => i.login.toLowerCase() === login.toLowerCase())?.id;
    const r = id ? await gh.api(actor, "-X", "DELETE", `repos/${repo}/invitations/${id}`, "--silent") : err("no invitation id");
    if (r.ok) done.withdrawn.push(login);
    else errors.push(`could not withdraw ${login}'s invitation: ${r.error}`);
  }
  const changes = [
    done.invited.length ? `invited ${done.invited.join(", ")}` : "",
    done.removed.length ? `removed ${done.removed.join(", ")}` : "",
    done.withdrawn.length ? `withdrew the invitation of ${done.withdrawn.join(", ")}` : "",
  ].filter(Boolean);
  if (errors.length) return { repo, ok: false, actor, ...done, detail: [...errors, ...changes].join("; ") };
  return { repo, ok: true, actor, ...done, detail: `collaborators match ${members.length} members (as ${actor})${changes.length ? `; ${changes.join("; ")}` : ""}` };
}

export function readAccess(io: Io, p: Paths, hive: string): Result<AccessFile> {
  const f = accessFile(p, hive);
  if (!io.exists(f)) return err(`no access sync yet (${f})`);
  const r = readJson<AccessFile>(io, f);
  if (!r.ok) return r;
  const v = r.value;
  if (typeof v !== "object" || v === null || v.version !== 1 || typeof v.at !== "number" || !Array.isArray(v.projects))
    return err(`${f}: not an access sync file`);
  return ok(v);
}

/** P08 for one project: pure, over the hub's live state and the last sync this machine wrote */
export function accessCheck(o: { hive: string; repo: string; machineId: string | null; live: Live | null; access: Result<AccessFile>; now: number }): CheckResult {
  const scope = `project:${o.hive}:${o.repo}`;
  const r = (status: CheckResult["status"], detail: string): CheckResult => ({ id: "P08", scope, status, detail });
  if (!o.live) return r("UNKNOWN", "no live state from the hub, so no TM is known to sync access");
  if (liveStale(o.live, o.now)) return r("UNKNOWN", "the hub's live state is old, so no machine here syncs access on it");
  const tm = o.live.tm;
  if (!tm) return r("FAIL", "the hub has no TM for this hive, so nobody syncs project access");
  if (tm.machineId !== o.machineId) return r("PASS", `synced on ${tm.login}'s machine`);
  if (!o.access.ok) return r("UNKNOWN", o.access.error);
  const age = o.now - o.access.value.at;
  if (age >= ACCESS_STALE_MS) return r("FAIL", `the last access sync is ${Math.round(age / 60_000)} min old`);
  const x = o.access.value.projects.find((q) => q.repo.toLowerCase() === o.repo.toLowerCase());
  if (!x) return r("UNKNOWN", `the last access sync did not cover ${o.repo}`);
  return r(x.ok ? "PASS" : "FAIL", x.detail);
}
