// Releases and upgrades (spec section 10, #335). A release is a claude-hive tag installed into
// ~/.claude-hive/releases/<tag>/ and built there. The boot entry starts ~/.claude-hive/current/core/dist/cli.js, and
// `current` is a link to the release this machine runs, so an upgrade never rewrites the boot entry (on macOS,
// unloading the daemon's own launchd job from inside the daemon would kill it halfway). An upgrade installs the
// pinned tag beside the old one, checks that it starts, switches the link in one step and restarts the daemon. Any
// failure leaves the link on the old release, keeps M05 failing and shows why (check D06); nothing is half-switched.
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { releaseFor, type HiveConfig } from "./shared/config.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import { refreshMemberPlugin } from "./memberplugin.js";
import type { Paths } from "./paths.js";
import { err, ok, type Result } from "./result.js";

export const CLAUDE_HIVE_GIT = "https://github.com/sql-monkey-studios/claude-hive.git";
/** where releases come from: CLAUDE_HIVE_GIT_URL replaces it only in tests (the Windows CI job installs a local tag) */
export const releaseGit = (): string => process.env.CLAUDE_HIVE_GIT_URL || CLAUDE_HIVE_GIT;
export const TAG_RE = /^v\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/;
/** a failed upgrade is retried after this long, not every tick */
export const RETRY_MS = 30 * 60_000;
/** how long an upgrade waits for running session passes to end before it goes ahead anyway (a pass's own cap) */
export const WAIT_FOR_PASSES_MS = 2 * 3600_000;

/** npm's own script beside this node, so npm runs the same way on every platform (no npm.cmd shell on Windows) */
export function npmCli(io: Io, node: string): Result<string> {
  const dir = dirname(node);
  // Homebrew keeps npm outside node's Cellar folder, linked from beside node (claude-hive #365):
  // Cellar/node/<v>/bin/npm -> /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js
  const link = io.readLink(join(dir, "npm"));
  const linked = link.ok ? (isAbsolute(link.value) ? link.value : resolve(dir, link.value)) : null;
  const candidates = [
    ...(linked && basename(linked) === "npm-cli.js" ? [linked] : []),
    join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    "/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js",
    "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
  ];
  const found = candidates.find((c) => io.exists(c));
  return found ? ok(found) : err(`npm is not installed beside ${node} (looked for ${candidates.join(", ")})`);
}

async function step(io: Io, what: string, cmd: string, args: string[], cwd: string | undefined, timeoutMs: number): Promise<Result<void>> {
  const r = await io.run(cmd, args, { cwd, timeoutMs });
  if (!r.ok) return err(`${what}: ${r.error}`);
  if (r.value.code !== 0) return err(`${what} exited ${r.value.code}: ${(r.value.stderr || r.value.stdout).trim().split("\n").slice(-3).join(" | ")}`);
  return ok(undefined);
}

/** install and build a tag into releases/<tag>/ (idempotent: a finished one is marked .ready and reused) */
export async function installRelease(io: Io, p: Paths, tag: string, node: string): Promise<Result<string>> {
  if (!TAG_RE.test(tag)) return err(`${tag} is not a release tag (vX.Y.Z)`);
  const dir = p.release(tag);
  if (io.exists(join(dir, ".ready"))) return ok(dir);
  const npm = npmCli(io, node);
  if (!npm.ok) return npm;
  const tmp = `${dir}.partial`;
  const fail = (e: string): Result<string> => {
    io.remove(tmp);
    return err(`release ${tag} not installed: ${e}`);
  };
  const clean = io.remove(tmp);
  if (!clean.ok) return fail(clean.error);
  const mk = io.mkdirp(p.releases);
  if (!mk.ok) return fail(mk.error);
  const core = join(tmp, "core");
  const steps: [string, string, string[], string | undefined, number][] = [
    [`git clone ${tag}`, "git", ["clone", "-c", "advice.detachedHead=false", "--quiet", "--depth", "1", "--branch", tag, releaseGit(), tmp], undefined, 300_000],
    ["npm ci", node, [npm.value, "ci", "--no-audit", "--no-fund"], core, 600_000],
    ["npm run build", node, [npm.value, "run", "build"], core, 600_000],
  ];
  for (const [what, cmd, args, cwd, t] of steps) {
    const s = await step(io, what, cmd, args, cwd, t);
    if (!s.ok) return fail(s.error);
  }
  for (const f of ["dist/cli.js", "plugin/rules/hive.md", "dist/plugin/guard.js"]) if (!io.exists(join(core, f))) return fail(`the build has no core/${f}`);
  // it must at least start: a release that cannot print its version is never switched to
  const smoke = await step(io, "the new release's `hive version`", node, [join(core, "dist", "cli.js"), "version"], undefined, 60_000);
  if (!smoke.ok) return fail(smoke.error);
  const ready = io.writeFile(join(tmp, ".ready"), `${tag}\n`);
  if (!ready.ok) return fail(ready.error);
  const old = io.remove(dir);
  if (!old.ok) return fail(old.error);
  const mv = io.rename(tmp, dir);
  if (!mv.ok) return fail(mv.error);
  return ok(dir);
}

/** the tag `current` points to; null when there is no link yet */
export function currentRelease(io: Io, p: Paths): Result<string | null> {
  if (!io.exists(p.current)) return ok(null);
  const t = io.readLink(p.current);
  return t.ok ? ok(basename(t.value.replace(/[\\/]+$/, ""))) : t;
}

/** point `current` at an installed release, in one step */
export function switchTo(io: Io, p: Paths, tag: string): Result<void> {
  const dir = p.release(tag);
  if (!io.exists(join(dir, ".ready"))) return err(`release ${tag} is not installed`);
  const next = `${p.current}.new`;
  const rm = io.remove(next);
  if (!rm.ok) return rm;
  const l = io.link(dir, next);
  if (!l.ok) return l;
  return io.rename(next, p.current);
}

/** the release every hive served here wants on this machine (its pin, or the trial it runs, #593); an error when they differ (the machine cannot run two) */
export function pinOf(configs: Map<string, Result<HiveConfig>>, machineId: string | null): Result<string | null> {
  const pins = new Map<string, string>();
  for (const [hive, c] of configs) if (c.ok) pins.set(hive, releaseFor(c.value.settings, machineId));
  const distinct = [...new Set(pins.values())];
  if (distinct.length > 1)
    return err(`the hives on this machine pin different releases (${[...pins].map(([h, r]) => `${h} → ${r}`).join(", ")}); it can run only one`);
  return ok(distinct[0] ?? null);
}

export interface UpgradeState {
  target: string;
  /** when this machine first saw the target */
  since: number;
  attemptedAt: number | null;
  lastError: string | null;
}

/** the upgrade in progress or last tried here (cache/upgrade.json); null when there is none or it cannot be read */
export function readUpgradeState(io: Io, p: Paths): UpgradeState | null {
  const r = readJson<UpgradeState>(io, p.upgrade);
  return r.ok && r.value && typeof r.value === "object" && typeof r.value.target === "string" ? r.value : null;
}

/** the machine only waits for running passes to end before it moves to `pin`, within the time it may: routine, not a failure (#593) */
export const upgradeWaiting = (st: UpgradeState | null, pin: string, now: number): boolean =>
  st !== null && st.target === pin && st.attemptedAt === null && !st.lastError && now - st.since < WAIT_FOR_PASSES_MS;

/** why this machine is not yet on the pinned release, for check M05's detail; empty when nothing is known (#531) */
export function upgradeWhy(st: UpgradeState | null, pin: string, now: number): string {
  if (!st || st.target !== pin) return "no upgrade has been tried yet (the daemon tries on every tick; see D06)";
  if (st.lastError) return `the last upgrade try failed: ${st.lastError}`;
  if (st.attemptedAt === null) return `waiting for running session passes since ${Math.round((now - st.since) / 60_000)} min ago (it goes ahead after ${WAIT_FOR_PASSES_MS / 3600_000} h)`;
  return "the upgrade was switched but the daemon has not restarted on it yet";
}

export interface UpgradeOutcome {
  /** what was done this tick, for the tick's actions */
  action: string | null;
  /** a problem to show (check D06); null when there is none */
  problem: string | null;
  /** the link now points at the new release: the daemon must stop its children and restart */
  restart: boolean;
}

/**
 * Move this machine to the pinned release when it differs from the one running. A dev build (`dev@…`) is never
 * upgraded automatically: M05 FAILs for it and a person decides. Waits for running session passes to end, up to a
 * pass's own cap.
 */
export async function maybeUpgrade(
  io: Io,
  p: Paths,
  o: { release: string; configs: Map<string, Result<HiveConfig>>; machineId: string | null; node: string; passesRunning: () => boolean },
): Promise<UpgradeOutcome> {
  const none: UpgradeOutcome = { action: null, problem: null, restart: false };
  const pin = pinOf(o.configs, o.machineId);
  if (!pin.ok) return { ...none, problem: pin.error };
  if (!pin.value || pin.value === o.release) {
    if (io.exists(p.upgrade)) io.remove(p.upgrade);
    return none;
  }
  if (!TAG_RE.test(o.release)) return { ...none, problem: `this machine runs a development build (${o.release}), so it does not move to ${pin.value} by itself; run \`hive upgrade\`` };
  const now = io.now();
  const prev = readJson<UpgradeState>(io, p.upgrade);
  // `since` is when this machine first fell behind the pin, not when the pin last moved: a pin that moves again while the
  // machine waits for passes (alpha.15, then alpha.16) must not restart the wait, or a machine whose passes never stop
  // would never reach the cap and stay on the old release (#531)
  const old = prev.ok && prev.value && typeof prev.value.since === "number" ? prev.value : null;
  let st: UpgradeState = old && old.target === pin.value ? old : { target: pin.value, since: old ? old.since : now, attemptedAt: null, lastError: null };
  if (st.lastError && st.attemptedAt !== null && now - st.attemptedAt < RETRY_MS) return { ...none, problem: `upgrade to ${st.target} failed; retrying after ${Math.round((st.attemptedAt + RETRY_MS - now) / 60_000)} min: ${st.lastError}` };
  if (o.passesRunning() && now - st.since < WAIT_FOR_PASSES_MS) {
    writeJson(io, p.upgrade, st);
    return { ...none, action: `upgrade to ${st.target} waits for running session passes to end` };
  }
  return upgradeNow(io, p, st, o.node);
}

/** install the target and switch to it now (also `hive upgrade`) */
export async function upgradeNow(io: Io, p: Paths, st: UpgradeState, node: string): Promise<UpgradeOutcome> {
  st = { ...st, attemptedAt: io.now() };
  const inst = await installRelease(io, p, st.target, node);
  const sw = inst.ok ? switchTo(io, p, st.target) : inst;
  if (!sw.ok) {
    st.lastError = sw.error;
    writeJson(io, p.upgrade, st);
    return { action: null, problem: `upgrade to ${st.target} failed, still on the old release: ${sw.error}`, restart: false };
  }
  st.lastError = null;
  writeJson(io, p.upgrade, st);
  // the member plugin moves in step with the release (#496); it never holds the upgrade back
  const member = await refreshMemberPlugin(io, p, join(inst.ok ? inst.value : p.release(st.target), "core"), st.target);
  return { action: `switched to release ${st.target}; restarting${member.ok ? "" : ` (${member.lines.join("; ")})`}`, problem: null, restart: true };
}
