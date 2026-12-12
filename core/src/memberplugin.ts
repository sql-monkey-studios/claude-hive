// The member plugin (#496): a second Claude Code plugin in the same release, for a member working in their own session. It holds
// only the claim and availability skill and the session-start hook; it has no guard hook and none of the hive's triagemaster or
// developer skills (those stay in core/plugin, loaded only by hive sessions with --plugin-dir).
//
// `hive install` registers it at user level for each account on the machine, and every upgrade refreshes it, so it moves with the
// release. Claude Code installs plugins from marketplaces, so the release's core/plugin-member is copied into a local marketplace
// at ~/.claude-hive/member-marketplace/ (its plugin version is the release tag, so Claude Code sees each release as an update) and
// registered with `claude plugin marketplace add` and `claude plugin install --scope user`. Nothing here ever fails an install or an
// upgrade: a machine whose `claude` cannot be reached gets a line saying what to run.
import { join } from "node:path";
import { configDirEnv } from "./configdir.js";
import { loadMachine } from "./config/load.js";
import { readJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { err, ok, type Result } from "./result.js";

export const MEMBER_PLUGIN = "hive-member";
/** the local marketplace's name (the plugin is `hive-member@hive-members`) */
export const MEMBER_MARKETPLACE = "hive-members";
export const memberPluginId = `${MEMBER_PLUGIN}@${MEMBER_MARKETPLACE}`;
/** the plugin inside a release's core/ folder */
export const MEMBER_PLUGIN_DIR = "plugin-member";
export const memberMarketDir = (p: Paths) => join(p.root, "member-marketplace");

/** copy a folder tree of small text files */
function copyTree(io: Io, from: string, to: string): Result<void> {
  const names = io.list(from);
  if (!names.ok) return names;
  const mk = io.mkdirp(to);
  if (!mk.ok) return mk;
  for (const n of names.value) {
    const src = join(from, n);
    if (io.list(src).ok) {
      const r = copyTree(io, src, join(to, n));
      if (!r.ok) return r;
    } else {
      const data = io.readFile(src);
      if (!data.ok) return data;
      const w = io.writeFile(join(to, n), data.value);
      if (!w.ok) return w;
    }
  }
  return ok(undefined);
}

/** the plugin's version for a release tag: the tag without its `v` */
const versionOf = (tag: string) => tag.replace(/^v/, "");

/** write the local marketplace for a release: the plugin copied in, its version the tag's */
export function writeMemberMarketplace(io: Io, p: Paths, releaseCore: string, tag: string): Result<string> {
  const src = join(releaseCore, MEMBER_PLUGIN_DIR);
  if (!io.exists(join(src, ".claude-plugin", "plugin.json"))) return err(`${tag} has no member plugin (${src})`);
  const market = memberMarketDir(p);
  const rm = io.remove(market);
  if (!rm.ok) return rm;
  const copied = copyTree(io, src, join(market, MEMBER_PLUGIN));
  if (!copied.ok) return copied;
  const manifestPath = join(market, MEMBER_PLUGIN, ".claude-plugin", "plugin.json");
  const manifest = readJson<Record<string, unknown>>(io, manifestPath);
  if (!manifest.ok) return manifest;
  const version = versionOf(tag);
  const w1 = io.writeFile(manifestPath, JSON.stringify({ ...manifest.value, version }, null, 2) + "\n");
  if (!w1.ok) return w1;
  const catalog = {
    name: MEMBER_MARKETPLACE,
    owner: { name: "Claude Hive" },
    plugins: [{ name: MEMBER_PLUGIN, source: `./${MEMBER_PLUGIN}`, description: "Claude Hive for members: claim and availability, and a session-start board", version }],
  };
  const mk = io.mkdirp(join(market, ".claude-plugin"));
  if (!mk.ok) return mk;
  const w2 = io.writeFile(join(market, ".claude-plugin", "marketplace.json"), JSON.stringify(catalog, null, 2) + "\n");
  return w2.ok ? ok(market) : w2;
}

async function claude(io: Io, env: Record<string, string>, args: string[]): Promise<{ ok: boolean; text: string }> {
  const r = await io.run("claude", args, { env, timeoutMs: 120_000 });
  if (!r.ok) return { ok: false, text: r.error };
  return { ok: r.value.code === 0, text: (r.value.stderr || r.value.stdout).trim().split("\n").slice(-2).join(" | ") };
}

export interface MemberReport {
  lines: string[];
  /** every account's Claude Code has the plugin at this release's version */
  ok: boolean;
}

/**
 * Put the release's member plugin in place for every account on this machine (once per distinct Claude config dir). Returns the
 * lines to say and whether all went well; never an error: what could not be done is a line with the command that does it.
 */
export async function refreshMemberPlugin(io: Io, p: Paths, releaseCore: string, tag: string): Promise<MemberReport> {
  if (!io.exists(join(releaseCore, MEMBER_PLUGIN_DIR, ".claude-plugin", "plugin.json"))) return { lines: [`release ${tag} has no member plugin: nothing to register`], ok: false };
  const market = writeMemberMarketplace(io, p, releaseCore, tag);
  if (!market.ok) return { lines: [`member plugin not registered: ${market.error}`], ok: false };
  const machine = loadMachine(io, p);
  if (!machine.ok) return { lines: [`member plugin copied to ${market.value}; not registered yet (${machine.error})`], ok: false };
  const lines: string[] = [];
  let allOk = true;
  const dirs = new Map<string, string>();
  for (const a of machine.value.accounts) dirs.set(JSON.stringify(configDirEnv(io, a.claudeConfigDir)), a.claudeConfigDir);
  for (const dir of dirs.values()) {
    const env = configDirEnv(io, dir);
    const where = env.CLAUDE_CONFIG_DIR ?? "~/.claude";
    const manual = `claude plugin marketplace add ${market.value} && claude plugin install ${memberPluginId} --scope user`;
    // add is a no-op when the marketplace is already there; update re-reads it, so a new release's copy is seen
    const add = await claude(io, env, ["plugin", "marketplace", "add", market.value]);
    const upd = await claude(io, env, ["plugin", "marketplace", "update", MEMBER_MARKETPLACE]);
    if (!add.ok && !upd.ok) {
      lines.push(`member plugin not registered for ${where} (${add.text}). Run: ${manual}`);
      allOk = false;
      continue;
    }
    let done = await claude(io, env, ["plugin", "install", memberPluginId, "--scope", "user"]);
    // already installed: move it to this release's version
    const up = await claude(io, env, ["plugin", "update", memberPluginId]);
    if (!done.ok && up.ok) done = up;
    if (!done.ok && !up.ok) allOk = false;
    lines.push(done.ok || up.ok ? `member plugin ${memberPluginId} ${versionOf(tag)} registered for ${where}` : `member plugin not installed for ${where} (${done.text}). Run: ${manual}`);
  }
  return { lines, ok: allOk };
}
