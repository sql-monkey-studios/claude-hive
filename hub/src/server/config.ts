// Instance config (hub.config.json, committed by the instance) plus secrets from the environment (never committed).
import { readFileSync } from "node:fs";

export interface ProjectConfig {
  /** short id used in URLs, e.g. "pickfight" */
  id: string;
  name: string;
  /** owner/name on GitHub */
  repo: string;
  /** name of the env var holding this project's private ntfy topic (HIVE_MSG_TOPIC on the machines) */
  topicEnv: string;
  /** ntfy server, default https://ntfy.sh (HIVE_MSG_SERVER on the machines) */
  ntfyServer?: string;
}

export interface HubConfig {
  /** what the hive is called, e.g. "the hive" */
  hiveName: string;
  studioName: string;
  projects: ProjectConfig[];
  /**
   * the hives this hub serves (issue #326): each a config repo, owner/name. Missing or empty: the hive machine protocol
   * and the site serve nothing.
   */
  hives?: string[];
  /**
   * the hive the site at / shows (owner/name of its config repo): its members sign in, its projects.json gives the
   * tabs and its machine reports give the live account data. Must be one of `hives`; missing: the first of `hives`.
   */
  hive?: string;
  /**
   * recorded Discord calls (#483, calls.ts): `repo` (owner/name, a PRIVATE repo, checked on every call) gets one call-notes
   * issue per call, and the triagemaster's machine reads it through the speaker of chat tab `tab` (default "studio").
   * Missing, or when the hub serves no site hive (recorders sign in as its members): /calls answers 404.
   */
  calls?: { repo: string; tab?: string };
}

/** the hive the site at / shows, or null when the hub serves none */
export function siteHive(c: HubConfig): string | null {
  return c.hive ?? c.hives?.[0] ?? null;
}

export interface HubEnv {
  port: number;
  /** public URL of the hub, for the OAuth callback */
  baseUrl: string;
  dbPath: string;
  githubToken: string;
  githubClientId: string;
  githubClientSecret: string;
  sessionSecret: string;
  /** local development only: skip GitHub login and act as this handle */
  devUser: string | null;
  /** local development only (HUB_SETTLED_FIXTURE): a JSON file of synthetic settled files the Settled view serves instead of the hive's decisions/ folder (#565); never set in production */
  settledFixture?: string | null;
  production: boolean;
  /** shared secret voice hosts send as a Bearer token on /voice/ws; null disables the voice */
  voiceToken: string | null;
  /** Discord bot token (Fly secret) for the bug-channel intake (issue #377); null turns the intake off */
  discordToken: string | null;
  /** the Discord server (guild) id the bug channels are in, with DISCORD_BOT_TOKEN; null turns the intake off */
  discordGuildId: string | null;
}

export function loadConfig(path = process.env.HUB_CONFIG ?? "hub.config.json"): HubConfig {
  const c = JSON.parse(readFileSync(path, "utf8")) as HubConfig;
  if ("studio" in c) console.warn(`${path}: "studio" is ignored; the hub has one mode, the site's hive (#476). List the studio repo as an ordinary project if it should have a tab`);
  if ("owners" in c) console.warn(`${path}: "owners" is ignored; every roster member may change studio controls (#130)`);
  // a new hive (\`hive create\`, #335) has no projects yet: an empty list is fine when the hub serves a hive, which holds them
  const served = Array.isArray(c.hives) && c.hives.length > 0;
  if (!c.hiveName || !Array.isArray(c.projects) || (c.projects.length === 0 && !served)) throw new Error(`${path}: needs hiveName and projects`);
  const ids = new Set<string>();
  for (const p of c.projects) {
    if (!/^[a-z0-9-]+$/.test(p.id)) throw new Error(`${path}: project id "${p.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(p.id)) throw new Error(`${path}: duplicate project id "${p.id}"`);
    if (!/^[\w.-]+\/[\w.-]+$/.test(p.repo)) throw new Error(`${path}: project "${p.id}" repo must be owner/name`);
    if (!p.topicEnv) throw new Error(`${path}: project "${p.id}" needs topicEnv`);
    ids.add(p.id);
  }
  if (c.hives !== undefined) {
    if (!Array.isArray(c.hives)) throw new Error(`${path}: hives must be a list of owner/name`);
    const seen = new Set<string>();
    for (const h of c.hives) {
      if (typeof h !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(h)) throw new Error(`${path}: hive "${String(h)}" must be owner/name`);
      if (seen.has(h.toLowerCase())) throw new Error(`${path}: duplicate hive "${h}"`);
      seen.add(h.toLowerCase());
    }
  }
  if (c.hive !== undefined && !(c.hives ?? []).some((h) => h.toLowerCase() === String(c.hive).toLowerCase()))
    throw new Error(`${path}: hive "${String(c.hive)}" must be one of hives`);
  if (c.calls !== undefined) {
    const k = c.calls as unknown as Record<string, unknown> | null;
    if (typeof k !== "object" || k === null || typeof k.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(k.repo)) throw new Error(`${path}: calls.repo must be owner/name`);
    if (k.tab !== undefined && (typeof k.tab !== "string" || !/^[a-z0-9-]+$/.test(k.tab))) throw new Error(`${path}: calls.tab must be a tab id (lowercase letters, digits and dashes)`);
  }
  return c;
}

export function loadEnv(env = process.env): HubEnv {
  const production = env.NODE_ENV === "production";
  const devUser = !production && env.HUB_DEV_USER ? env.HUB_DEV_USER : null;
  const need = (k: string) => {
    const v = env[k];
    if (!v && !devUser) throw new Error(`missing env ${k}`);
    return v ?? "";
  };
  const port = Number(env.PORT ?? 8787);
  return {
    port,
    baseUrl: (env.HUB_BASE_URL ?? `http://localhost:${port}`).replace(/\/$/, ""),
    dbPath: env.HUB_DB ?? "hub.db",
    githubToken: env.GITHUB_TOKEN ?? need("GITHUB_TOKEN"),
    githubClientId: need("GITHUB_CLIENT_ID"),
    githubClientSecret: need("GITHUB_CLIENT_SECRET"),
    sessionSecret: devUser ? env.SESSION_SECRET || "dev-only-secret" : need("SESSION_SECRET"),
    devUser,
    settledFixture: !production && env.HUB_SETTLED_FIXTURE ? env.HUB_SETTLED_FIXTURE : null,
    production,
    voiceToken: env.HUB_VOICE_TOKEN || null,
    discordToken: env.DISCORD_BOT_TOKEN || null,
    discordGuildId: env.DISCORD_GUILD_ID || null,
  };
}
