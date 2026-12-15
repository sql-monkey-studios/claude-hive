// `hive install` and `hive join` (spec module 18, #335). A machine authenticates with its own gh login; nothing is
// copied by hand. Install removes the old system (section 11), installs a release, writes machine.json, joins a hive
// when one is named and starts the daemon at login. Join finds the config repos this gh login can see by their
// `claude-hive-config` topic (set by `hive create`), checks the repo's hive.json and adds it to the account's hives.
import { join } from "node:path";
import { atlasReport, localAtlasOn } from "./atlas.js";
import { cutover } from "./cutover.js";
import type { GhAs } from "./io/ghas.js";
import { tokenCommand, tokenMeta } from "./io/tokenstore.js";
import { readJson, runOk, stripBom, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { refreshMemberPlugin } from "./memberplugin.js";
import { installRelease, npmCli, releaseGit, switchTo, TAG_RE } from "./release.js";
import { atlasOn, parseHiveSettings, parseMachine, REPO_RE, type HiveSettings, type MachineConfig } from "./shared/config.js";
import { err, ok, type Result } from "./result.js";

/** the GitHub topic every hive config repo carries, so `hive join` can list them */
export const CONFIG_TOPIC = "claude-hive-config";

/** config repos this login can see that carry the hive topic */
export async function listHives(gh: GhAs, login: string): Promise<Result<string[]>> {
  const r = await gh.api(login, "--paginate", "user/repos?per_page=100&affiliation=owner,collaborator,organization_member", "--jq", `.[] | select((.topics // []) | index("${CONFIG_TOPIC}")) | .full_name`);
  if (!r.ok) return err(`could not list ${login}'s repositories: ${r.error}`);
  return ok([...new Set(r.value.split("\n").map((l) => l.trim()).filter(Boolean))].sort());
}

/** a hive's settings, read through GitHub as `login`: proves the login can see it and that it is a hive */
export async function readHiveSettings(gh: GhAs, login: string, hive: string): Promise<Result<HiveSettings>> {
  if (!REPO_RE.test(hive)) return err(`${hive} is not owner/name`);
  const r = await gh.api(login, `repos/${hive}/contents/hive.json`, "-H", "Accept: application/vnd.github.raw");
  if (!r.ok) return err(/404|Not Found/i.test(r.error) ? `${login} cannot see ${hive}/hive.json: not a hive, or not shared with ${login}` : `could not read ${hive}/hive.json: ${r.error}`);
  let raw: unknown;
  try {
    raw = JSON.parse(stripBom(r.value));
  } catch (e) {
    return err(`${hive}/hive.json is not JSON: ${(e as Error).message}`);
  }
  const s = parseHiveSettings(raw);
  return s.ok ? s : err(`${hive}: ${s.error}`);
}

/** machine.json as it is, or a new one with a fresh machineId */
export function machineOrNew(io: Io, p: Paths, newId: () => string): Result<MachineConfig> {
  if (!io.exists(p.machineFile)) return ok({ version: 1, machineId: newId(), accounts: [] });
  const raw = readJson(io, p.machineFile);
  if (!raw.ok) return raw;
  const m = parseMachine(raw.value);
  return m.ok ? m : err(`${p.machineFile} is invalid, so nothing was changed: ${m.error}`);
}

/** add an account (and, when given, a hive at the end of its list); a no-op for what is already there */
export function withAccount(m: MachineConfig, login: string, claudeConfigDir: string, hive: string | null): MachineConfig {
  const accounts = m.accounts.map((a) => ({ ...a, hives: [...a.hives] }));
  let a = accounts.find((x) => x.login === login);
  if (!a) accounts.push((a = { login, claudeConfigDir, hives: [] }));
  if (hive && !a.hives.includes(hive)) a.hives.push(hive);
  return { ...m, accounts };
}

export function writeMachine(io: Io, p: Paths, m: MachineConfig): Result<void> {
  const check = parseMachine(m);
  if (!check.ok) return err(`refusing to write an invalid machine.json: ${check.error}`);
  return writeJson(io, p.machineFile, m);
}

/** add `hive` to `login`'s hives on this machine, after checking the login can see it and it is a hive */
export async function joinHive(io: Io, p: Paths, gh: GhAs, o: { login: string; claudeConfigDir: string; hive: string; newId: () => string }): Promise<Result<HiveSettings>> {
  const s = await readHiveSettings(gh, o.login, o.hive);
  if (!s.ok) return s;
  const m = machineOrNew(io, p, o.newId);
  if (!m.ok) return m;
  const w = writeMachine(io, p, withAccount(m.value, o.login, o.claudeConfigDir, o.hive));
  return w.ok ? s : w;
}

/** the newest release tag of claude-hive: the newest stable one, or the newest pre-release when there is none yet */
export async function latestTag(io: Io): Promise<Result<string>> {
  const r = await runOk(io, "git", ["ls-remote", "--tags", "--refs", releaseGit()]);
  if (!r.ok) return err(`could not list claude-hive's tags: ${r.error}`);
  const tags = r.value
    .split("\n")
    .map((l) => l.split("refs/tags/")[1]?.trim() ?? "")
    .filter((t) => TAG_RE.test(t));
  if (!tags.length) return err("claude-hive has no release tag yet");
  const key = (t: string) => {
    const [core, pre] = t.slice(1).split(/-(.*)/s);
    return { n: core!.split(".").map(Number), pre: pre ?? null };
  };
  const cmp = (a: string, b: string) => {
    const x = key(a);
    const y = key(b);
    for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i]! - y.n[i]!;
    if (x.pre === y.pre) return 0;
    if (x.pre === null) return 1;
    if (y.pre === null) return -1;
    return x.pre.localeCompare(y.pre, undefined, { numeric: true });
  };
  const stable = tags.filter((t) => !t.includes("-"));
  return ok((stable.length ? stable : tags).sort(cmp).pop()!);
}

export interface InstallOptions {
  /** the gh login this machine runs as (the active one unless named) */
  login: string;
  claudeConfigDir: string;
  /** join this hive too; its pin decides the release */
  hive: string | null;
  /** install this tag instead of the hive's pin or the newest */
  tag: string | null;
  node: string;
  /** test machines that still run the old system: skip cutover and the boot entry */
  keepOldSystem: boolean;
  newId: () => string;
  /** install the boot entry for the installed release (boot.ts), which starts the daemon */
  boot: () => Promise<Result<string>>;
  /** make the account's long-lived Claude sign-in (#426); left out where nobody is at the terminal */
  token?: (login: string) => Promise<Result<void>>;
  say: (line: string) => void;
}

export async function install(io: Io, p: Paths, gh: GhAs, o: InstallOptions): Promise<Result<void>> {
  // 0. what installing a release needs, checked before anything is removed: a failure after the cutover left a machine
  // with no hive at all (claude-hive #365: npm not found beside Homebrew's node)
  const npm = npmCli(io, o.node);
  if (!npm.ok) return err(`${npm.error}. Nothing was changed.`);

  // 1. the old system goes first: the daemon does nothing while any of it is left (M03)
  if (!o.keepOldSystem) {
    const c = await cutover(io, { apply: true, archiveDir: p.root });
    if (!c.ok) return err(`cutover: ${c.error}`);
    for (const d of c.value.done) o.say(d);
    if (c.value.left.length) return err(`the old system is still on this machine, so nothing else was done:\n  ${[...c.value.failed, ...c.value.left].join("\n  ")}`);
    // the old hive's kill switch (template hive-old-system-off.sh): an old script still around never starts again here
    const mark = io.writeFile(join(p.root, "old-system-off"), `hive install moved this machine to the new Claude Hive (${new Date(io.now()).toISOString()})\n`);
    if (!mark.ok) return err(`could not switch the old system off: ${mark.error}`);
  }

  // 2. the hive, if one is named, decides the release
  let settings: HiveSettings | null = null;
  if (o.hive) {
    const s = await readHiveSettings(gh, o.login, o.hive);
    if (!s.ok) return s;
    settings = s.value;
  }
  let tag = o.tag ?? settings?.release ?? null;
  if (!tag) {
    const t = await latestTag(io);
    if (!t.ok) return t;
    tag = t.value;
  }

  // 3. the release, and `current` pointing at it
  o.say(`installing release ${tag}…`);
  const r = await installRelease(io, p, tag, o.node);
  if (!r.ok) return r;
  const sw = switchTo(io, p, tag);
  if (!sw.ok) return err(`could not switch to ${tag}: ${sw.error}`);
  o.say(`release ${tag} installed at ${r.value}`);

  // 4. machine.json
  const m = machineOrNew(io, p, o.newId);
  if (!m.ok) return m;
  const w = writeMachine(io, p, withAccount(m.value, o.login, o.claudeConfigDir, o.hive));
  if (!w.ok) return w;
  o.say(`${p.machineFile}: ${o.login}${o.hive ? ` in ${o.hive}` : ", no hive yet (run `hive join`)"}`);

  // 4b. Atlas (#397): every ticket is built with /atlas-implement. Its marketplace is an org marketplace GitHub logins
  // cannot clone, so this verifies and says the fix; it never fails the install
  // only for a hive that builds with Atlas (#550): the one being joined says so in the settings read above
  const hiveAtlas = (h: string) => (h === o.hive && settings ? atlasOn(settings) : localAtlasOn(io, p, h));
  for (const l of atlasReport(io, p, withAccount(m.value, o.login, o.claudeConfigDir, o.hive).accounts.filter((a) => a.login === o.login), hiveAtlas)) o.say(l);

  // 4b2. the member plugin (#496): the claim skill and session-start board for the member's own Claude Code sessions, at user
  // level for each account; never fails the install
  if (!o.keepOldSystem) for (const l of (await refreshMemberPlugin(io, p, join(r.value, "core"), tag)).lines) o.say(l);

  // 4c. the long-lived sign-in (#426): a browser sign-in once, then a login expiry never comes up. Never fails the install.
  if (o.token && hasToken(io, p, o.login)) o.say(`${o.login}: long-lived Claude sign-in already stored (\`${tokenCommand(o.login)}\` makes a new one)`);
  else if (o.token) {
    const t = await o.token(o.login);
    o.say(t.ok ? `${o.login}: long-lived Claude sign-in stored` : `${o.login}: no long-lived sign-in yet (${t.error}). Run \`${tokenCommand(o.login)}\` when you can.`);
  } else o.say(`${o.login}: run \`${tokenCommand(o.login)}\` once to make its Claude sign-in last a year.`);

  // 5. the boot entry, which also starts the daemon now
  if (o.keepOldSystem) {
    o.say("old system kept: no boot entry. Run `hive daemon --coexist-with-old-system` to try the new one beside it.");
    return ok(undefined);
  }
  const b = await o.boot();
  if (!b.ok) return err(`boot entry: ${b.error}`);
  o.say(`daemon starts at login (${b.value}) and is running`);
  return ok(undefined);
}

/** the account has a long-lived token recorded on this machine (not its secret) */
const hasToken = (io: Io, p: Paths, login: string) => {
  const m = tokenMeta(io, p, login);
  return m.ok && m.value !== null;
};
