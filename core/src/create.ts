// `hive create <owner>/<name>` (spec module 18, #335): a new hive. A private config repo seeded with the files the
// core and hub expect, and the hub deployed to the creator's own Fly account with their own flyctl login.
//
// Secrets: this module never reads, stores or prints a credential. flyctl uses its own login. The one secret it makes
// (the hub's SESSION_SECRET) goes from memory to `flyctl secrets import` on stdin (never argv, never a file, never a
// log line) and every message is scrubbed of it. The hub's GitHub token and OAuth app stay a manual step, printed at
// the end (the app-manifest flow takes a browser click and is a later change). The hub refuses to start without its
// GitHub token and OAuth app, so create pauses (resumably) until the user has set those three secrets on Fly.
//
// Re-running after a partial failure is safe: every step first looks at what already exists. A half-made config repo
// carries `.hive-create-pending` and has no hive.json, so `hive join` does not see it; the last two steps (hive.json,
// then the topic) make it visible. A repo without the marker is never touched: create refuses it.
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_TOPIC, latestTag } from "./install.js";
import type { GhAs } from "./io/ghas.js";
import type { Io } from "./io/types.js";
import { TAG_RE } from "./release.js";
import { SETTLED_README_TEXT } from "./shared/settled.js";
import { err, ok, type Result } from "./result.js";

export const PENDING_MARKER = ".hive-create-pending";
const APP_RE = /^[a-z][a-z0-9-]{1,28}[a-z0-9]$/;
const ORG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
/** the production hub's own app (hub/fly.toml): create never deploys over it */
const PRODUCTION_APP = "hive-hub";
/** secrets the hub cannot start without (hub/src/server/config.ts loadEnv) that the user sets themselves */
const USER_SECRETS = ["GITHUB_TOKEN", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"];
const VOLUME = "hub_data";
/** fallback when hub/fly.toml has no primary_region; the volume must sit where the machine runs */
const DEFAULT_REGION = "ord";


/** a private copy of what the hub image is built from (hub/, core/src/shared, .dockerignore), so the developer's own
 * gitignored hub/hub.config.json is never read, overwritten or deleted and concurrent runs do not share files */
export interface Staged {
  dir: string;
  cleanup: () => void;
}
export function stageHubReal(repoRoot: string): Result<Staged> {
  let dir = "";
  try {
    dir = mkdtempSync(join(tmpdir(), "hive-create-"));
    const skip = (src: string) => !/(^|[\\/])(node_modules|dist|\.git|hub\.config\.json|\.env[^\\/]*)$/.test(src) && !/\.db(-[^\\/]*)?$/.test(src);
    cpSync(join(repoRoot, "hub"), join(dir, "hub"), { recursive: true, filter: skip });
    cpSync(join(repoRoot, "core", "src", "shared"), join(dir, "core", "src", "shared"), { recursive: true });
    if (existsSync(join(repoRoot, ".dockerignore"))) cpSync(join(repoRoot, ".dockerignore"), join(dir, ".dockerignore"));
    const d = dir;
    return ok({ dir, cleanup: () => rmSync(d, { recursive: true, force: true }) });
  } catch (e) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    return err(`could not copy hub/ from ${repoRoot}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export interface CreateOptions {
  login: string;
  /** owner/name of the new config repo */
  hive: string;
  /** Fly app name; default hive-hub-<owner>-<name> */
  flyApp: string | null;
  /** Fly organization; default: flyctl's personal org */
  flyOrg: string | null;
  dryRun: boolean;
  /** a checkout of claude-hive (the running release): its hub/ is what gets deployed */
  repoRoot: string;
  /** release tag for hive.json; default the newest tag */
  release: string | null;
  /** the creator's Claude Code can load Atlas (#550): the new hive builds with it only then; absent = off */
  atlas?: boolean;
  say: (line: string) => void;
  /** test seams */
  newSecret?: () => string;
  stage?: (repoRoot: string) => Result<Staged>;
}

/** what `create` returns: done, failed, or paused (waiting for the user's own secrets: not a failure, its own exit code) */
export type CreateResult = Result<void> | { ok: false; error: string; paused: true };

export function defaultApp(hive: string): string {
  const [owner, name] = hive.split("/") as [string, string];
  const slug = `${owner}-${name}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `hive-hub-${slug}`.slice(0, 30).replace(/-+$/, "");
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";

export function seedFiles(o: { login: string; name: string }): [string, string][] {
  return [
    ["README.md", `# ${o.name}\n\nThe config repo of a Claude Hive. Change it through the hub, not by hand.\n`],
    ["projects.json", "[]\n"],
    ["memory.md", "# Team memory\n\nStanding preferences every hive session should know. Add a dated line with who said it, in a small PR to this repo. Answers to Decisions go in the settled log (the decisions/ folder), not here.\n"],
    ["decisions/README.md", SETTLED_README_TEXT],
    [`accounts/${o.login}.json`, json({ succession: 1, paused: false, maxWorkers: 3, limits: { fiveHourStop: 95, weeklyStop: 90 } })],
  ];
}

export function hubConfig(hive: string, name: string): string {
  return json({ hiveName: name, studioName: name, projects: [], hives: [hive] });
}

export function planSteps(o: { hive: string; app: string; org: string | null; atlas?: boolean }): string[] {
  return [
    `check \`flyctl auth whoami\` (your own Fly login; nothing is stored)`,
    `refuse if ${o.hive} exists (unless it is a half-made hive of an earlier \`hive create\`) or Fly app ${o.app} exists`,
    `create the private repo ${o.hive}; seed ${PENDING_MARKER} (records the Fly app), README.md, projects.json, memory.md, decisions/, accounts/<you>.json`,
    `create Fly app ${o.app}${o.org ? ` in org ${o.org}` : ""} and volume ${VOLUME}`,
    `generate SESSION_SECRET and HUB_BASE_URL and stage them with \`flyctl secrets import --stage\` (the value goes to Fly only)`,
    `PAUSE until you have set ${USER_SECRETS.join(", ")} on the app yourself with \`flyctl secrets set --stage -a ${o.app} ...\` (the hub will not start without them); run the same command again`,
    `copy hub/ to a temp dir, write its hub.config.json (no secrets) there, \`flyctl deploy\` from it, delete the copy`,
    `write hive.json with hubUrl https://${o.app}.fly.dev and Atlas ${o.atlas ? "on (your Claude Code has it)" : "off (tickets are built with plain Claude Code)"}, add the ${CONFIG_TOPIC} topic, remove ${PENDING_MARKER}`,
    `next: \`hive install ${o.hive}\``,
  ];
}

interface Pending {
  app: string;
  org: string | null;
}

const isEmptyRepoError = (e: string) => /empty|HTTP 409/i.test(e);

export async function create(io: Io, gh: GhAs, o: CreateOptions): Promise<CreateResult> {
  const [owner, name] = o.hive.split("/");
  if (!owner || !name || o.hive.split("/").length !== 2 || !OWNER_RE.test(owner) || !REPO_NAME_RE.test(name) || name === "." || name === ".." || name.endsWith(".git")) return err(`${o.hive} is not a valid owner/name`);
  if (!OWNER_RE.test(o.login)) return err(`${o.login} is not a valid GitHub login`);
  if (o.flyApp !== null && !APP_RE.test(o.flyApp)) return err(`Fly app name "${o.flyApp}" is not valid (3-30 lowercase letters, digits, dashes, starting with a letter); pass --fly-app`);
  if (o.flyOrg !== null && !ORG_RE.test(o.flyOrg)) return err(`Fly org "${o.flyOrg}" is not valid`);
  if (o.release !== null && !TAG_RE.test(o.release)) return err(`--release ${o.release} is not a release tag (vX.Y.Z). Nothing was changed.`);
  if (o.flyApp === PRODUCTION_APP) return err(`${PRODUCTION_APP} is the production hub's app; pick another --fly-app. Nothing was changed.`);

  if (o.dryRun) {
    const app = o.flyApp ?? defaultApp(o.hive);
    o.say("dry run: nothing is done");
    planSteps({ hive: o.hive, app, org: o.flyOrg, atlas: o.atlas }).forEach((s, i) => o.say(`  ${i + 1}. ${s}`));
    return ok(undefined);
  }

  let secret: string | null = null;
  const scrub = (s: string) => (secret ? s.split(secret).join("***") : s);
  const fail = (m: string): CreateResult => err(`${scrub(m)}\nFix that and run the same command again: it resumes where it stopped.`);
  const fly = async (args: string[], input?: string): Promise<Result<string>> => {
    const r = await io.run("flyctl", args, { input, timeoutMs: 900_000 });
    if (!r.ok) return err(scrub(r.error));
    if (r.value.code !== 0) return err(scrub(`flyctl ${args.slice(0, 2).join(" ")} exited ${r.value.code}: ${(r.value.stderr || r.value.stdout).trim().split("\n").slice(-3).join(" | ")}`));
    return ok(r.value.stdout);
  };
  const names = async (args: string[]): Promise<Result<string[]>> => {
    const r = await fly(args);
    if (!r.ok) return r;
    try {
      return ok((JSON.parse(r.value) as { Name?: string; name?: string }[]).map((x) => (x.Name ?? x.name)!).filter(Boolean));
    } catch {
      return err(`could not read \`flyctl ${args.slice(0, 2).join(" ")} --json\``);
    }
  };

  // 1. flyctl, signed in as the creator (checked before anything is made)
  const who = await io.run("flyctl", ["auth", "whoami"]);
  if (!who.ok || who.value.code !== 0) return err(`flyctl is not logged in${who.ok ? "" : ` (${who.error})`}. Run \`flyctl auth login\` (or install flyctl: https://fly.io/docs/flyctl/install/) and try again. Nothing was changed.`);

  // 2. what exists: the repo (and the app it records, when half-made)
  const seen = await gh.visible(o.login, `repos/${o.hive}`);
  if (!seen.ok) return err(`could not check ${o.hive}: ${seen.error}`);
  let pending: Pending | null = null;
  let repoThere = seen.value;
  if (repoThere) {
    const m = await gh.api(o.login, `repos/${o.hive}/contents/${PENDING_MARKER}`, "-H", "Accept: application/vnd.github.raw");
    if (m.ok) {
      try {
        const j = JSON.parse(m.value) as Partial<Pending>;
        if (typeof j.app !== "string" || !APP_RE.test(j.app)) throw new Error("app");
        pending = { app: j.app, org: typeof j.org === "string" && ORG_RE.test(j.org) ? j.org : null };
      } catch {
        return err(`${o.hive}/${PENDING_MARKER} is unreadable, so nothing was changed. Delete the repo and start again, or fix the file.`);
      }
    } else if (/HTTP 404|Not Found/i.test(m.error)) {
      // an empty repo means an earlier run died right after `gh repo create`, before the marker landed
      const c = await gh.api(o.login, `repos/${o.hive}/commits?per_page=1`);
      if (c.ok || !isEmptyRepoError(c.error)) return err(`${o.hive} already exists and is not a half-made hive of \`hive create\`, so nothing was changed. Pick another name, or \`hive join ${o.hive}\` if it is a hive.`);
      repoThere = true;
      o.say(`${o.hive} exists but is empty (an earlier run stopped early): resuming`);
    } else return err(`could not check ${o.hive}: ${m.error}`);
  }
  // an app this run did not create is never deployed over: a fresh hive needs a fresh app name
  const apps = await names(["apps", "list", "--json"]);
  if (!apps.ok) return err(`${apps.error}. Nothing was changed.`);
  // The marker is written before `flyctl apps create`, which can fail (a name taken in another Fly account is invisible
  // to `apps list`). When the recorded app is not in the user's account it was never made, so a different --fly-app or
  // --fly-org replaces it; when it is there, a mismatch is still refused.
  const recordedMade = pending !== null && apps.value.includes(pending.app);
  if (pending && recordedMade) {
    if (o.flyApp && o.flyApp !== pending.app) return err(`${o.hive} is half-made with Fly app ${pending.app}; --fly-app ${o.flyApp} does not match. Re-run without --fly-app, or delete the repo to start over. Nothing was changed.`);
    // the app already lives in the recorded org (none recorded: flyctl's default org), so any other --fly-org is refused
    if (o.flyOrg && o.flyOrg !== pending.org) return err(`${o.hive} is half-made with Fly app ${pending.app} in ${pending.org ? `Fly org ${pending.org}` : "your default Fly org"}; --fly-org ${o.flyOrg} does not match. Re-run without --fly-org. Nothing was changed.`);
  }
  const app = pending ? (recordedMade ? pending.app : (o.flyApp ?? pending.app)) : (o.flyApp ?? defaultApp(o.hive));
  const flyOrg = pending ? (recordedMade ? pending.org : (o.flyOrg ?? pending.org)) : o.flyOrg;
  const hubUrl = `https://${app}.fly.dev`;
  const org = flyOrg ? [`--org=${flyOrg}`] : [];
  const appThere = apps.value.includes(app);
  if (appThere && (!pending || !recordedMade)) return err(`Fly app ${app} already exists, and create never deploys over an app it did not make. Pass another --fly-app. Nothing was changed.`);

  // 3. the config repo, seeded marker first so a failure here resumes
  if (!repoThere) {
    const c = await gh.run(o.login, ["repo", "create", o.hive, "--private", "--description", `Claude Hive config: ${name}`]);
    if (!c.ok) return err(`could not create ${o.hive}: ${c.error}`);
    o.say(`created private repo ${o.hive}`);
  }
  if (pending && (app !== pending.app || flyOrg !== pending.org)) {
    const msha = await gh.api(o.login, `repos/${o.hive}/contents/${PENDING_MARKER}`, "--jq", ".sha");
    if (!msha.ok || !msha.value.trim()) return fail(`could not read ${PENDING_MARKER} in ${o.hive}${msha.ok ? "" : `: ${msha.error}`}`);
    const mw = await gh.api(o.login, "-X", "PUT", `repos/${o.hive}/contents/${PENDING_MARKER}`, "-f", "message=hive create: new Fly app", "-f", `content=${b64(json({ app, org: flyOrg }))}`, "-f", `sha=${msha.value.trim()}`);
    if (!mw.ok) return fail(`could not update ${PENDING_MARKER} in ${o.hive}: ${mw.error}`);
    o.say(`Fly app ${pending.app} was never created: using ${app}${flyOrg ? ` in org ${flyOrg}` : ""} instead`);
  }
  const seeds: [string, string][] = [[PENDING_MARKER, json({ app, org: flyOrg })], ...seedFiles({ login: o.login, name })];
  for (const [path, text] of seeds) {
    const there = await gh.visible(o.login, `repos/${o.hive}/contents/${path}`);
    if (!there.ok) return fail(`could not check ${path} in ${o.hive}: ${there.error}`);
    if (there.value) continue;
    const w = await gh.api(o.login, "-X", "PUT", `repos/${o.hive}/contents/${path}`, "-f", `message=hive create: ${path}`, "-f", `content=${b64(text)}`);
    if (!w.ok) return fail(`could not write ${path} to ${o.hive}: ${w.error}`);
  }
  o.say(pending ? `${o.hive} is a half-made hive: resuming with Fly app ${app}` : `seeded ${seeds.length} files`);

  // 4. the Fly app and its volume (in fly.toml's region)
  if (!appThere) {
    const a = await fly(["apps", "create", app, ...org]);
    if (!a.ok) return fail(`could not create Fly app ${app}: ${a.error}`);
    o.say(`created Fly app ${app}`);
  }
  const toml = io.readFile(join(o.repoRoot, "hub", "fly.toml"));
  const region = (toml.ok && /^\s*primary_region\s*=\s*"([a-z0-9]+)"/m.exec(toml.value)?.[1]) || DEFAULT_REGION;
  const vols = await names(["volumes", "list", "-a", app, "--json"]);
  if (!vols.ok) return fail(vols.error);
  if (!vols.value.includes(VOLUME)) {
    const v = await fly(["volumes", "create", VOLUME, "--size", "1", "--region", region, "-a", app, "--yes"]);
    if (!v.ok) return fail(`could not create the volume: ${v.error}`);
    o.say(`created volume ${VOLUME} in ${region}`);
  }

  // 5. hub secrets, straight to Fly, staged (nothing runs yet). An existing SESSION_SECRET is never replaced.
  const have = await names(["secrets", "list", "-a", app, "--json"]);
  if (!have.ok) return fail(have.error);
  if (!have.value.includes("SESSION_SECRET")) {
    secret = (o.newSecret ?? (() => randomBytes(32).toString("hex")))();
    const s = await fly(["secrets", "import", "--stage", "-a", app], `SESSION_SECRET=${secret}\nHUB_BASE_URL=${hubUrl}\n`);
    if (!s.ok) return fail(`could not set the hub's secrets: ${s.error}`);
    secret = null;
    o.say("staged SESSION_SECRET and HUB_BASE_URL on Fly");
    have.value.push("SESSION_SECRET");
  }
  // the hub crash-loops without these, and they are the user's own credentials: never handled here
  const missing = USER_SECRETS.filter((k) => !have.value.includes(k));
  if (missing.length)
    return {
      ok: false,
      paused: true,
      error:
      `paused, nothing is wrong: the hub will not start without ${missing.join(", ")}. Set them yourself, straight to Fly (create never sees them):\n` +
        `  flyctl secrets set --stage -a ${app} GITHUB_TOKEN=<a token that can read ${o.hive} and list its collaborators> GITHUB_CLIENT_ID=<oauth app id> GITHUB_CLIENT_SECRET=<oauth app secret>\n` +
        `  (GitHub OAuth app callback URL: ${hubUrl}/auth/callback; see hub/README.md)\n` +
        `then run \`hive create ${o.hive}\` again (same options): it resumes and deploys.`,
    };

  // 6. the hub, built from a private copy of this release's hub/
  const st = (o.stage ?? stageHubReal)(o.repoRoot);
  if (!st.ok) return fail(st.error);
  let deployed: Result<string>;
  try {
    const w = io.writeFile(join(st.value.dir, "hub", "hub.config.json"), hubConfig(o.hive, name));
    if (!w.ok) return fail(`could not write the hub's config: ${w.error}`);
    o.say(`deploying the hub to ${hubUrl} (a few minutes)…`);
    deployed = await fly(["deploy", st.value.dir, "--config", join(st.value.dir, "hub", "fly.toml"), "--dockerfile", join(st.value.dir, "hub", "Dockerfile"), "--remote-only", "-a", app, "--yes"]);
  } finally {
    st.value.cleanup();
  }
  if (!deployed.ok) return fail(`the hub deploy failed: ${deployed.error}`);
  o.say("hub deployed");

  // 7. hive.json (hubUrl), then the topic, then the marker last: until the marker goes, a re-run finishes the job
  let release = o.release;
  if (!release) {
    const t = await latestTag(io);
    if (!t.ok) return fail(t.error);
    release = t.value;
  }
  const cur = await gh.api(o.login, `repos/${o.hive}/contents/hive.json`, "-H", "Accept: application/vnd.github.raw");
  if (cur.ok) {
    let url: unknown;
    try {
      url = (JSON.parse(cur.value) as { hubUrl?: unknown }).hubUrl;
    } catch {
      return fail(`${o.hive}/hive.json is not JSON`);
    }
    if (url !== hubUrl) return fail(`${o.hive}/hive.json says hubUrl ${String(url)}, not ${hubUrl}; fix or delete it`);
  } else if (/HTTP 404|Not Found/i.test(cur.error)) {
    const hj = await gh.api(o.login, "-X", "PUT", `repos/${o.hive}/contents/hive.json`, "-f", "message=hive create: hive.json", "-f", `content=${b64(json({ name, hubUrl, release, autoUpgrade: false, ntfyTopic: null, atlas: o.atlas === true }))}`);
    if (!hj.ok) return fail(`could not write hive.json: ${hj.error}`);
  } else return fail(`could not read hive.json: ${cur.error}`);
  const top = await gh.api(o.login, "-X", "PUT", `repos/${o.hive}/topics`, "-H", "Accept: application/vnd.github+json", "-f", `names[]=${CONFIG_TOPIC}`);
  if (!top.ok) return fail(`could not add the ${CONFIG_TOPIC} topic: ${top.error}`);
  const sha = await gh.api(o.login, `repos/${o.hive}/contents/${PENDING_MARKER}`, "--jq", ".sha");
  if (!sha.ok && !/HTTP 404|Not Found/i.test(sha.error)) return fail(`could not look up ${PENDING_MARKER} to remove it: ${sha.error}`);
  if (sha.ok && sha.value.trim()) {
    const del = await gh.api(o.login, "-X", "DELETE", `repos/${o.hive}/contents/${PENDING_MARKER}`, "-f", "message=hive create: done", "-f", `sha=${sha.value.trim()}`);
    if (!del.ok) return fail(`could not remove ${PENDING_MARKER}: ${del.error}`);
  }
  o.say(`${o.hive} is ready, hubUrl ${hubUrl}`);
  o.say(`next: hive install ${o.hive}`);
  return ok(undefined);
}
