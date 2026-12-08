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
import { readJson, type Io } from "./io/types.js";
import { err, ok, type Result } from "./result.js";
import type { CheckResult } from "./checks/types.js";

/** the skill a session must be able to load */
export const ATLAS_SKILL = join("skills", "atlas-implement", "SKILL.md");

const expandHome = (io: Io, d: string) => (d === "~" || d.startsWith("~/") ? join(io.home, d.slice(1)) : d);

interface InstalledPlugins {
  plugins?: Record<string, { installPath?: unknown }[] | undefined>;
}

/** the folder of a loadable Atlas plugin for this config dir, null when there is none, or why that cannot be told */
export function findAtlas(io: Io, claudeConfigDir: string): Result<string | null> {
  const plugins = join(expandHome(io, claudeConfigDir), "plugins");
  const usable = (dir: string) => io.exists(join(dir, ATLAS_SKILL));

  // synced by the Claude organization
  const syncedRoot = join(plugins, "synced");
  if (io.exists(syncedRoot)) {
    const orgs = io.list(syncedRoot);
    if (orgs.ok)
      for (const org of orgs.value.sort()) {
        const kids = io.list(join(syncedRoot, org));
        if (!kids.ok) continue;
        for (const k of kids.value.sort()) {
          if (k !== "atlas" && !k.startsWith("atlas~")) continue;
          const dir = join(syncedRoot, org, k);
          if (usable(dir)) return ok(dir);
        }
      }
  }

  // installed from a marketplace
  const installedFile = join(plugins, "installed_plugins.json");
  if (!io.exists(installedFile)) return ok(null);
  const installed = readJson<InstalledPlugins>(io, installedFile);
  if (!installed.ok) return err(`cannot read ${installedFile}: ${installed.error}`);
  const settings = readJson<{ enabledPlugins?: Record<string, unknown> }>(io, join(expandHome(io, claudeConfigDir), "settings.json"));
  const enabled = settings.ok ? (settings.value?.enabledPlugins ?? {}) : {};
  for (const [id, entries] of Object.entries(installed.value?.plugins ?? {})) {
    if (!id.startsWith("atlas@") || enabled[id] === false || !Array.isArray(entries)) continue;
    for (const e of entries) if (typeof e?.installPath === "string" && usable(e.installPath)) return ok(e.installPath);
  }
  return ok(null);
}

/** what the account's owner does when Atlas is missing */
export const atlasFix = (claudeConfigDir: string) =>
  `sign this Claude login in to the organization that shares the Atlas plugin and start \`CLAUDE_CONFIG_DIR=${claudeConfigDir} claude\` once so it syncs, ` +
  "or install Atlas there with `claude plugin install atlas@<marketplace>`";

/** A08 (#397): the account's Claude Code can load the Atlas skills */
export function atlasCheck(login: string, claudeConfigDir: string, found: Result<string | null> | undefined): CheckResult {
  const scope = `account:${login}`;
  if (!found) return { id: "A08", scope, status: "UNKNOWN", detail: "Atlas plugin not looked for" };
  if (!found.ok) return { id: "A08", scope, status: "UNKNOWN", detail: found.error };
  if (found.value === null)
    return { id: "A08", scope, status: "FAIL", detail: `no Atlas plugin, so sessions cannot run /atlas-implement: ${atlasFix(claudeConfigDir)}` };
  return { id: "A08", scope, status: "PASS", detail: `Atlas at ${found.value}` };
}

/** lines for `hive install` / `hive upgrade`: Atlas per account, with the fix where it is missing (nothing is installed: see the top) */
export function atlasReport(io: Io, accounts: { login: string; claudeConfigDir: string }[]): string[] {
  return accounts.map((a) => {
    const c = atlasCheck(a.login, a.claudeConfigDir, findAtlas(io, a.claudeConfigDir));
    return c.status === "PASS" ? `${a.login}: ${c.detail}` : `${a.login}: Atlas ${c.status === "FAIL" ? "is missing" : "could not be checked"} (A08): ${c.detail}`;
  });
}
