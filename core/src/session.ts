// The session runner (spec section 9, module 12, #329): one child per account per hive, running headless `claude -p`
// passes back to back. Lessons carried over from hive-at-headless.sh, hive-keepalive.sh and hive-pass.sh:
//  - a pass ends at PASS_MAX_MS (2 h), or when its prompt changes (config or rules moved on), so it never runs on stale rules
//    (#124); its whole process tree is killed, so no child of claude survives the pass (2026-11-17: four loops at once);
//  - a worker still running when the session's last turn ends is waited for: `claude -p` would stop it after 10 minutes, so
//    that limit is off and the 2 h cap is the only one. A pass that said it is done (`hive pass-done`) and then prints
//    nothing for DONE_QUIET_MS is ended, so a forgotten background command does not hold the account (#687);
//  - when the runner starts, and before each pass, any pass of this account left running is ended, and none starts
//    while one survives, so that one account never runs two passes on a machine (#636);
//  - a pass that ends by itself in under SHORT_PASS_MS without the session saying it worked (`hive pass-done`) is a short
//    pass: claude exiting at once (CLI broke, 401, API down). A healthy idle pass also ends fast, so the done marker, not
//    the duration alone, decides (2026-12-02: three healthy idle passes dropped a working TM). SHORT_PASS_MAX in a row is
//    a crash loop: check A04 FAILs and the runner backs off instead of spinning;
//  - inherited CLAUDE* variables are dropped, so a runner started from inside a Claude session never inherits its config;
//  - the account's own gh login is the session's GitHub identity (no secret passing);
//  - a paused account runs no work passes, but one hand-over pass (#458) that unassigns its own tickets, with a comment on
//    each saying where it got to; nothing runs without the hub's live state (machines never decide on their own),
//    and the account an old live state names triagemaster starts nothing until the hub is heard again (#683);
//  - an account at its 5-hour or weekly stop starts no pass (claude -p exits at once when out of usage); a short pass
//    while the latest usage is at a stop is a limit, not a crash, and clears the crash state (#374);
//  - a session runs no pass without work (#373): every CHECK_MS it asks wake.ts whether the account has any, and starts a
//    pass the tick work appears; what it cannot tell (no fresh tracker snapshot) counts as work.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { passPluginDirs } from "./atlas.js";
import { TEAM_MEMORY_FILE, TEAM_MEMORY_HOW, TEAM_MEMORY_MAX_CHARS, TEAM_MEMORY_OLD_HOW } from "./shared/memory.js";
import { atlasOn, type HiveConfig, type HiveSettings } from "./shared/config.js";
import type { GhAs } from "./io/ghas.js";
import { expandHome, readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { slugDir } from "./paths.js";
import { TM_FRESH_MS, cutOffTm, isCurrentTm, type Launcher, type Live } from "./resolve.js";
import { DEFAULT_MAX_WORKERS, humanClaimed, promptStop, promptUsage, type Pace, type UsageRead } from "./pace.js";
import { promptUsages } from "./usage.js";
import { trackerFor } from "./tracker.js";
import { usageStop, workFor } from "./wake.js";
import { prHolders } from "./holder.js";
import { err, ok, type Result } from "./result.js";
import { scrub, sessionTokenEnv } from "./token.js";
import { tokenCommand } from "./io/tokenstore.js";
import { CHANNEL_LOOKBACK_MS, channelBlock, forAccount, readInbox } from "./channel.js";
import { passJob, passSetting, reviewIsRisky } from "./models.js";
import { lastResult, recordRun } from "./runlog.js";
import { absenceOf, absenceWords, absences, type Absence } from "./absence.js";
import type { Issue, TrackerSnapshot } from "./tracker.js";
import { loadHive as loadHiveConfig } from "./config/load.js";

export const PASS_MAX_MS = 2 * 3600_000;
export const CHECK_MS = 60_000;
/** a pass that said it is done and whose log has not grown for this long is over: only something it left running holds it (#687) */
export const DONE_QUIET_MS = 10 * 60_000;
const DONE_QUIET_WHY = `pass said it is done and has been silent for ${DONE_QUIET_MS / 60_000} min`;
/** how much of the log's end is compared to see whether it grew */
const LOG_END_BYTES = 4096;
export const SHORT_PASS_MS = 60_000;
export const SHORT_PASS_MAX = 3;
export const BETWEEN_PASSES_MS = 30_000;
export const BACKOFF_MAX_MS = 15 * 60_000;
/** how long a leftover pass is waited for before the runner gives up until the next tick (#636) */
export const LEFTOVER_GRACE_MS = 10_000;
const LEFTOVER_CHECK_MS = 1000;
const PROMPT_FLAG = "--append-system-prompt-file";

export const sessionId = (hive: string, login: string) => `session:${hive}:${login}`;

export interface SessionState {
  passStartedAt: number | null;
  /** consecutive short passes */
  short: number;
  crashLoop: boolean;
  backoffMs: number;
  last: { endedAt: number; code: number | null; why: string | null; seconds: number } | null;
  /** why no pass is running right now, when none is */
  idleWhy: string | null;
  /** the standing work (wake.ts keys) when the last pass started (#373); absent in older state files */
  wakeKeys?: string[] | null;
  /** when the last pass built its start message: agent-channel messages received after it are new (#383); absent before the first pass */
  inboxSeen?: number | null;
  /** why the running pass started (wake.ts), for the machine's activity (#423); null between passes, absent in older state files */
  passWhy?: string | null;
  /** hand-over passes run since the account was paused with tickets still assigned (#458); reset when it holds none or is unpaused */
  handoverTries?: number;
}

/** hand-over passes tried before the account is left to the triagemaster's sweep (#458) */
export const HANDOVER_TRIES = 2;

/** what a paused account still holds: its open assigned tickets and its open PRs, across the hive's projects (#458) */
export function heldItems(t: TrackerSnapshot | null, login: string): { repo: string; number: number; kind: "ticket" | "PR" }[] {
  if (!t) return [];
  const me = login.toLowerCase();
  const out: { repo: string; number: number; kind: "ticket" | "PR" }[] = [];
  for (const [repo, s] of Object.entries(t.projects)) {
    if (!s.ok) continue;
    // a ticket under a human claim is the member's, not the account's to hand over (ADR 0004)
    for (const is of s.value.issues as Issue[]) if (is.assignees.some((a) => a.toLowerCase() === me) && !humanClaimed(is.labels)) out.push({ repo, number: is.number, kind: "ticket" });
    for (const pr of s.value.prs) if (prHolders(pr, s.value.issues).includes(me)) out.push({ repo, number: pr.number, kind: "PR" });
  }
  return out;
}

/** the start message of a hand-over pass: the items found by the tracker, so the prompt stays the same while the list shrinks */
export function handoverStart(login: string, items: ReturnType<typeof heldItems>): string {
  return [
    "Start your hand-over pass now.",
    `Your account was turned off on the site. Still held by ${login}:`,
    ...items.map((x) => `- ${x.kind} ${x.repo}#${x.number}`),
  ].join("\n");
}

/** the pass did all it set out to: it exited by itself with 0, or was ended silent after it said it was done (#687) */
const endedClean = (last: NonNullable<SessionState["last"]>): boolean => (last.code === 0 && last.why === null) || last.why === DONE_QUIET_WHY;

export interface SessionFiles {
  state: string;
  done: string;
  prompt: string;
  log: string;
}

export function sessionFiles(p: Paths, hive: string, login: string): SessionFiles {
  const base = join(p.cache, `session.${slugDir(hive)}.${login}`);
  return { state: `${base}.json`, done: `${base}.done`, prompt: `${base}.prompt.md`, log: join(p.logs, `session.${slugDir(hive)}.${login}.log`) };
}

export function readSession(io: Io, f: SessionFiles): SessionState {
  const r = readJson<SessionState>(io, f.state);
  return r.ok && r.value ? r.value : { passStartedAt: null, short: 0, crashLoop: false, backoffMs: 0, last: null, idleWhy: null };
}

export interface PromptInput {
  login: string;
  hive: HiveConfig;
  live: Live | null;
  doneCmd: string;
  /** the plugin's rules (core/plugin/rules/hive.md), which come first */
  rules: string;
  /** pace and usage of the accounts this machine has snapshots for (#333); an account without one reads "not reported" */
  usage?: Record<string, { pace: Pace; usage: UsageRead }>;
  /** the team memory (memory.md in the config repo, #385); null or absent when there is none: the prompt gets no section */
  memory?: string | null;
  /** the `hive msg` command line the agent channel runs (channel.ts, #383); absent: the prompt names no channel command */
  msgCmd?: string;
  /** the `hive settled` command line (#565), named once and statically, never with log content, so the fingerprint never moves with the log; absent: the prompt names no settled command */
  settledCmd?: string;
  /** the `hive memory` command line (#596), static like the others; absent: the team memory section says `hive memory` */
  memoryCmd?: string;
  /** build the text a running pass is fingerprinted on (#512): only what changes the session's job (rules, config, team memory, role,
   * hand-over) and this account's own weekly, 5-hour or paused stop. Headroom does not end a pass: not this account's max workers
   * (pace flips it with the pass's own token use), not another account's usage or stop, and not the machine throttle.
   * (audit 2026-12-09: 20 of 110 passes were killed mid-work on prompt changes) */
  forFingerprint?: boolean;
  /** a project's canonical GitHub name (`full_name`) where it differs from the configured one (#577): GitHub search finds nothing
   * under the old name of a moved repo, so the prompt names the one to search with. Left out of the fingerprint (it is looked up, and a failed lookup must not end a pass). */
  canonical?: Record<string, string>;
  /** the clock, for how old `live` is (#683) and the accounts that are absent (#458); without it the prompt names no triagemaster and marks no account absent */
  now?: number;
  /** this pass is the account's hand-over (#458): it was turned off on the site and must give its work back */
  handover?: boolean;
}

/** an account's worker cap when its accounts/<login>.json sets none (the old hive's default, rule 3); pace owns it */
export { DEFAULT_MAX_WORKERS };

const usageWords = (i: PromptInput, login: string) => {
  const u = i.usage?.[login];
  if (i.forFingerprint) {
    // only this account's own stop; the machine throttle is shared and moves with the pass's own load, so it reads as no stop
    if (login !== i.login) return "";
    const stop = u ? promptStop(u.pace) : "no stop";
    return stop === "machine throttled" ? "no stop" : stop;
  }
  return u ? promptUsage(u.pace, u.usage) : "usage not reported yet (unknown)";
};

export { TEAM_MEMORY_FILE, TEAM_MEMORY_MAX_CHARS };

/** memory.md from the config clone: null when the file is missing or blank, so the prompt gets no team memory section */
export function readTeamMemory(io: Io, p: Paths, hive: string): Result<string | null> {
  const path = join(p.config(hive), TEAM_MEMORY_FILE);
  if (!io.exists(path)) return ok(null);
  const r = io.readFile(path);
  if (!r.ok) return r;
  return ok(r.value.trim() ? r.value : null);
}

/** an older hive's header tells a session to open a PR, and no command changes the header: a prompt says the current way */
const currentHow = (text: string) => text.replace(TEAM_MEMORY_OLD_HOW, TEAM_MEMORY_HOW);

/** the memory as a prompt shows it: the whole file, or its whole lines under the cap, then a note that the rest is cut */
export function memoryText(text: string, max = TEAM_MEMORY_MAX_CHARS): string {
  const body = text.trim();
  if (body.length <= max) return currentHow(body);
  const cut = body.slice(0, max);
  const lastLine = cut.lastIndexOf("\n");
  const shown = (lastLine > 0 ? cut.slice(0, lastLine) : cut).trimEnd();
  return `${currentHow(shown)}\n\n[${TEAM_MEMORY_FILE} is ${body.length} characters, over the ${max}-character cap: the rest is not in any session's prompt. Shorten it: replace or remove stale lines with \`hive memory\`.]`;
}

/** how a session adds one preference with the command `cmd` (#596) */
const memoryAdd = (cmd: string, hive: string) => `\`${cmd} add --in ${hive} --text-file <f> --by <the GitHub login of the member who said it> --source <the comment's URL, or chat>\``;

/** the team memory section of a pass's prompt, and how a session changes it (#385, #596); `cmd` is the `hive memory` command line */
export function teamMemorySection(hive: string, text: string, cmd = "hive memory"): string {
  return [
    `# Team memory (${TEAM_MEMORY_FILE} in the config repo ${hive})`,
    "The team's standing preferences for how the hive works, learned from the devs' feedback. Follow them unless the hive rules or a project's rules say otherwise. Keep this file to standing preferences: answers to Decisions and members' product calls go in the settled log (rules, section 2, item 10), not here, and when a line here and a settled entry disagree, the newer confirmed settled entry wins.",
    memoryText(text),
    `To add a line: when a member gives feedback that applies to the whole team, write the preference (one line, no date or name) to a file under ./work/<your login>/ with a quoted heredoc (\`<<'EOF'\`) and run ${memoryAdd(cmd, hive)}. The hub adds the dated line to ${TEAM_MEMORY_FILE} on the config repo's default branch for you and tells the team in the studio chat: never open a PR to the config repo and never edit ./config. To change or drop a stale line, first write that whole line, as the file has it, to a file with a quoted heredoc too (never put it on the command line: an apostrophe in it ends the quoting, and backticks in it then run). Change it by adding its replacement with \`--replaces-file <f>\`; drop it with \`${cmd} remove --in ${hive} --line-file <f>\`. Each change ends every running pass in the hive and the hub allows only a few a day, so change it rarely, and as the last step of your pass. Do not keep a private copy that contradicts it.`,
  ].join("\n\n");
}

/** each project's canonical GitHub name where it differs from the configured one (#577); a repo that cannot be read is left out, and only answers are cached */
export async function canonicalNames(gh: GhAs, login: string, repos: string[], cache: Map<string, string>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const repo of repos) {
    let full = cache.get(repo);
    if (!full) {
      const r = await gh.api(login, `repos/${repo}`, "--jq", ".full_name");
      const v = r.ok ? r.value.trim() : "";
      if (/^[^/\s]+\/[^/\s]+$/.test(v)) {
        full = v;
        cache.set(repo, v);
      }
    }
    if (full && full.toLowerCase() !== repo.toLowerCase()) out[repo] = full;
  }
  return out;
}

/** the appended system prompt for one pass: the hive rules from the plugin, then this pass's context (spec section 9) */
export function buildPrompt(i: PromptInput): string {
  // an unknown age reads as old, never as current
  const role = i.handover ? "hand-over" : isCurrentTm(i.live, i.login, i.now ?? Infinity) ? "triagemaster" : "developer";
  const me = i.hive.accounts[i.login];
  const projects = i.hive.projects
    .map((p, n) => {
      const now = i.forFingerprint ? undefined : i.canonical?.[p.repo];
      const moved = now && now.toLowerCase() !== p.repo.toLowerCase() ? ` (GitHub now names it ${now}: use that name in every \`-R\` of a \`gh\` command, because a search or a filtered list (\`--search\`, \`--label\`, \`--author\`, \`--assignee\`, \`--draft\`, \`--state merged\`) finds nothing under the old one; a member can update the project list on the site)` : "";
      const head = `${n + 1}. ${p.repo}${moved}${p.paused ? " (paused: triage only, no new work; reviewed PRs still merge)" : ""}, ticket-maker mode ${p.ticketMaker}`;
      const rules = Object.entries(p.rules).map(([k, v]) => `   - ${k}: ${v}`);
      return rules.length ? `${head}\n   project rules (these win over the hive rules for this project, except section 1):\n${rules.join("\n")}` : head;
    })
    .join("\n");
  const accounts = Object.entries(i.hive.accounts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([login, a]) => {
      const gone: Absence | null = i.now === undefined ? null : absenceOf(i.hive, i.live, login, i.now);
      const state = gone ? `: ${absenceWords(gone, i.hive, !!i.forFingerprint)}` : a.paused ? ": paused (assign nothing)" : `: max workers ${a.maxWorkers ?? DEFAULT_MAX_WORKERS}`;
      const words = usageWords(i, login);
      return `- ${login}${state}${words ? `; ${words}` : ""}`;
    })
    .join("\n");
  const memory = i.memory && i.memory.trim() ? teamMemorySection(i.hive.id, i.memory, i.memoryCmd) : null;
  return [
    i.rules.trim(),
    "---",
    ...(memory ? [memory, "---"] : []),
    "# This pass",
    `You are the Claude Hive session for account ${i.login} in the hive "${i.hive.settings.name}" (config repo ${i.hive.id}). Your role this pass: ${role}.`,
    `You run headless and unattended: never use AskUserQuestion.`,
    buildModeLine(i.hive.settings),
    ...(i.handover
      ? [
          `This pass is your HAND-OVER (rules, section 4, item 7): the hive's owner turned your account off on the site. Start no ticket, no worker and no review. The start message lists what you still hold. For each ticket and PR: push every work-in-progress branch (never to a default branch); comment on it with where it got to (the branch, the PR if any, the last push) and what is next, so whoever takes it continues from the existing branch or PR; for a ticket, remove yourself as assignee (\`gh issue edit <n> -R <repo> --remove-assignee ${i.login}\`) and send \`${i.msgCmd ?? "hive msg"} send RELEASE "#<n>"\`; leave your own open PRs open. Check each unassign took. Then run the done command.`,
        ]
      : []),
    `Your environment may hold a Claude sign-in token (CLAUDE_CODE_OAUTH_TOKEN). Never print, echo, log, commit, paste or send it anywhere (no \`env\`, \`printenv\`, \`set\`, no reading /proc/*/environ), and never put an environment dump in a PR, issue, comment, report or message.`,
    // pace's max workers for this account now (#333): 0 at a stop, 1 while AHEAD or UNKNOWN
    // left out of the fingerprint form (#512): it is headroom, and it moves with the pass's own token use
    ...(i.forFingerprint ? [] : [`Your max workers: ${i.usage?.[i.login]?.pace.maxWorkers ?? me?.maxWorkers ?? DEFAULT_MAX_WORKERS}.`]),
    `Projects, in priority order:\n${projects}`,
    `Accounts:\n${accounts || "- none listed in the config repo"}`,
    // its own line, because an account without a file in the config repo is not in the list (#689). Left out of the
    // fingerprint form: a member adding the scope must not end running passes
    ...(!i.forFingerprint && i.live?.noWorkflowScope?.length ? [`${noWorkflowScopeLine(i.live.noWorkflowScope)} (hive-triage, Assigning).`] : []),
    `Each project's main checkout is ./projects/<owner>__<repo>. Make every worktree under ./work/${i.login}/.`,
    `The done command: end every pass, including one with nothing to do, by running \`${i.doneCmd}\`. It tells the runner the pass worked, so a short idle pass is never counted as a crash. Run it last, when no worker or background command of yours is still running: once it has run, a pass that prints nothing for ${DONE_QUIET_MS / 60_000} minutes is ended.`,
    `The runner ends a pass after ${PASS_MAX_MS / 3600_000} hours, or at once when the hive's rules, config, team memory or your role change, or your own account reaches its weekly or 5-hour stop (your max workers, other accounts' usage and stops, and the machine throttle moving do not end it); the next pass starts fresh from GitHub. Keep work resumable: push work in progress and say on the ticket or PR where it stands before you start the next long step.`,
    ...(i.msgCmd
      ? [`The agent channel (rules, section 6): \`${i.msgCmd} send <ASK|ANSWER|CLAIM|RELEASE|INFO> [--to <login|tm>] [--ref <id>] <text>\` reaches the other accounts of this hive; \`${i.msgCmd} inbox\` lists what reached you in the last 2 hours.`]
      : []),
    // with no memory yet there is no Team memory section to say how the first line is added (#596)
    ...(i.memoryCmd && !memory
      ? [`There is no team memory yet (${TEAM_MEMORY_FILE} in the config repo). When a member gives feedback that applies to the whole team, add the first line: write it to a file with a quoted heredoc and run ${memoryAdd(i.memoryCmd, i.hive.id)}; never open a PR to the config repo.`]
      : []),
    ...(i.settledCmd
      ? [`The settled decisions log (rules, section 2, item 10): search it before you ask a member anything, with \`${i.settledCmd} search <words…> --in ${i.hive.id}\` (add \`--project <owner/repo>\`); \`${i.settledCmd} show <ref>\` reads one entry. Record an answer that reached the hive outside the hub with \`${i.settledCmd} add --question-file <f> --answer-file <f> --by <login> --source <url> --project <owner/repo> --in ${i.hive.id}\`, the files written with a quoted heredoc.`]
      : []),
  ].join("\n\n");
}

/** which accounts cannot take a workflow ticket (#689); the pass prompt and the chat prompt each end the sentence */
export const noWorkflowScopeLine = (logins: string[]) =>
  `No workflow scope: ${logins.join(", ")}. GitHub refuses their pushes of any change under .github/workflows/, so no ticket that changes a file there goes to them`;

/** the pass's build mode (#550): Atlas only when the hive turned it on */
export function buildModeLine(settings: HiveSettings): string {
  return atlasOn(settings)
    ? "Build mode: Atlas (rules, section 2, item 3): build every ticket with /atlas-implement."
    : "Build mode: plain (rules, section 2, item 3): Atlas is off for this hive, so never run an /atlas-* command.";
}

export const PLUGIN_RULES = "rules/hive.md";
/** the guard hook's compiled file, relative to the plugin folder (hooks/hooks.json names the same path) */
export const PLUGIN_GUARD = "../dist/plugin/guard.js";

/** the plugin's rules, or why the plugin is not complete enough to run a session with (no rules, no guard: no pass) */
export function loadPlugin(io: Io, pluginDir: string): Result<string> {
  const rules = io.readFile(join(pluginDir, PLUGIN_RULES));
  if (!rules.ok) return err(`the hive rules cannot be read: ${rules.error}`);
  if (!rules.value.trim()) return err(`the hive rules file ${join(pluginDir, PLUGIN_RULES)} is empty`);
  for (const f of ["hooks/hooks.json", ".claude-plugin/plugin.json", PLUGIN_GUARD])
    if (!io.exists(join(pluginDir, f))) return err(`the hive plugin has no ${join(pluginDir, f)}`);
  return ok(rules.value);
}

/** a command line as a shell reads it: words with spaces in double quotes (the session's done and msg commands, the chat's allowed ones) */
export const cmdLine = (parts: string[]): string => parts.map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(" ");

export const fingerprint = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * Whether a command line is a pass that was given `promptFile` (#636): the exact path after the flag, spaces and all
 * (Windows quotes it then). Only the last flag counts: the start message comes before it and may quote one.
 */
export function isPassOf(command: string, promptFile: string): boolean {
  const at = command.lastIndexOf(`${PROMPT_FLAG} `);
  if (at < 0) return false;
  const rest = command.slice(at + PROMPT_FLAG.length + 1);
  return [promptFile, `"${promptFile}"`].some((x) => rest === x || rest.startsWith(`${x} `));
}

/**
 * End every pass of this account left running on this machine (#636): one a daemon's stop missed, or whose runner was
 * killed. Returns why no pass may start, or null. A process list that cannot be read stops no work.
 */
async function endLeftoverPasses(io: Io, promptFile: string, login: string, log: (s: string) => void): Promise<string | null> {
  const find = async (): Promise<Result<number[]>> => {
    const r = await io.processes();
    return r.ok ? ok(r.value.filter((x) => x.pid !== io.pid && isPassOf(x.command, promptFile)).map((x) => x.pid)) : r;
  };
  const first = await find();
  if (!first.ok) {
    log(`session ${login}: cannot look for a leftover pass: ${first.error}`);
    return null;
  }
  let left = first.value;
  if (!left.length) return null;
  const found = left.join(", ");
  for (const pid of left) {
    const k = io.killTree(pid);
    if (!k.ok) log(`session ${login}: ${k.error}`);
  }
  for (let waited = 0; waited < LEFTOVER_GRACE_MS; waited += LEFTOVER_CHECK_MS) {
    await io.sleep(LEFTOVER_CHECK_MS);
    const now = await find();
    // a list that cannot be read now does not show that they ended
    left = now.ok ? now.value : left.filter((pid) => io.alive(pid));
    if (!left.length) {
      log(`session ${login}: ended a leftover pass (pid ${found}) before starting`);
      return null;
    }
  }
  return `a leftover pass is still running (pid ${left.join(", ")}): no new pass until it ends`;
}

export interface LoopOptions {
  hive: string;
  login: string;
  /** where the session runs: the hive's folder (projects/ and work/ under it) */
  cwd: string;
  claudeConfigDir: string;
  pluginDir: string;
  /** the `hive` command line, for `hive pass-done` */
  cliCmd: string[];
  gh: GhAs;
  /** reads the current config and live state before every pass and every check; null config = do not run */
  current: () => { hive: HiveConfig | null; live: Live | null; why: string | null };
  log: (s: string) => void;
  /** tests: stop after this many passes */
  maxPasses?: number;
}

import { configDirEnv } from "./configdir.js";
import { newestModelArgs } from "./newest.js";
export { configDirEnv };

/**
 * What the session loop reads before every pass and while one runs. A paused account is NOT idle here (#458): it still gets
 * its live state, because the loop itself reads `paused` from the config and runs the one hand-over pass.
 */
export function sessionCurrent(io: Io, p: Paths, hive: string, login: string): { hive: HiveConfig | null; live: Live | null; why: string | null } {
  const cfg = loadHiveConfig(io, p, hive);
  if (!cfg.ok) return { hive: null, live: null, why: `config unreadable: ${cfg.error}` };
  const live = readJson<Live>(io, p.live(hive));
  if (!live.ok) return { hive: cfg.value, live: null, why: "no live state from the hub" };
  return { hive: cfg.value, live: live.value, why: null };
}

export async function runSessionLoop(io: Io, p: Paths, o: LoopOptions): Promise<void> {
  const f = sessionFiles(p, o.hive, o.login);
  // read at every prompt build, so a memory.md change the daemon synced ends the running pass like any other prompt change (#385)
  const memoryOf = () => {
    const m = readTeamMemory(io, p, o.hive);
    return m.ok ? m.value : null;
  };
  /** no pass this tick: record why, say it once, and wait */
  const idle = async (st: SessionState, why: string) => {
    const changed = st.idleWhy !== why;
    st.idleWhy = why;
    writeJson(io, f.state, st);
    if (changed) o.log(`session ${o.login}: no pass: ${why}`);
    await io.sleep(CHECK_MS);
  };
  // false: a leftover pass survives, so this tick starts nothing (it has said why and waited)
  const noLeftover = async (st: SessionState): Promise<boolean> => {
    const why = await endLeftoverPasses(io, f.prompt, o.login, o.log);
    if (!why) return true;
    await idle(st, why);
    return false;
  };
  let passes = 0;
  // an orphan appears when a runner dies, so the next runner looks at once, work or not: an idle, paused or out-of-usage
  // account must not keep one running past its cap and stops (#636)
  let swept = false;
  for (;;) {
    if (o.maxPasses !== undefined && passes >= o.maxPasses) return;
    const st = readSession(io, f);
    if (!swept) {
      if (!(await noLeftover(st))) continue;
      swept = true;
    }
    const cur = o.current();
    if (!cur.hive || cur.why) {
      st.idleWhy = cur.why ?? "config unreadable";
      writeJson(io, f.state, st);
      await io.sleep(CHECK_MS);
      continue;
    }
    // cut off while triagemaster (#683): start nothing until the hub is heard again. A hand-over is not the role's work
    const me = cur.hive.accounts[o.login];
    const cutOff = (live: Live | null) => !me?.paused && !!live && cutOffTm(live, o.login, io.now());
    const waitForHub = `waiting for the hub: this account was the triagemaster when it was last heard from, over ${TM_FRESH_MS / 60_000} minutes ago`;
    if (cutOff(cur.live)) {
      await idle(st, waitForHub);
      continue;
    }
    // out of usage (#374): claude -p would exit at once, which is no crash. Start nothing, and forget old short passes.
    const outOfUsage = usageStop(promptUsages(io, p, cur.hive, o.login)[o.login]?.pace ?? null, io.now());
    if (outOfUsage) {
      const why = `out of usage: ${outOfUsage}`;
      const changed = st.idleWhy !== why;
      Object.assign(st, { short: 0, crashLoop: false, backoffMs: 0, idleWhy: why });
      writeJson(io, f.state, st);
      if (changed) o.log(`session ${o.login}: no pass: ${why}`);
      await io.sleep(CHECK_MS);
      continue;
    }
    if (st.backoffMs > 0) {
      st.idleWhy = `backing off ${Math.round(st.backoffMs / 1000)} s after ${st.short} short pass(es)`;
      writeJson(io, f.state, st);
      await io.sleep(st.backoffMs);
    }
    const plugin = loadPlugin(io, o.pluginDir);
    if (!plugin.ok) {
      st.idleWhy = plugin.error;
      writeJson(io, f.state, st);
      await io.sleep(CHECK_MS);
      continue;
    }
    // keep the snapshot fresh ourselves: an idle session must not depend on anything else refreshing it (stale = fail open = a pass)
    const tracker = await trackerFor(io, p, o.hive, cur.hive.projects.map((x) => x.repo), o.login, undefined, o.log);
    const usage = promptUsages(io, p, cur.hive, o.login);
    // the agent channel (#383): what reached this account since its last pass started; an addressed message is work
    const since = st.inboxSeen ?? io.now() - CHANNEL_LOOKBACK_MS;
    // the backoff sleep and the lookups above can outlast TM_FRESH_MS: judged on the reading taken at the top, the role would
    // read as lost every time round, and after three short passes no pass would start again
    const isTm = isCurrentTm(o.current().live, o.login, io.now());
    const mail = forAccount(readInbox(io, p, o.hive), { login: o.login, isTm, since, until: io.now() });
    const role = isTm ? "triagemaster" : "developer";
    // a paused account (#458) runs no work: one hand-over pass gives its tickets back, then it idles
    const handover = !!cur.hive.accounts[o.login]?.paused;
    const held = handover ? heldItems(tracker, o.login) : [];
    if ((!handover || held.length === 0) && st.handoverTries) st.handoverTries = 0;
    const wake = handover
      ? held.length === 0
        ? { work: false, why: "paused: nothing to hand over", keys: [] as string[] }
        : (st.handoverTries ?? 0) >= HANDOVER_TRIES
          ? { work: false, why: `paused: the hand-over pass is over, ${held.length} item(s) left for the triagemaster`, keys: [] as string[] }
          : { work: true, why: `hand-over: ${held.length} ticket(s) and PR(s) to give back`, keys: [] as string[] }
      : workFor({
          login: o.login,
          role,
          hive: cur.hive,
          tracker,
          pace: usage[o.login]?.pace ?? null,
          last: st.last ? { endedAt: st.last.endedAt, clean: endedClean(st.last), keys: st.wakeKeys ?? null } : null,
          messages: mail.wake,
          now: io.now(),
          absence: absences(cur.hive, cur.live, io.now()),
        });
    if (!wake.work) {
      const changed = st.idleWhy !== wake.why;
      st.idleWhy = wake.why;
      writeJson(io, f.state, st);
      if (changed) o.log(`session ${o.login}: no pass: ${wake.why}`);
      await io.sleep(CHECK_MS);
      continue;
    }
    // before the prompt is rewritten and the log rotated: both are still the leftover pass's (#636)
    if (!(await noLeftover(st))) continue;
    // the runner lives for days: a token cached from before a `gh auth refresh` would push without the new scope (#689)
    o.gh.forget(o.login);
    // the pass's model and effort are the hive's choice for its job (#428); read now, so the next pass picks up a change made on the site
    const job = passJob(role, wake.why, wake.messagesOnly === true);
    const setting = passSetting(cur.hive.settings, job, (job === "review" || job === "tmPass") && (await reviewIsRisky(o.gh, o.login, cur.hive, tracker, job)));
    o.log(`session ${o.login}: starting pass: ${wake.why} (model ${setting.model}, effort ${setting.effort})`);
    const doneCmd = cmdLine([...o.cliCmd, "pass-done", o.hive, o.login]);
    const msgCmd = cmdLine([...o.cliCmd, "msg"]);
    const settledCmd = cmdLine([...o.cliCmd, "settled"]);
    const memoryCmd = cmdLine([...o.cliCmd, "memory"]);
    const memory = readTeamMemory(io, p, o.hive);
    if (!memory.ok) o.log(`session ${o.login}: team memory unreadable, this pass runs without it: ${memory.error}`);
    // looked up again each pass, so a repo moved while the runner is up is noticed by the next one
    const canonical = await canonicalNames(o.gh, o.login, cur.hive.projects.map((x) => x.repo), new Map());
    // the lookups above can take minutes: the prompt, its fingerprint and the start message go by one reading of the hub,
    // taken now, and a role that moved meanwhile is decided again from the top
    const live = o.current().live;
    const at = io.now();
    if (cutOff(live)) {
      await idle(st, waitForHub);
      continue;
    }
    if (!live || isCurrentTm(live, o.login, at) !== isTm) {
      await idle(st, "the hub's live state moved while the pass was being prepared: deciding again");
      continue;
    }
    const prompt = buildPrompt({ login: o.login, hive: cur.hive, live, doneCmd, msgCmd, settledCmd, memoryCmd, rules: plugin.value, usage, memory: memoryOf(), now: at, handover, canonical });
    const fp0 = fingerprint(buildPrompt({ login: o.login, hive: cur.hive, live, doneCmd, msgCmd, settledCmd, memoryCmd, rules: plugin.value, usage, memory: memoryOf(), forFingerprint: true, now: at, handover }));
    // the messages go in the start message, not the prompt: one arriving mid-pass must not end the pass (#383)
    const passAt = io.now();
    const startMsg = [handover ? handoverStart(o.login, held) : "Start your pass now.", channelBlock(forAccount(readInbox(io, p, o.hive), { login: o.login, isTm, since, until: passAt }).shown)]
      .filter(Boolean)
      .join("\n\n");
    const wrote = io.writeFile(f.prompt, prompt);
    if (!wrote.ok) {
      st.idleWhy = `cannot write the prompt: ${wrote.error}`;
      writeJson(io, f.state, st);
      await io.sleep(CHECK_MS);
      continue;
    }
    const ghEnv = await o.gh.envFor(o.login);
    if (!ghEnv.ok) {
      st.idleWhy = `no GitHub login for ${o.login} on this machine: ${ghEnv.error}`;
      writeJson(io, f.state, st);
      await io.sleep(CHECK_MS);
      continue;
    }
    // one log per pass (#423): the stream-json of this pass goes to the session's log, the previous pass's to <log>.1, so a
    // log never grows across passes and the machine's activity reads the current pass from the log's end
    if (io.exists(f.log)) {
      const rotated = io.rename(f.log, `${f.log}.1`);
      if (!rotated.ok) o.log(`session ${o.login}: could not move the last pass's log aside, this pass appends to it: ${rotated.error}`);
    }
    // the account's long-lived sign-in (#426); a stored one that cannot be read is said (never its value) and the pass uses the normal login
    const tok = await sessionTokenEnv(io, p, o.login);
    if (tok.problem) o.log(`session ${o.login}: long-lived token not used: ${tok.problem}`);
    const startedAt = io.now();
    st.passStartedAt = startedAt;
    st.idleWhy = null;
    st.wakeKeys = wake.keys;
    st.passWhy = wake.why;
    st.inboxSeen = passAt;
    writeJson(io, f.state, st);
    // plugins the account's own state may not load into a `-p` session (#575): Atlas and mattpocock-skills by path
    const extra = passPluginDirs(io, o.claudeConfigDir, [o.cwd], atlasOn(cur.hive.settings));
    if (extra.problem) o.log(`session ${o.login}: ${extra.problem}`);
    const run = io.start(
      "claude",
      // stream-json (#423): the pass's log holds each step as it happens, so the machine's activity can show the latest ones
      ["-p", startMsg, "--model", setting.model, "--effort", setting.effort, "--append-system-prompt-file", f.prompt, "--plugin-dir", o.pluginDir, ...extra.dirs.flatMap((d) => ["--plugin-dir", d]), "--dangerously-skip-permissions", "--output-format", "stream-json", "--verbose", ...newestModelArgs(io, p)],
      {
        cwd: o.cwd,
        logFile: f.log,
        dropEnvPrefix: "CLAUDE",
        env: { ...ghEnv.value, ...configDirEnv(io, o.claudeConfigDir), ...tok.env, HIVE_SESSION: sessionId(o.hive, o.login), CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" },
      },
    );
    passes++;
    let code: number | null = null;
    let why: string | null = null;
    if (!run.ok) {
      code = -1;
      o.log(`session ${o.login}: could not start claude: ${run.error}`);
    } else {
      let ended = false;
      run.value.exited.then((c) => {
        ended = true;
        code = c;
      });
      // let an exit that already happened register before the first check (claude that dies on start)
      await Promise.resolve();
      let logEnd = "";
      let grewAt = startedAt;
      while (!ended) {
        await Promise.race([run.value.exited, io.sleep(CHECK_MS)]);
        if (ended) break;
        const end = io.tail(f.log, LOG_END_BYTES);
        if (end.ok && end.value !== logEnd) {
          logEnd = end.value;
          grewAt = io.now();
        }
        const said = readJson<number>(io, f.done);
        const quietSince = said.ok && typeof said.value === "number" && said.value >= startedAt ? Math.max(said.value, grewAt) : null;
        if (io.now() - startedAt >= PASS_MAX_MS) why = `pass reached the ${PASS_MAX_MS / 3600_000} h cap`;
        else if (quietSince !== null && io.now() - quietSince >= DONE_QUIET_MS) why = DONE_QUIET_WHY;
        else {
          const now = o.current();
          const rulesNow = loadPlugin(io, o.pluginDir);
          if (now.why) why = `stopping: ${now.why}`;
          else if (!rulesNow.ok) why = `stopping: ${rulesNow.error}`;
          else if (now.hive && fingerprint(buildPrompt({ login: o.login, hive: now.hive, live: now.live, doneCmd, msgCmd, settledCmd, memoryCmd, rules: rulesNow.value, usage: promptUsages(io, p, now.hive, o.login), memory: memoryOf(), forFingerprint: true, now: io.now(), handover: !!now.hive.accounts[o.login]?.paused })) !== fp0)
            why = "the hive's rules, config or role changed";
        }
        if (why) {
          o.log(`session ${o.login}: ending pass: ${why}`);
          const k = io.killTree(run.value.pid);
          if (!k.ok) o.log(`session ${o.login}: ${k.error}`);
          code = await run.value.exited;
          break;
        }
      }
    }
    // whatever the pass printed, the token is not left in its log (#426)
    const scrubbed = scrubLog(io, f.log, tok.token);
    if (!scrubbed.ok) o.log(`session ${o.login}: ${scrubbed.error}`);
    const endedAt = io.now();
    // token accounting: the pass's turns, usage and cost outlive its rotated log
    const rec = recordRun(io, p, { at: startedAt, kind: "pass", hive: o.hive, login: o.login, job, model: setting.model, effort: setting.effort, seconds: Math.round((endedAt - startedAt) / 1000), ended: why, ...lastResult(io, f.log) });
    if (rec) o.log(`session ${o.login}: ${rec}`);
    const seconds = Math.round((endedAt - startedAt) / 1000);
    const doneAt = readJson<number>(io, f.done);
    const worked = doneAt.ok && typeof doneAt.value === "number" && doneAt.value >= startedAt;
    const s = readSession(io, f);
    // a pass that exits at once because the account ran out of usage (the snapshot was behind) is a limit, not a crash
    const limit = usageStop(promptUsages(io, p, cur.hive, o.login)[o.login]?.pace ?? null, endedAt);
    let limited = false;
    if (endedAt - startedAt < SHORT_PASS_MS && !why && !worked && limit) {
      limited = true;
      s.short = 0;
      s.backoffMs = 0;
      o.log(`session ${o.login}: pass exited after ${seconds} s (exit ${code}): out of usage: ${limit}`);
    } else if (endedAt - startedAt < SHORT_PASS_MS && !why && !worked) {
      s.short += 1;
      s.backoffMs = Math.min(BACKOFF_MAX_MS, BETWEEN_PASSES_MS * 2 ** s.short);
      o.log(`session ${o.login}: short pass #${s.short} (${seconds} s, exit ${code}): claude is exiting at once${tok.token && refused(io, f.log) ? `; it may be refusing the long-lived token: run \`${tokenCommand(o.login)}\`` : ""}`);
    } else {
      s.short = 0;
      s.backoffMs = 0;
    }
    // a hand-over pass that worked and left no ticket assigned is the whole hand-over; any other counts as one try (#458)
    if (handover) {
      const left = heldItems(await trackerFor(io, p, o.hive, cur.hive.projects.map((x) => x.repo), o.login, undefined, o.log), o.login).filter((x) => x.kind === "ticket").length;
      s.handoverTries = worked && left === 0 ? HANDOVER_TRIES : (s.handoverTries ?? 0) + 1;
    }
    s.crashLoop = s.short >= SHORT_PASS_MAX;
    s.passStartedAt = null;
    s.passWhy = null;
    s.last = { endedAt, code, why, seconds };
    s.idleWhy = limited ? `out of usage: ${limit}` : "between passes";
    writeJson(io, f.state, s);
    await io.sleep(BETWEEN_PASSES_MS);
  }
}

/** rewrite a log without any Claude token in it (the token's own value and anything shaped like one) */
export function scrubLog(io: Io, file: string, token: string | null): Result<void> {
  if (!io.exists(file)) return ok(undefined);
  const raw = io.readFile(file);
  if (!raw.ok) return err(`cannot read ${file} to remove a token from it: ${raw.error}`);
  const clean = scrub(raw.value, token);
  if (clean === raw.value) return ok(undefined);
  const w = io.writeFile(file, clean);
  if (w.ok) return w;
  // the rewrite failed: a log that may hold a token is not kept
  const rm = io.remove(file);
  return rm.ok ? err(`could not clean ${file} (${w.error}); deleted it so no token stays in a log`) : err(`${file} MAY STILL HOLD A TOKEN: could not clean it (${w.error}) or delete it (${rm.error}); delete it by hand`);
}

/** the log's tail reads like an authentication refusal */
function refused(io: Io, file: string): boolean {
  const raw = io.readFile(file);
  return raw.ok && /authentication_error|invalid (api key|bearer|token|x-api-key)|oauth token has (expired|been revoked)|(api error|status|http)[: =]+401|not logged in/i.test(raw.value.slice(-4000));
}

/** `hive pass-done <hive> <login>`: the session says this pass worked */
export function markDone(io: Io, p: Paths, hive: string, login: string) {
  return writeJson(io, sessionFiles(p, hive, login).done, io.now());
}

/** one session runner per account serving the hive (a paused one only hands its tickets over, #458); none without the hub's live state */
export function sessionLauncher(node: string, cli: string): Launcher {
  return (ctx) => {
    if (!ctx.live) return [];
    // an account runs on one machine at a time: only where the hub has it assigned (its claim here was accepted)
    const here = new Set((ctx.live.assignments ?? []).filter((x) => x.machineId === ctx.machine.machineId).map((x) => x.login.toLowerCase()));
    return ctx.accounts
      .filter((a) => here.has(a.toLowerCase()))
      .map((a) => ({ id: sessionId(ctx.hive.id, a), kind: "session", hive: ctx.hive.id, account: a, cmd: node, args: [cli, "session", ctx.hive.id, a] }));
  };
}
