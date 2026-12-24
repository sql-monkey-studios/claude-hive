// Desired state for this machine (spec module 3). Pure: config in, desired state out. The same inputs give the same
// answer on every machine, so every project of every hive gets identical treatment (spec section 1.2).
import type { HiveConfig, MachineConfig } from "./shared/config.js";
import type { Paths } from "./paths.js";
import type { Result } from "./result.js";

/** what the hub last said about a hive (spec section 5, `live`); null before the hub protocol exists or when unreachable */
export interface Live {
  tm: { login: string; machineId: string; since: number } | null;
  receivedAt: number;
  /** which account runs on which machine (accepted claims of accounts reported live); absent in an old cache */
  assignments?: { login: string; machineId: string }[];
  pausedNow?: { projects: string[]; accounts: string[] } | null;
  upgradeTarget?: string | null;
  /** why the hub could not read the hive's config; the rest is its last good state */
  error?: string | null;
  /** every account's last reported usage, by login (see LiveHive.usage) */
  usage?: Record<string, import("./shared/protocol.js").UsageSnapshot>;
  /** the logins whose gh token lacks the `workflow` scope (see LiveHive.noWorkflowScope) */
  noWorkflowScope?: string[];
}

/**
 * how old the hub's last live state may be and still make this machine the triagemaster's. The hub sends one a tick, so a
 * missed one or a hub restart fits inside it; and it is as long as the hub waits before it gives a silent machine's role to
 * another (hub STALE_TICKS), so two machines overlap by about a tick at most
 */
export const TM_FRESH_MS = 3 * 60_000;

/**
 * whether the hub's live state is too old to act on as the triagemaster's machine: the hub unreachable, or a cache from before
 * a restart. One dated well ahead of this clock (the clock was set back) is no newer for it
 */
export const liveStale = (live: Live, now: number): boolean => Math.abs(now - live.receivedAt) > TM_FRESH_MS;

/**
 * the triagemaster the hub names while this machine is still hearing from it. An old live state names nobody: the hub may have
 * elected another machine since, and a machine never stays the triagemaster's on its own say-so (#679)
 */
export function currentTm(live: Live | null | undefined, now: number): Live["tm"] {
  return live && !liveStale(live, now) ? live.tm : null;
}

const names = (tm: Live["tm"] | undefined, login: string): boolean => tm?.login.toLowerCase() === login.toLowerCase();

/** whether the hub, heard from lately, names `login` the triagemaster: what a session, its prompt and its messages go by (#683) */
export const isCurrentTm = (live: Live | null | undefined, login: string, now: number): boolean => names(currentTm(live, now), login);

/**
 * the last live state named `login` the triagemaster, and it is old: the hub may have named another since, or may not have.
 * Such a session starts nothing until the hub is heard again, so an outage never starts a developer pass that the hub's
 * return would only end again (#683)
 */
export const cutOffTm = (live: Live, login: string, now: number): boolean => liveStale(live, now) && names(live.tm, login);

export interface ChildSpec {
  /** stable across ticks: the supervisor matches running children to desired ones by id */
  id: string;
  kind: string;
  hive: string;
  account?: string;
  project?: string;
  cmd: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface LauncherContext {
  machine: MachineConfig;
  hive: HiveConfig;
  live: Live | null;
  /** epoch ms, to judge how old `live` is */
  now: number;
  paths: Paths;
  /** the accounts on this machine that serve this hive */
  accounts: string[];
}

/** a module that runs children (merger, session runner, …) registers one of these */
export type Launcher = (ctx: LauncherContext) => ChildSpec[];

export interface DesiredHive {
  id: string;
  /** false when its config could not be loaded: nothing is started or changed for it, and H03 FAILs */
  configOk: boolean;
  accounts: string[];
  checkouts: { repo: string; dir: string }[];
}

export interface Desired {
  hives: DesiredHive[];
  children: ChildSpec[];
}

/**
 * The hives this machine serves, with the accounts that serve each. Multi-hive scheduling is not switched on yet
 * (grill round 9 item 2): an account serves only the first hive in its list, and check A06 FAILs on the rest.
 */
export function servedHives(machine: MachineConfig): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const a of machine.accounts) {
    const first = a.hives[0];
    if (!first) continue;
    m.set(first, [...(m.get(first) ?? []), a.login]);
  }
  return m;
}

export function resolve(
  machine: MachineConfig,
  hives: Map<string, Result<HiveConfig>>,
  live: Map<string, Live | null>,
  launchers: Launcher[],
  paths: Paths,
  now: number,
): Desired {
  const desired: Desired = { hives: [], children: [] };
  for (const [id, accounts] of servedHives(machine)) {
    const cfg = hives.get(id);
    if (!cfg || !cfg.ok) {
      desired.hives.push({ id, configOk: false, accounts, checkouts: [] });
      continue;
    }
    desired.hives.push({
      id,
      configOk: true,
      accounts,
      // paused projects keep their checkout: pausing stops work, not the machine's copy
      checkouts: cfg.value.projects.map((p) => ({ repo: p.repo, dir: paths.project(id, p.repo) })),
    });
    const ctx: LauncherContext = { machine, hive: cfg.value, live: live.get(id) ?? null, now, paths, accounts };
    for (const l of launchers) desired.children.push(...l(ctx));
  }
  const seen = new Set<string>();
  desired.children = desired.children.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
  return desired;
}
