// The model each job runs on (#428). The hive picks one per job in hive.json's `models` (set on the site); a job the file
// does not name runs on its default (DEFAULT_MODELS). A pass's job comes from its start reason, and a review pass is
// risky when a PR it reviews touches saves, networking or logins. Pure apart from the one `gh pr view` per PR a review
// pass checks.
import type { GhAs } from "./io/ghas.js";
import { settingOf, type HiveConfig, type HiveSettings, type JobModel, type ModelJob } from "./shared/config.js";
import type { TrackerSnapshot } from "./tracker.js";

/**
 * The newest model each alias should mean. The hive's settings name a family (haiku, sonnet, opus) and never a version, so
 * every hive run passes these to claude, which then maps the alias (in --model and in a subagent's model) to the newest
 * release even when the installed Claude Code has not moved its alias yet (Sonnet 5.6 shipped while `sonnet` still meant
 * 5.5). Passed as --settings, not the environment: a machine's own settings.json env (an old pin) beats the environment
 * but not --settings. Bump a line when a newer model ships; drop it once Claude Code's own alias has caught up.
 */
export const NEWEST_MODEL_ENV: Readonly<Record<string, string>> = {
  ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-6",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-6",
};

/** the claude arguments that make each family alias mean its newest model (NEWEST_MODEL_ENV) */
export const newestModelArgs = (): string[] => ["--settings", JSON.stringify({ env: NEWEST_MODEL_ENV })];

/** the job a session pass runs as: a wake that is only agent-channel messages, a review of a PR, a triagemaster or a developer pass */
export type PassJob = "wake" | "review" | "tmPass" | "devPass";

/** the job of a pass, from its start reason (wake.ts) and the account's role this pass */
export function passJob(role: "triagemaster" | "developer", why: string, messagesOnly: boolean): PassJob {
  if (messagesOnly) return "wake";
  if (/^PR [^ #]+#\d+ needs review/.test(why)) return "review";
  return role === "triagemaster" ? "tmPass" : "devPass";
}

/**
 * the words a risky area goes by: saves and persistence, networking and online play, logins, tokens and passwords.
 * Matched whole, never as a substring (server, author, saved, localStorage and tokenizer are not risky).
 */
const RISKY_WORDS = new Set([
  "save", "saves", "savegame", "persist", "persistence", "migration", "migrations", "network", "networking", "netcode", "online", "multiplayer",
  "socket", "websocket", "relay", "auth", "oauth", "login", "signin", "token", "tokens", "password", "credential", "credentials", "secret", "secrets",
]);

/** the lower-case words of a path or label: split on / . _ - space and camelCase (SaveGame -> save, game; sign-in -> sign, in) */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** true when a changed path or a label has a risky word, or two adjacent words that make one (save+game, sign+in, web+socket) */
export function isRiskyName(name: string): boolean {
  for (const seg of name.split(/[\\/\s]+/)) {
    const w = wordsOf(seg);
    if (w.some((x) => RISKY_WORDS.has(x))) return true;
    for (let i = 0; i + 1 < w.length; i++) if (RISKY_WORDS.has(w[i]! + w[i + 1]!)) return true;
  }
  return false;
}

/** the paths each PR changes, by repo#number@headSha: a PR's files do not change under one head commit */
const pathsCache = new Map<string, string[]>();
/** forget the cached paths (tests) */
export const clearPathsCache = (): void => pathsCache.clear();

/**
 * true when the PRs this pass will review touch a risky area (their labels, or the paths they change). A review pass
 * reviews its start reason's PR and the triagemaster pass reviews every unreviewed PR, so both check the same set: the
 * open PRs that are not drafts and carry neither review label. A PR whose paths cannot be read counts as risky; so does
 * an unreadable tracker for a review pass (a triagemaster pass with nothing known to review is not risky).
 */
export async function reviewIsRisky(
  gh: Pick<GhAs, "run">,
  login: string,
  hive: HiveConfig,
  tracker: TrackerSnapshot | null,
  job: "review" | "tmPass" = "review",
): Promise<boolean> {
  const unknown = job === "review";
  if (!tracker) return unknown;
  for (const p of hive.projects) {
    const s = tracker.projects[p.repo];
    if (!s || !s.ok) {
      if (unknown) return true;
      continue;
    }
    for (const pr of s.value.prs) {
      if (pr.isDraft || pr.labels.includes("review-passed") || pr.labels.includes("review-blocked")) continue;
      if (pr.labels.some(isRiskyName)) return true;
      const key = `${p.repo}#${pr.number}@${pr.headSha}`;
      let paths = pathsCache.get(key);
      if (!paths) {
        const r = await gh.run(login, ["pr", "view", String(pr.number), "-R", p.repo, "--json", "files"]);
        const got = r.ok ? changedPaths(r.value) : null;
        if (got === null) return true;
        paths = got;
        pathsCache.set(key, paths);
      }
      if (paths.some(isRiskyName)) return true;
    }
  }
  return false;
}

/** the paths in `gh pr view --json files` output, or null when the output is not that */
export function changedPaths(json: string): string[] | null {
  try {
    const files = (JSON.parse(json) as { files?: unknown })?.files;
    if (!Array.isArray(files)) return null;
    const out: string[] = [];
    for (const f of files) {
      const path = (f as { path?: unknown })?.path;
      if (typeof path !== "string") return null;
      out.push(path);
    }
    return out;
  } catch {
    return null;
  }
}

/** the model and effort for a pass of this job; risky only matters to a pass that reviews (a review pass, or a triagemaster pass with PRs to review) */
export function passSetting(settings: HiveSettings, job: PassJob, risky: boolean): JobModel {
  const key: ModelJob = job === "review" || (job === "tmPass" && risky) ? (risky ? "reviewRisky" : "reviewPass") : job;
  return settingOf(settings, key);
}
