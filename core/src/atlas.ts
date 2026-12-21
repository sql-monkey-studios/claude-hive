// Can this account's Claude Code run Atlas (#397)? The hive rules build every ticket with `/atlas-implement`, so a
// session without the Atlas plugin either stalls or builds without Atlas review and verification, silently.
//
// Atlas reaches an account in one of two ways, both under the account's Claude config dir:
//  - synced by its Claude organization: `plugins/synced/<org>_<id>/atlas[~gN]/` (Atlas's marketplace,
//    JahnelGroup/atlas-plugins, is an org marketplace: GitHub logins cannot clone it, so the hive cannot install it);
//  - installed from a marketplace: `plugins/installed_plugins.json` names `atlas@<marketplace>` and its installPath,
//    unless the account's settings.json switches it off in `enabledPlugins`.
// Either counts only if the plugin folder has the atlas-implement skill. Check A08 FAILs when neither does; `hive
// install` says the same at once.
import { join } from "node:path";
import { expandHome, readJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { err, ok, type Result } from "./result.js";
import type { CheckResult } from "./checks/types.js";
import { loadHive } from "./config/load.js";
import { atlasOn } from "./shared/config.js";

/** the skill a session must be able to load */
export const ATLAS_SKILL = join("skills", "atlas-implement", "SKILL.md");

interface InstalledPlugins {
  plugins?: Record<string, { scope?: unknown; projectPath?: unknown; installPath?: unknown }[] | undefined>;
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
/** `dir` is `ancestor` or inside it */
const covers = (ancestor: string, dir: string) => norm(dir) === norm(ancestor) || norm(dir).startsWith(norm(ancestor) + "/");

/** synced folder `<name>` is generation 0; `<name>~gN` is generation N; -1 when the folder is not that plugin's */
const generation = (k: string, name = "atlas") => (k === name ? 0 : Number(new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}~g(\\d+)$`).exec(k)?.[1] ?? -1));

/** read settings.json's `enabledPlugins`; an existing file that cannot be read is not "nothing disabled" */
function readEnabled(io: Io, configDir: string): Result<Record<string, unknown>> {
  const settingsFile = join(configDir, "settings.json");
  if (!io.exists(settingsFile)) return ok({});
  const settings = readJson<{ enabledPlugins?: Record<string, unknown> }>(io, settingsFile);
  if (!settings.ok) return err(`cannot read ${settingsFile}: ${settings.error}`);
  return ok(settings.value?.enabledPlugins ?? {});
}

/**
 * The folder the Claude organization synced for plugin `name` (`plugins/synced/<org>/<name>[~gN]`): the newest generation
 * that `usable` accepts and `enabledPlugins` does not switch off; its meta file names the marketplace. null when none.
 */
function findSynced(io: Io, plugins: string, name: string, enabled: Record<string, unknown>, usable: (dir: string) => boolean): string | null {
  const off = (market: string | null) =>
    Object.entries(enabled).some(([id, v]) => {
      if (v !== false || !id.startsWith(`${name}@`)) return false;
      const m = id.slice(name.length + 1);
      return market === null || m === market || m === market.split("/").pop();
    });
  const syncedRoot = join(plugins, "synced");
  if (!io.exists(syncedRoot)) return null;
  const orgs = io.list(syncedRoot);
  if (!orgs.ok) return null;
  for (const org of orgs.value.sort()) {
    const kids = io.list(join(syncedRoot, org));
    if (!kids.ok) continue;
    for (const k of kids.value.filter((x) => generation(x, name) >= 0).sort((a, b) => generation(b, name) - generation(a, name))) {
      const dir = join(syncedRoot, org, k);
      if (!usable(dir)) continue;
      const meta = readJson<{ marketplace_name?: unknown }>(io, join(syncedRoot, org, `${k}.meta.json`));
      const market = meta.ok && typeof meta.value?.marketplace_name === "string" ? meta.value.marketplace_name : null;
      if (off(market)) continue;
      return dir;
    }
  }
  return null;
}

/**
 * The folder of a loadable Atlas plugin for this config dir, null when there is none, or why that cannot be told.
 * `hiveDirs` are the directories sessions run under: a project-scoped install counts only when its projectPath covers one.
 */
export function findAtlas(io: Io, claudeConfigDir: string, hiveDirs: string[] = []): Result<string | null> {
  const configDir = expandHome(io, claudeConfigDir);
  const plugins = join(configDir, "plugins");
  const usable = (dir: string) => io.exists(join(dir, ATLAS_SKILL));

  const en = readEnabled(io, configDir);
  if (!en.ok) return err(en.error);
  const enabled = en.value;

  // synced by the Claude organization
  const synced = findSynced(io, plugins, "atlas", enabled, usable);
  if (synced !== null) return ok(synced);

  // installed from a marketplace
  const installedFile = join(plugins, "installed_plugins.json");
  if (!io.exists(installedFile)) return ok(null);
  const installed = readJson<InstalledPlugins>(io, installedFile);
  if (!installed.ok) return err(`cannot read ${installedFile}: ${installed.error}`);
  for (const [id, entries] of Object.entries(installed.value?.plugins ?? {})) {
    if (!id.startsWith("atlas@") || enabled[id] === false || !Array.isArray(entries)) continue;
    for (const e of entries) {
      if (typeof e?.installPath !== "string") continue;
      // user scope (or an older file with no scope) reaches every session; a project install only its own tree
      const scope = e.scope ?? "user";
      const reaches = scope === "user" || (typeof e.projectPath === "string" && hiveDirs.some((d) => covers(e.projectPath as string, d)));
      if (reaches && usable(e.installPath)) return ok(e.installPath);
    }
  }
  return ok(null);
}

/**
 * The plugin folders a pass adds with `--plugin-dir` besides the hive's own (#575). `claude -p` loads a plugin the account's
 * organization merely shares with it ("available", not installed) only if the account installed it, and may skip an
 * installed one: A08 passed while the pass answered `Unknown skill` to /atlas-implement. A `--plugin-dir` plugin loads for
 * this session whatever the account's plugin state, so the pass names every plugin it needs: Atlas (the one A08 found, when
 * the hive builds with Atlas) and `mattpocock-skills` (hive-review asks for its code-review), when installed and not disabled.
 */
export function passPluginDirs(io: Io, claudeConfigDir: string, hiveDirs: string[], atlasWanted: boolean): { dirs: string[]; problem: string | null } {
  const dirs: string[] = [];
  let problem: string | null = null;
  if (atlasWanted) {
    const a = findAtlas(io, claudeConfigDir, hiveDirs);
    if (!a.ok) problem = `Atlas not loaded into this pass: ${a.error}`;
    else if (a.value === null) problem = `Atlas not loaded into this pass: no Atlas plugin (check A08): ${atlasFix(claudeConfigDir)}`;
    else dirs.push(a.value);
  }
  const m = findInstalled(io, claudeConfigDir, "mattpocock-skills", hiveDirs);
  if (m.ok && m.value !== null) dirs.push(m.value);
  else if (!m.ok && problem === null) problem = `mattpocock-skills not loaded into this pass: ${m.error}`;
  return { dirs, problem };
}

/**
 * The folder of plugin `name` (other than Atlas) this account can load: synced by its organization
 * (`plugins/synced/<org>/<name>[~gN]`, the same generation and `enabledPlugins` rules as Atlas) or installed from a
 * marketplace (`name@<marketplace>` in installed_plugins.json); unless settings.json switches it off. null when none.
 */
export function findInstalled(io: Io, claudeConfigDir: string, name: string, hiveDirs: string[] = []): Result<string | null> {
  const configDir = expandHome(io, claudeConfigDir);
  const plugins = join(configDir, "plugins");
  const manifest = (dir: string) => io.exists(join(dir, ".claude-plugin", "plugin.json"));
  const en = readEnabled(io, configDir);
  if (!en.ok) return err(en.error);
  const enabled = en.value;

  const synced = findSynced(io, plugins, name, enabled, manifest);
  if (synced !== null) return ok(synced);

  const installedFile = join(plugins, "installed_plugins.json");
  if (!io.exists(installedFile)) return ok(null);
  const installed = readJson<InstalledPlugins>(io, installedFile);
  if (!installed.ok) return err(`cannot read ${installedFile}: ${installed.error}`);
  for (const [id, entries] of Object.entries(installed.value?.plugins ?? {})) {
    if (!id.startsWith(`${name}@`) || enabled[id] === false || !Array.isArray(entries)) continue;
    for (const e of entries) {
      if (typeof e?.installPath !== "string") continue;
      const scope = e.scope ?? "user";
      const reaches = scope === "user" || (typeof e.projectPath === "string" && hiveDirs.some((d) => covers(e.projectPath as string, d)));
      if (reaches && manifest(e.installPath)) return ok(e.installPath);
    }
  }
  return ok(null);
}

/** what the account's owner does when Atlas is missing */
export const atlasFix = (claudeConfigDir: string) =>
  `sign this Claude login in to the organization that shares the Atlas plugin and start \`CLAUDE_CONFIG_DIR=${claudeConfigDir} claude\` once so it syncs, ` +
  "or install Atlas there with `claude plugin install atlas@<marketplace>`";

/** the line A08 and install give an account none of whose hives builds with Atlas (#550) */
export const ATLAS_OFF = "Atlas is off for this account's hives: tickets are built with plain Claude Code";

/** A08 (#397): the account's Claude Code can load the Atlas skills; only needed when one of its hives builds with Atlas (#550) */
export function atlasCheck(login: string, claudeConfigDir: string, found: Result<string | null> | undefined, needed = true): CheckResult {
  const scope = `account:${login}`;
  if (!needed) return { id: "A08", scope, status: "PASS", detail: ATLAS_OFF };
  if (!found) return { id: "A08", scope, status: "UNKNOWN", detail: "Atlas plugin not looked for" };
  if (!found.ok) return { id: "A08", scope, status: "UNKNOWN", detail: found.error };
  if (found.value === null)
    return { id: "A08", scope, status: "FAIL", detail: `no Atlas plugin, so sessions cannot run /atlas-implement: ${atlasFix(claudeConfigDir)}` };
  return { id: "A08", scope, status: "PASS", detail: `Atlas at ${found.value}` };
}

/** lines for `hive install` / `hive upgrade`: Atlas per account, with the fix where it is missing (nothing is installed: see the top) */
export function atlasReport(io: Io, p: Paths, accounts: { login: string; claudeConfigDir: string; hives: string[] }[], hiveAtlas: (hive: string) => boolean = (h) => localAtlasOn(io, p, h)): string[] {
  return accounts.map((a) => {
    if (!a.hives.some(hiveAtlas)) return `${a.login}: ${ATLAS_OFF}`;
    const c = atlasCheck(a.login, a.claudeConfigDir, findAtlas(io, a.claudeConfigDir, a.hives.map((h) => p.hive(h))));
    return c.status === "PASS" ? `${a.login}: ${c.detail}` : `${a.login}: Atlas ${c.status === "FAIL" ? "is missing" : "could not be checked"} (A08): ${c.detail}`;
  });
}

/** the hive builds with Atlas, as this machine's copy of its config says (#550); false when that copy cannot be read */
export function localAtlasOn(io: Io, p: Paths, hive: string): boolean {
  const c = loadHive(io, p, hive);
  return c.ok && atlasOn(c.value.settings);
}
