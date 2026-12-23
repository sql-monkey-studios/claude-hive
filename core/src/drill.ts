// The weekly recovery drill (spec module 20, grill round 7 item 3, #337). Once a week, on ONE machine, the core breaks
// one thing on purpose and checks that the core heals it (or raises a FIRE) in time. A drill that fails files a
// high-priority issue in claude-hive. It reuses what the core already has: the supervisor restarts a killed child,
// reconcile re-clones a missing checkout, the hub link reconnects, and fires.json says what was raised.
//
// Which machine: the one the hub elected TM for a hive (live.tm.machineId), so exactly one machine per hive and no new
// election. It must have been TM for 6 h, so a flapping election cannot start drills on several machines.
// Which fault: rotates with the week number through kill a child, delete a project checkout, block the hub connection;
// a fault that is not safe right now is skipped for the next one.
// Safety (every one is a precondition, checked at the start of a drill and never assumed):
//   - no session pass is running on this machine (nobody is mid-ticket), checked at the start AND at every tick while a drill
//     runs (a pass that starts mid-drill calls the drill off: interrupted, neither pass nor fail), the previous tick was
//     healthy, no FIRE is open;
//   - the hive is not paused: not when every account this machine runs for it is paused (hub live state or config), and a
//     paused project's checkout is never moved aside (hub live state or config);
//   - a child is only killed when its pid is verified to be that child (a stale pid file must not kill a stranger) and it
//     is far from the crash-loop limit;
//   - a checkout is not deleted but moved aside (`<dir>.drill-aside`), and only when it provably holds nothing: clean
//     with ignored files too, no stash, nothing unpushed on any branch, at the remote head, no linked worktree (agents'
//     worktrees live under work/ and hang off this checkout), `origin` is the project, and gh can reach the repo. The
//     aside is removed once the core has re-cloned, or moved back if it has not;
//   - the hub connection is blocked for 30 s only, well under the hub's 3-tick stale limit;
//   - the drill is a state machine in cache/drill.json, written BEFORE anything is broken: one drill at a time, the
//     last drill time survives restarts, and a drill that finds the daemon was not ticking is called off, not failed.
// Turned off by `"drill": false` in hive.json (hub: settings).
import { join } from "node:path";
import type { CheckResult } from "./checks/types.js";
import type { TickStatus } from "./daemon.js";
import type { GhAs } from "./io/ghas.js";
import { checkoutState, git, gitLine } from "./io/git.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import { readFires, RAISE_AFTER_MS } from "./notify.js";
import type { Paths } from "./paths.js";
import type { Live } from "./resolve.js";
import type { HiveConfig, MachineConfig } from "./shared/config.js";
import { REPO_RE } from "./shared/config.js";
import { readChildren } from "./supervise.js";
import { errorText, type Result } from "./result.js";

/** the daemon's tick (daemon.ts TICK_MS; a test keeps them equal: daemon.ts imports this file) */
export const DRILL_TICK_MS = 60_000;
export const WEEK_MS = 7 * 24 * 3600_000;
/** a machine must have been the hive's TM this long before it may start a drill */
export const TM_STABLE_MS = 6 * 3600_000;
/** when no fault was safe, look again after this */
export const RETRY_AFTER_MS = 15 * 60_000;
/** a drill called off because the daemon was not ticking is tried again after a day */
export const INTERRUPTED_RETRY_MS = 24 * 3600_000;
export const HUB_BLOCK_MS = 30_000;
/** a child restarts on the tick after the kill; allow for slow ticks */
export const CHILD_HEAL_MS = 4 * DRILL_TICK_MS;
export const HUB_HEAL_MS = 4 * DRILL_TICK_MS;
/** a re-clone is slower */
export const CHECKOUT_HEAL_MS = 8 * DRILL_TICK_MS;
/** how far past its expected heal time the drill waits for a FIRE before it calls the drill failed */
export const FIRE_WAIT_MS = RAISE_AFTER_MS + 2 * DRILL_TICK_MS;
/** no drill for this long on the elected machine is itself a FAIL (D07) */
export const OVERDUE_MS = 2 * WEEK_MS;
export const ISSUE_RETRY_MS = 10 * 60_000;
export const ISSUE_REPO = "sql-monkey-studios/claude-hive";
/** a child started this often lately is not killed: a restart must stay far from the crash-loop limit */
export const MAX_STARTS_TO_KILL = 2;
/** checks that must all be passing before a drill starts: the plumbing the drill exercises */
const PLUMBING = new Set(["D00", "D01", "D02", "D03", "D06", "H02", "M02", "M06", "P01"]);

export type FaultKind = "child" | "checkout" | "hub";
const KINDS: FaultKind[] = ["child", "checkout", "hub"];
const KIND_TEXT: Record<FaultKind, string> = { child: "kill a child process", checkout: "delete a project checkout", hub: "block the hub connection" };

export interface Active {
  kind: FaultKind;
  hive: string;
  /** child id, project repo or "hub" */
  target: string;
  oldPid?: number;
  brokeAt: number;
  healBy: number;
  fireBy: number;
}

export interface Outcome {
  at: number;
  kind: FaultKind;
  hive: string;
  target: string;
  result: "pass" | "fail" | "interrupted";
  detail: string;
  /** the issue (or the comment on the open one) a failure produced */
  issue?: string;
}

interface PendingIssue {
  title: string;
  body: string;
  login: string | null;
  nextTryAt: number;
  attempts: number;
  lastError: string | null;
}

export interface DrillState {
  version: 1;
  /** when this machine first ran the drill code: the first drill is due a week after */
  firstSeenAt: number;
  /** when the last drill began; written before anything is broken */
  lastRunAt: number | null;
  last: Outcome | null;
  active: Active | null;
  pendingIssue: PendingIssue | null;
  /** when to look for a safe fault again, and why none was */
  retryAt: number | null;
  skipWhy: string | null;
}

export interface DrillDeps {
  gh: GhAs;
  /** a session pass is running on this machine (cli.ts passesRunning) */
  passesRunning(): boolean;
  /** the hub link's fault hooks (hublink.ts); absent in tests that do not cover the hub fault */
  hub?: { block(ms: number): void; unblock(): void; healthy(): boolean };
  issueRepo?: string;
}

export interface DrillInput {
  machine: MachineConfig;
  configs: Map<string, Result<HiveConfig>>;
  live: Map<string, Live | null>;
}

export interface DrillReport {
  actions: string[];
  results: CheckResult[];
}

/** the folder a project's checkout is moved to while the drill has it "deleted"; one fixed name, so it can be found again */
export const asideOf = (p: Paths, hive: string, repo: string) => `${p.project(hive, repo)}.drill-aside`;

const fresh = (now: number): DrillState => ({ version: 1, firstSeenAt: now, lastRunAt: null, last: null, active: null, pendingIssue: null, retryAt: null, skipWhy: null });

export function readDrill(io: Io, p: Paths): DrillState | null {
  const r = readJson<DrillState>(io, p.drill);
  return r.ok && r.value && r.value.version === 1 && typeof r.value.firstSeenAt === "number" ? r.value : null;
}

function logLine(io: Io, p: Paths, line: string): void {
  const f = join(p.logs, "drill.log");
  const prev = io.exists(f) ? io.readFile(f) : { ok: true as const, value: "" };
  if (prev.ok) io.writeFile(f, prev.value + `${new Date(io.now()).toISOString()} ${line}\n`);
}

/** every account this machine runs for the hive is paused (hub live state or config): the hive is paused here (none serving it counts as paused) */
export function hivePaused(inp: DrillInput, id: string, cfg: HiveConfig, l: Live): boolean {
  const paused = new Set((l.pausedNow?.accounts ?? []).map((x) => x.toLowerCase()));
  const serving = inp.machine.accounts.filter((a) => a.hives.includes(id));
  return serving.every((a) => paused.has(a.login.toLowerCase()) || cfg.accounts[a.login]?.paused === true);
}

/** the hive's projects that are paused (config entry or hub live state): their checkouts are never moved aside */
function pausedProjects(cfg: HiveConfig, l: Live): string[] {
  const hub = (l.pausedNow?.projects ?? []).map((x) => x.toLowerCase());
  return cfg.projects.filter((pr) => pr.paused || hub.includes(pr.repo.toLowerCase())).map((pr) => pr.repo);
}

/** the hive this machine drills for, if any: it is the hive's TM machine, on fresh live state, with the drill not turned off and the hive not paused */
export function electedHive(io: Io, inp: DrillInput): { hive: string; cfg: HiveConfig; login: string | null; pausedProjects: string[] } | null {
  const now = io.now();
  for (const [id, c] of inp.configs) {
    if (!c.ok || c.value.settings.drill === false) continue;
    const l = inp.live.get(id);
    if (!l || !l.tm || l.tm.machineId !== inp.machine.machineId) continue;
    if (now - l.receivedAt > 3 * DRILL_TICK_MS || now - l.tm.since < TM_STABLE_MS) continue;
    if (hivePaused(inp, id, c.value, l)) continue;
    const mine = inp.machine.accounts.find((a) => a.login.toLowerCase() === l.tm!.login.toLowerCase());
    return { hive: id, cfg: c.value, login: mine ? mine.login : null, pausedProjects: pausedProjects(c.value, l) };
  }
  return null;
}

interface Chosen {
  active: Omit<Active, "brokeAt" | "healBy" | "fireBy">;
  /** the kind's heal window */
  healMs: number;
  describe: string;
}

function weekOf(now: number) {
  return Math.floor(now / WEEK_MS);
}

/** the order faults are tried in this week */
export function kindOrder(now: number): FaultKind[] {
  const w = weekOf(now) % KINDS.length;
  return [...KINDS.slice(w), ...KINDS.slice(0, w)];
}

async function childCandidate(io: Io, p: Paths, hive: string): Promise<Result<Chosen> | null> {
  const procs = await io.processes();
  if (!procs.ok) return { ok: false, error: `cannot list processes: ${procs.error}` };
  const found = readChildren(io, p)
    .filter((c) => c.spec?.hive === hive && c.pid !== null && !c.crashLoop && c.starts.length <= MAX_STARTS_TO_KILL && io.alive(c.pid))
    .filter((c) => {
      // the pid file may be stale and the pid reused: only a process whose command line is this child's may be killed
      const proc = procs.value.find((x) => x.pid === c.pid);
      return !!proc && c.spec!.args.length > 0 && c.spec!.args.every((a) => proc.command.includes(a));
    })
    .sort((a, b) => Number(b.kind === "session") - Number(a.kind === "session") || a.id.localeCompare(b.id));
  if (!found.length) return null;
  const c = found[Math.floor(weekOf(io.now()) / KINDS.length) % found.length]!;
  return { ok: true, value: { active: { kind: "child", hive, target: c.id, oldPid: c.pid! }, healMs: CHILD_HEAL_MS, describe: `killed child ${c.id} (pid ${c.pid})` } };
}

/** why this checkout may not be deleted, or null when it holds nothing the core cannot get back */
export async function checkoutUnsafe(io: Io, p: Paths, hive: string, repo: string): Promise<string | null> {
  if (!REPO_RE.test(repo)) return `${repo} is not owner/name`;
  const dir = p.project(hive, repo);
  const aside = asideOf(p, hive, repo);
  if (io.readLink(dir).ok) return "the checkout is a link";
  if (!io.exists(join(dir, ".git", "HEAD"))) return "not a plain git checkout (no .git/HEAD)";
  if (io.exists(aside)) return `${aside} is left over from an earlier drill`;
  const works = io.list(join(p.hive(hive), "work"));
  if (works.ok) for (const a of works.value) if (io.exists(p.work(hive, a, repo))) return `${a} has a worktree for it under work/`;
  const wt = await git(io, dir, "worktree", "list", "--porcelain");
  if (!wt.ok) return wt.error;
  if (wt.value.split("\n").filter((l) => l.startsWith("worktree ")).length !== 1) return "a linked worktree hangs off this checkout";
  const st = await checkoutState(io, dir);
  if (!st.ok) return st.error;
  if (st.value.branch !== st.value.defaultBranch) return `on ${st.value.branch || "a detached head"}, not ${st.value.defaultBranch}`;
  if (st.value.head !== st.value.remoteHead) return "not at the remote head";
  const dirty = await git(io, dir, "status", "--porcelain", "--ignored");
  if (!dirty.ok) return dirty.error;
  if (dirty.value.trim()) return "has uncommitted, untracked or ignored files";
  const stash = await git(io, dir, "stash", "list");
  if (!stash.ok) return stash.error;
  if (stash.value.trim()) return "has a stash";
  const ahead = await git(io, dir, "log", "--branches", "--not", "--remotes", "--oneline", "-n", "1");
  if (!ahead.ok) return ahead.error;
  if (ahead.value.trim()) return "has commits that are on no remote";
  const origin = await gitLine(io, dir, "remote", "get-url", "origin");
  if (!origin.ok) return origin.error;
  if (!origin.value.toLowerCase().replace(/\.git$/, "").endsWith(`/${repo.toLowerCase()}`) && !origin.value.toLowerCase().endsWith(`:${repo.toLowerCase()}`)) return `origin is ${origin.value}, not ${repo}`;
  const reach = await io.run("gh", ["repo", "view", repo, "--json", "name"]);
  if (!reach.ok || reach.value.code !== 0) return "gh cannot reach the repo, so the core could not clone it again";
  return null;
}

async function checkoutCandidate(io: Io, p: Paths, hive: string, cfg: HiveConfig, paused: string[]): Promise<Result<Chosen> | null> {
  const safe: string[] = [];
  const why: string[] = [];
  for (const proj of cfg.projects) {
    if (proj.paused || paused.includes(proj.repo)) {
      why.push(`${proj.repo}: paused`);
      continue;
    }
    const u = await checkoutUnsafe(io, p, hive, proj.repo);
    if (u === null) safe.push(proj.repo);
    else why.push(`${proj.repo}: ${u}`);
  }
  if (!safe.length) return { ok: false, error: why.join("; ") || "no projects" };
  const repo = safe[Math.floor(weekOf(io.now()) / KINDS.length) % safe.length]!;
  return { ok: true, value: { active: { kind: "checkout", hive, target: repo }, healMs: CHECKOUT_HEAL_MS, describe: `moved the checkout of ${repo} aside` } };
}

async function choose(io: Io, p: Paths, deps: DrillDeps, el: { hive: string; cfg: HiveConfig; pausedProjects: string[] }): Promise<{ chosen: Chosen | null; why: string[] }> {
  const why: string[] = [];
  for (const kind of kindOrder(io.now())) {
    let r: Result<Chosen> | null = null;
    if (kind === "child") r = await childCandidate(io, p, el.hive);
    else if (kind === "checkout") r = await checkoutCandidate(io, p, el.hive, el.cfg, el.pausedProjects);
    else r = deps.hub && deps.hub.healthy() ? { ok: true, value: { active: { kind: "hub", hive: el.hive, target: "hub" }, healMs: HUB_HEAL_MS, describe: `blocked the hub connection for ${HUB_BLOCK_MS / 1000} s` } } : { ok: false, error: "the hub link is not healthy" };
    if (r === null) why.push(`${KIND_TEXT[kind]}: no child is safe to kill`);
    else if (!r.ok) why.push(`${KIND_TEXT[kind]}: ${r.error}`);
    else return { chosen: r.value, why };
  }
  return { chosen: null, why };
}

/** the machine looks healthy and idle, so a break would show only the drill's own effect */
function idleAndHealthy(io: Io, p: Paths, deps: DrillDeps): string | null {
  const now = io.now();
  if (deps.passesRunning()) return "a session pass is running";
  const prev = readJson<TickStatus>(io, p.status);
  if (!prev.ok || !prev.value || !Array.isArray(prev.value.results)) return "no tick status yet";
  if (now - prev.value.at > 3 * DRILL_TICK_MS) return "the last tick is old";
  const bad = prev.value.results.filter((r) => r.status !== "PASS" && PLUMBING.has(r.id));
  if (bad.length) return `not healthy: ${bad.map((r) => `${r.id} ${r.scope}`).join(", ")}`;
  const open = Object.values(readFires(io, p).open).filter((f) => f.raisedAt !== null);
  if (open.length) return `a FIRE is open: ${open[0]!.key}`;
  return null;
}

async function breakIt(io: Io, p: Paths, deps: DrillDeps, c: Chosen): Promise<Result<void>> {
  const a = c.active;
  if (a.kind === "child") {
    // with whatever it started (#636), so a drilled session child leaves no pass behind
    return io.killTree(a.oldPid!);
  }
  if (a.kind === "hub") {
    deps.hub!.block(HUB_BLOCK_MS);
    return { ok: true, value: undefined };
  }
  return io.rename(p.project(a.hive, a.target), asideOf(p, a.hive, a.target));
}

async function healed(io: Io, p: Paths, deps: DrillDeps, a: Active): Promise<boolean> {
  if (a.kind === "child") {
    const rec = readChildren(io, p).find((c) => c.id === a.target);
    return !!rec && rec.pid !== null && rec.pid !== a.oldPid && io.alive(rec.pid);
  }
  if (a.kind === "hub") return !!deps.hub && deps.hub.healthy();
  const dir = p.project(a.hive, a.target);
  if (!io.exists(join(dir, ".git", "HEAD"))) return false;
  const s = await checkoutState(io, dir);
  return s.ok && s.value.branch === s.value.defaultBranch && s.value.clean;
}

/** the machine itself raised a FIRE about this fault */
function fireRaised(io: Io, p: Paths, a: Active): boolean {
  return Object.values(readFires(io, p).open).some((f) => {
    if (f.raisedAt === null) return false;
    if (a.kind === "hub") return f.key === "H02|hub";
    if (a.kind === "checkout") return f.scope === `project:${a.hive}:${a.target}`;
    return f.scope === `child:${a.target}` || f.text.includes(a.target);
  });
}

/** put back whatever the drill moved; the removal is of a path rebuilt from the hive and repo, never read from the state file */
function cleanup(io: Io, p: Paths, deps: DrillDeps, a: Active): string {
  if (a.kind === "hub") {
    deps.hub?.unblock();
    return "";
  }
  if (a.kind !== "checkout") return "";
  const dir = p.project(a.hive, a.target);
  const aside = asideOf(p, a.hive, a.target);
  if (!io.exists(aside)) return "";
  if (io.exists(join(dir, ".git", "HEAD"))) {
    const r = io.remove(aside);
    return r.ok ? "" : `; could not remove ${aside}: ${r.error}`;
  }
  if (!io.exists(dir)) {
    const r = io.rename(aside, dir);
    return r.ok ? `; the checkout was put back from ${aside}` : `; could not put ${aside} back: ${r.error}`;
  }
  return `; ${dir} is not a checkout and the old one is still at ${aside}`;
}

function issueText(o: Outcome, machineId: string, release: string): { title: string; body: string } {
  return {
    title: `Recovery drill failed: ${KIND_TEXT[o.kind]}`,
    body: [
      `The weekly recovery drill (spec module 20, #337) broke one thing and the core neither healed it nor raised a FIRE in time.`,
      ``,
      `- drill: ${KIND_TEXT[o.kind]} (${o.target})`,
      `- hive: ${o.hive}`,
      `- machine: ${machineId}, release ${release}`,
      `- when: ${new Date(o.at).toISOString()}`,
      `- what happened: ${o.detail}`,
      ``,
      `Find out why the self-heal did not work (supervise.ts restarts a killed child, reconcile.ts clones a missing checkout, hublink.ts reconnects) and fix that, not the drill. \`~/.claude-hive/logs/drill.log\` and \`~/.claude-hive/cache/drill.json\` on that machine have the detail.`,
      ``,
      `Filed by the core's drill (core/src/drill.ts); a failure of the same kind while this is open adds a comment here instead of a new issue.`,
    ].join("\n"),
  };
}

/** file the issue, or comment on the open one; a gh error is returned so it can be retried */
export async function fileIssue(deps: DrillDeps, pi: PendingIssue): Promise<Result<string>> {
  const repo = deps.issueRepo ?? ISSUE_REPO;
  const list = await deps.gh.run(pi.login, ["issue", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", "number,title,url"]);
  if (!list.ok) return { ok: false, error: `listing issues: ${list.error}` };
  let open: { number: number; title: string; url: string }[];
  try {
    open = JSON.parse(list.value) as typeof open;
  } catch {
    return { ok: false, error: "listing issues: not JSON" };
  }
  const dup = open.find((i) => i.title === pi.title);
  if (dup) {
    const c = await deps.gh.run(pi.login, ["issue", "comment", String(dup.number), "-R", repo, "--body", `The drill failed again.\n\n${pi.body}`]);
    return c.ok ? { ok: true, value: dup.url } : { ok: false, error: `commenting on #${dup.number}: ${c.error}` };
  }
  const labels = await deps.gh.run(pi.login, ["label", "list", "-R", repo, "--limit", "200", "--json", "name", "--jq", ".[].name"]);
  const have = labels.ok ? labels.value.split("\n").map((s) => s.trim()) : [];
  const label = ["high", "p1"].find((l) => have.includes(l));
  const made = await deps.gh.run(pi.login, ["issue", "create", "-R", repo, "--title", pi.title, "--body", pi.body, ...(label ? ["--label", label] : [])]);
  return made.ok ? { ok: true, value: made.value.trim().split("\n").pop() ?? "" } : { ok: false, error: `creating the issue: ${made.error}` };
}

export async function drillStep(io: Io, p: Paths, deps: DrillDeps, inp: DrillInput, release = "unknown"): Promise<DrillReport> {
  const now = io.now();
  const rep: DrillReport = { actions: [], results: [] };
  const d07 = (status: CheckResult["status"], detail: string) => rep.results.push({ id: "D07", scope: "machine", status, detail });
  let st = readDrill(io, p);
  if (!st) {
    // first run, or a state file that cannot be read: never drill straight away, so a broken file cannot make a loop
    st = fresh(now);
    if (io.exists(p.drill)) rep.actions.push("drill: state file unreadable; starting a new one");
  }
  const el = electedHive(io, inp);
  const hiveOf = (id: string) => inp.configs.get(id);
  let dirty = !readDrill(io, p);

  // 1. a drill in progress runs to its end whatever else changes (except being turned off or the daemon not ticking)
  if (st.active) {
    const a = st.active;
    const cfg = hiveOf(a.hive);
    const off = !cfg?.ok || cfg.value.settings.drill === false;
    const prev = readJson<TickStatus>(io, p.status);
    const gap = !prev.ok || !prev.value || now - prev.value.at > 5 * DRILL_TICK_MS;
    const base = { at: now, kind: a.kind, hive: a.hive, target: a.target };
    let outcome: Outcome | null = null;
    if (off || gap) {
      outcome = { ...base, result: "interrupted", detail: off ? "the drill was turned off" : "the daemon was not ticking, so the drill proves nothing" };
    } else if (deps.passesRunning()) {
      // a session pass started while the fault is in place: it may have used the moved checkout or the killed child, so
      // this is neither a pass nor a fail; the fault is put back and the drill is retried tomorrow
      outcome = { ...base, result: "interrupted", detail: "a session pass started during the drill, so it was called off" };
    } else {
      const ok = await healed(io, p, deps, a);
      if (ok && now <= a.healBy) outcome = { ...base, result: "pass", detail: `healed in ${Math.round((now - a.brokeAt) / 1000)} s` };
      else if (ok && fireRaised(io, p, a)) outcome = { ...base, result: "pass", detail: `healed late (${Math.round((now - a.brokeAt) / 1000)} s) but a FIRE was raised` };
      else if (ok) outcome = { ...base, result: "fail", detail: `healed too slowly: ${Math.round((now - a.brokeAt) / 1000)} s, expected within ${Math.round((a.healBy - a.brokeAt) / 1000)} s, and no FIRE was raised` };
      else if (now > a.healBy && fireRaised(io, p, a)) outcome = { ...base, result: "pass", detail: "not healed, but a FIRE was raised for it, which is the other accepted outcome" };
      else if (now > a.fireBy) outcome = { ...base, result: "fail", detail: `not healed ${Math.round((now - a.brokeAt) / 1000)} s after it was broken (expected within ${Math.round((a.healBy - a.brokeAt) / 1000)} s) and no FIRE was raised` };
    }
    if (outcome) {
      const extra = cleanup(io, p, deps, a);
      outcome.detail += extra;
      st.active = null;
      st.last = outcome;
      if (outcome.result === "interrupted") st.lastRunAt = now - (WEEK_MS - INTERRUPTED_RETRY_MS);
      if (outcome.result === "fail") {
        const t = issueText(outcome, inp.machine.machineId, release);
        st.pendingIssue = { ...t, login: el?.login ?? inp.machine.accounts[0]?.login ?? null, nextTryAt: now, attempts: 0, lastError: null };
      }
      logLine(io, p, `${outcome.result.toUpperCase()} ${KIND_TEXT[a.kind]} ${a.target} (${a.hive}): ${outcome.detail}`);
      rep.actions.push(`drill ${outcome.result}: ${KIND_TEXT[a.kind]} ${a.target}`);
      dirty = true;
    }
  }

  // 2. a failed drill's issue, retried until it is filed
  if (st.pendingIssue && now >= st.pendingIssue.nextTryAt) {
    const pi = st.pendingIssue;
    const r = await fileIssue(deps, pi);
    pi.attempts++;
    if (r.ok) {
      if (st.last) st.last.issue = r.value;
      st.pendingIssue = null;
      logLine(io, p, `issue filed: ${r.value}`);
      rep.actions.push(`drill: failure filed as ${r.value}`);
    } else {
      pi.lastError = r.error;
      pi.nextTryAt = now + ISSUE_RETRY_MS;
    }
    dirty = true;
  }

  // 3. a drill's leftover from a lost state file: a healthy checkout makes the aside redundant, a missing one needs it back
  if (!st.active) {
    for (const [id, c] of inp.configs) {
      if (!c.ok) continue;
      for (const proj of c.value.projects) {
        const aside = asideOf(p, id, proj.repo);
        if (!REPO_RE.test(proj.repo) || !io.exists(aside)) continue;
        const note = cleanup(io, p, deps, { kind: "checkout", hive: id, target: proj.repo, brokeAt: now, healBy: now, fireBy: now });
        rep.actions.push(`drill: cleaned up ${aside}${note}`);
      }
    }
  }

  // 4. start one
  if (!st.active && el) {
    const base = st.lastRunAt ?? st.firstSeenAt;
    if (now - base >= WEEK_MS && (st.retryAt === null || now >= st.retryAt)) {
      // electedHive already skips a paused hive; this gate refuses one too, so no caller can start a drill on it
      const busy = hivePaused(inp, el.hive, el.cfg, inp.live.get(el.hive)!) ? "the hive is paused on this machine" : idleAndHealthy(io, p, deps);
      if (busy) {
        st.skipWhy = busy;
        st.retryAt = now + DRILL_TICK_MS;
        dirty = true;
      } else {
        const { chosen, why } = await choose(io, p, deps, el);
        if (!chosen) {
          st.skipWhy = why.join("; ");
          st.retryAt = now + RETRY_AFTER_MS;
          dirty = true;
        } else {
          const healBy = now + chosen.healMs;
          st.active = { ...chosen.active, brokeAt: now, healBy, fireBy: healBy + FIRE_WAIT_MS };
          st.lastRunAt = now;
          st.retryAt = null;
          st.skipWhy = null;
          // durable BEFORE the break: a crash or restart from here on finds the drill and finishes it, never starts another
          const w = writeJson(io, p.drill, st);
          if (!w.ok) {
            d07("FAIL", `the drill did not start: cannot write ${p.drill}: ${w.error}`);
            return rep;
          }
          dirty = false;
          let b: Result<void>;
          try {
            b = await breakIt(io, p, deps, chosen);
          } catch (e) {
            b = { ok: false, error: errorText(e) };
          }
          if (b.ok) {
            rep.actions.push(`drill: ${chosen.describe}; it must heal within ${Math.round(chosen.healMs / 1000)} s`);
            logLine(io, p, `START ${chosen.describe} (${el.hive})`);
          } else {
            const a = st.active;
            st.active = null;
            st.lastRunAt = now - (WEEK_MS - INTERRUPTED_RETRY_MS);
            st.last = { at: now, kind: a.kind, hive: a.hive, target: a.target, result: "interrupted", detail: `the drill could not break it: ${b.error}${cleanup(io, p, deps, a)}` };
            d07("FAIL", st.last.detail);
            logLine(io, p, `ERROR ${st.last.detail}`);
            dirty = true;
          }
          dirty = true;
        }
      }
    }
  }

  if (dirty) {
    const w = writeJson(io, p.drill, st);
    if (!w.ok) d07("FAIL", `cannot write ${p.drill}: ${w.error}`);
  }

  // 5. the drill's own check, on the machine that drills (or has a drill, or an unfiled failure)
  if (st.pendingIssue) d07("FAIL", `a drill failed (${st.last?.detail ?? ""}) and its issue is not filed yet: ${st.pendingIssue.lastError ?? "waiting to retry"}`);
  else if (st.active) d07("PASS", `drill running: ${KIND_TEXT[st.active.kind]} ${st.active.target}`);
  else if (el) {
    const base = st.lastRunAt ?? st.firstSeenAt;
    if (now - base > OVERDUE_MS) d07("FAIL", `no recovery drill has run for ${Math.floor((now - base) / 86_400_000)} days${st.skipWhy ? `: ${st.skipWhy}` : ""}`);
    else d07("PASS", st.lastRunAt ? `last drill ${new Date(st.lastRunAt).toISOString().slice(0, 10)}${st.last ? `: ${st.last.result}` : ""}` : "first drill due a week after install");
  }
  return rep;
}
