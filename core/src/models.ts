// The model each job runs on (#428). The hive picks one per job in hive.json's `models` (set on the site); a job the file
// does not name runs on its default (DEFAULT_MODELS). A pass's job comes from its start reason, and a review pass is
// risky when a PR it reviews touches saves, networking or logins. Pure apart from the one `gh pr view` per PR a review
// pass checks.
import type { GhAs } from "./io/ghas.js";
import { settingOf, type HiveConfig, type HiveSettings, type JobModel, type ModelJob } from "./shared/config.js";
import type { TrackerSnapshot } from "./tracker.js";

/** the job a session pass runs as: a wake that is only agent-channel messages, a review of a PR, a triagemaster or a developer pass */
export type PassJob = "wake" | "review" | "tmPass" | "devPass";

/** the job of a pass, from its start reason (wake.ts) and the account's role this pass */
export function passJob(role: "triagemaster" | "developer", why: string, messagesOnly: boolean): PassJob {
  if (messagesOnly) return "wake";
  if (/^PR [^ #]+#\d+ needs review/.test(why)) return "review";
  return role === "triagemaster" ? "tmPass" : "devPass";
}

/**
 * a changed path or a label that names a risky area, matched case-insensitively: saves and persistence, networking and
 * online play, logins, tokens and passwords. Kept as one list so the rule is easy to read and to change.
 */
export const RISKY_RE = /save|persist|storage|database|migrat|network|online|multiplayer|socket|netcode|server|auth|login|logon|sign-?in|token|oauth|password|credential/i;
export const isRiskyName = (name: string): boolean => RISKY_RE.test(name);

/**
 * true when a PR that needs review touches a risky area (its labels, or the paths it changes). A PR whose paths cannot
 * be read, and a tracker that is missing or unreadable, count as risky: when the hive cannot tell, it uses the stronger model.
 */
export async function reviewIsRisky(gh: Pick<GhAs, "run">, login: string, hive: HiveConfig, tracker: TrackerSnapshot | null): Promise<boolean> {
  if (!tracker) return true;
  for (const p of hive.projects) {
    const s = tracker.projects[p.repo];
    if (!s || !s.ok) return true;
    for (const pr of s.value.prs) {
      if (pr.isDraft || pr.labels.includes("review-passed") || pr.labels.includes("review-blocked")) continue;
      if (pr.labels.some(isRiskyName)) return true;
      const r = await gh.run(login, ["pr", "view", String(pr.number), "-R", p.repo, "--json", "files"]);
      if (!r.ok) return true;
      const paths = changedPaths(r.value);
      if (paths === null || paths.some(isRiskyName)) return true;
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

/** the model and effort for a pass of this job; risky only matters to a review pass */
export function passSetting(settings: HiveSettings, job: PassJob, risky: boolean): JobModel {
  const key: ModelJob = job === "review" ? (risky ? "reviewRisky" : "reviewPass") : job;
  return settingOf(settings, key);
}
