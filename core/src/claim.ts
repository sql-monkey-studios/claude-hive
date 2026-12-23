// Human claims, the member's side (epic #488, ticket #495): `hive claim | release | available | board | watch | file`.
// A member builds a ticket themselves, in their own Claude Code session. These commands are the only route: they need Claude
// Hive installed and joined, and the hub reachable (it answers who is building what), and they never guess from GitHub alone.
// Every write to GitHub is made as the member's own login (the machine's gh login), never the hub's.
//
//   claim <ticket> [--take-over]   `claimed-by-human` label (the ticket keeps `ready-for-agent`, ADR 0004), the member as
//                                  assignee, a `[CLAIM] <login> (human)` comment, and the branch `feat/issue-<ticket>-<slug>` in the
//                                  project repo (ADR 0005; `--type fix|docs|chore|test|refactor` picks the prefix). A ticket an account started is refused without --take-over.
//   release [<ticket>]             ends the claim: label and assignee off, a comment naming the branch and PR
//   available [--all] [--json]     what the hub says is free to take, in the hive's order of work
//   board [--all] [--brief]        what is in development; --brief is the few lines a session-start hook prints
//   watch [<ticket>]               blocks until the claim's PR is review-blocked, conflicting, failing checks, asked to rebase,
//                                  merged or closed, then prints what happened and the findings
//   file --title T --body-file F --priority P [--bug] [--claim] ...   files a ticket the session wrote
// Exit 0: done; 1: refused, failed or bad usage; 2: watch timed out.
import { resolve as resolvePath } from "node:path";
import { msgCommand } from "./channel.js";
import { CLAUDE_HIVE_REPO } from "./checks/gather.js";
import { loadHive, loadMachine } from "./config/load.js";
import { GhAs } from "./io/ghas.js";
import { defaultBranch } from "./io/git.js";
import { runOk, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { servedHives } from "./resolve.js";
import { err, ok, type Result } from "./result.js";
import { scrub } from "./shared/scrub.js";
import { isReviewComment } from "./tracker.js";

export const HUMAN_LABEL = "claimed-by-human";
/** an account's [CLAIM] this recent means it has started the ticket (hive rules, section 3) */
export const STARTED_WITHIN_MS = 24 * 3600_000;
export const WATCH_POLL_MS = 60_000;
/** how long `hive watch` waits for an event before it reports a timeout */
export const WATCH_MAX_MS = 110 * 60_000;
const PRIORITIES = ["critical", "high", "medium", "low"];
const BRIEF_MAX = 10;
const MAX_BODY = 60_000;

export interface ClaimOptions {
  say: (line: string) => void;
  /** the folder the command runs in: the member's session folder (its git remote names the project) */
  cwd: string;
  /** tests: how long `hive msg` waits for the daemon's ack */
  msgWaitMs?: number;
}

type CmdName = "claim" | "release" | "available" | "board" | "fires" | "watch" | "file";

const VALUE_FLAGS = ["--hive", "--project", "--as", "--title", "--body-file", "--priority", "--timeout", "--poll", "--type"];
/** the branch prefixes `--type` picks from (hive-ticket's): `feat` is the default */
const BRANCH_TYPES = ["feat", "fix", "docs", "chore", "test", "refactor"];
const BOOL_FLAGS = ["--take-over", "--all", "--brief", "--json", "--claim", "--bug", "--conflict-risk", "--needs-plan"];

// ---------- the hub's answers (hub/src/server/work.ts) ----------

export interface BoardEntry {
  project: string;
  projectName: string;
  number: number;
  title: string;
  url: string;
  holder: string | null;
  human: boolean;
  state: string;
  lastPush: number | null;
  pr: { number: number; url: string } | null;
  touches: string[];
}

export interface AvailableEntry {
  project: string;
  projectName: string;
  number: number;
  title: string;
  url: string;
  priority: string | null;
  assignee: string | null;
  updatedAt: number | null;
  touches: string[];
  overlaps: { number: number; paths: string[] }[];
  conflictRisk: boolean;
}

/** hub/src/server/sitehive.ts's FireEntry; times are epoch ms */
export interface FireEntry {
  id: number;
  from: string;
  text: string;
  raisedAt: number;
  clearedAt: number | null;
}

// ---------- Touches (the same reading as hub/src/server/work.ts: the comparison triage uses for conflict-risk) ----------

const normalise = (p: string) => p.trim().replace(/^\.?\//, "").replace(/\/+$/, "");

/** the backticked paths under a ticket's **Touches** heading, on its own line or in the list below */
export function parseTouches(body: string | null): string[] {
  if (!body) return [];
  const lines = body.split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s*(?:#+\s*touches\b|\*\*touches\b|touches\s*:)/i.test(l));
  if (at < 0) return [];
  const out: string[] = [];
  const take = (line: string) => {
    for (const m of line.matchAll(/`([^`]+)`/g)) out.push(normalise(m[1]!));
  };
  take(lines[at]!.replace(/^[^:]*touches[^`]*/i, ""));
  for (const line of lines.slice(at + 1)) {
    if (/^\s*$/.test(line)) {
      if (out.length) break;
      continue;
    }
    if (!/^\s*(?:[-*]|\d+\.)\s/.test(line) && !/^\s+\S/.test(line)) break;
    take(line);
  }
  return [...new Set(out.filter(Boolean))];
}

const pathsOverlap = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** the paths two Touches lists share (a directory counts as every file below it) */
export function touchesOverlap(a: string[], b: string[]): string[] {
  const out = new Set<string>();
  for (const x of a.map(normalise)) for (const y of b.map(normalise)) if (pathsOverlap(x, y)) out.add(x.length >= y.length ? x : y);
  return [...out].sort();
}

// ---------- the member's context: which hive, project, login and hub ----------

export interface Ctx {
  hive: string;
  hubUrl: string;
  /** owner/name of the project the session is in (or named); null when none was asked for */
  project: string | null;
  login: string;
  /** an account of this machine in this hive, whose connection carries a channel message; null when there is none */
  channelAs: string | null;
  gh: GhAs;
}

/** owner/name from a git remote URL (https or ssh) */
export function repoOfRemote(url: string): string | null {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

const lc = (s: string) => s.toLowerCase();
const nameOf = (repo: string) => lc(repo.split("/").pop() ?? repo);
/** the same repo: equal, or equal by name (a repo that moved owner keeps working through GitHub's redirect) */
const sameRepo = (a: string, b: string) => lc(a) === lc(b) || nameOf(a) === nameOf(b);

export async function context(io: Io, p: Paths, o: ClaimOptions, flags: Record<string, string>, needProject: boolean, needLogin = true): Promise<Result<Ctx>> {
  const machine = loadMachine(io, p);
  if (!machine.ok) return err(`Claude Hive is not set up on this machine (${machine.error}). Run \`hive install\` first.`);
  const served = servedHives(machine.value);
  if (served.size === 0) return err("this machine has joined no hive: run `hive join` (or `hive install`) first.");
  if (flags["--hive"] && !served.has(flags["--hive"])) return err(`this machine does not serve ${flags["--hive"]}; it serves ${[...served.keys()].join(", ")}.`);
  const hives = flags["--hive"] ? [flags["--hive"]] : [...served.keys()];
  const configs = hives.map((h) => ({ hive: h, cfg: loadHive(io, p, h) }));

  let project: string | null = null;
  let remote: string | null = null;
  const r = await io.run("git", ["-C", o.cwd, "remote", "get-url", "origin"]);
  if (r.ok && r.value.code === 0) remote = repoOfRemote(r.value.stdout);
  const want = flags["--project"] ?? remote;
  const listed = (hive: string) => {
    const c = configs.find((x) => x.hive === hive)!.cfg;
    return c.ok ? c.value.projects.map((x) => x.repo) : [];
  };
  let hive: string | null = null;
  if (want) {
    const owners = configs.filter((c) => listed(c.hive).some((repo) => sameRepo(repo, want)));
    if (owners.length > 1) return err(`${want} is a project of several hives (${owners.map((x) => x.hive).join(", ")}): say which with --hive <owner/repo>.`);
    if (owners.length === 1) {
      hive = owners[0]!.hive;
      project = listed(hive).find((repo) => sameRepo(repo, want)) ?? null;
    } else if (needProject || flags["--project"]) {
      const all = configs.flatMap((c) => listed(c.hive));
      return err(
        flags["--project"]
          ? `${flags["--project"]} is not a project of ${hives.join(", ")}. Projects: ${all.join(", ") || "none"}.`
          : `this folder's repo (${want}) is not a project of any hive this machine serves. Say which project with --project <owner/name>. Projects: ${all.join(", ") || "none"}.`,
      );
    }
  } else if (needProject) {
    const all = configs.flatMap((c) => listed(c.hive));
    return err(`this folder is not a git checkout with a GitHub origin, so the project is unknown. Say which with --project <owner/name>. Projects: ${all.join(", ") || "none"}.`);
  }
  if (!hive) {
    if (hives.length !== 1) return err(`this machine serves several hives (${hives.join(", ")}): say which with --hive <owner/repo>.`);
    hive = hives[0]!;
  }
  const cfg = configs.find((x) => x.hive === hive)!.cfg;
  if (!cfg.ok) return err(`the config of ${hive} is unreadable on this machine: ${cfg.error}`);

  const gh = new GhAs(io);
  let login = flags["--as"] ?? "";
  // a read that never calls GitHub or the hub (`hive settled search`) asks for no login
  if (!login && needLogin) {
    const who = await gh.api(null, "user", "--jq", ".login");
    login = who.ok ? who.value.trim() : "";
  }
  if (!login && needLogin) return err("gh is not signed in on this machine: run `gh auth login` first.");
  const channelAs = machine.value.accounts.find((a) => a.hives[0] === hive)?.login ?? null;
  return ok({ hive, hubUrl: cfg.value.settings.hubUrl, project, login, channelAs, gh });
}

/**
 * one request to the hive's hub, signed in as the member: the status and body as they came. Only what is the same for every
 * endpoint is read here (no sign-in, hub not reached); each caller maps the statuses it knows (a 403 is "not a member" for a
 * GET of the board, but "the site has no writer" for an answer, #564).
 */
export async function hubRequest(io: Io, ctx: Ctx, method: "GET" | "POST", path: string, body?: unknown, timeoutMs?: number): Promise<Result<{ status: number; body: string }>> {
  const auth = await ctx.gh.authHeader(ctx.login);
  if (!auth.ok) return err(`no GitHub sign-in for ${ctx.login} on this machine (${auth.error}): run \`gh auth login\`.`);
  const url = `${ctx.hubUrl.replace(/\/+$/, "")}/hives/${ctx.hive}${path}`;
  const headers: Record<string, string> = { Authorization: auth.value, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await io.http(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  if (!r.ok) return err(`the hub at ${ctx.hubUrl} could not be reached (${r.error}); nothing was changed. Try again in a minute.`);
  return ok({ status: r.value.status, body: r.value.body });
}

/** one GET on the hive's hub; a failure says what to do and that nothing was changed */
async function hubGet<T>(io: Io, ctx: Ctx, path: string): Promise<Result<T>> {
  const res = await hubRequest(io, ctx, "GET", path);
  if (!res.ok) return res;
  const { status, body } = res.value;
  if (status === 401) return err("the hub did not accept your GitHub sign-in: run `gh auth login` and try again.");
  if (status === 403) return err(`the hub says ${ctx.login} is not a member of ${ctx.hive}.`);
  if (status === 404) return err(`the hub does not serve ${ctx.hive} (or the project is not one of its projects).`);
  if (status !== 200) return err(`the hub answered ${status}; nothing was changed. Try again in a minute.`);
  try {
    return ok(JSON.parse(body) as T);
  } catch {
    return err("the hub's answer was not JSON; nothing was changed.");
  }
}

const board = async (io: Io, ctx: Ctx, project: string | null) => hubGet<{ board: BoardEntry[]; unread?: string[] }>(io, ctx, `/board`).then((r) => (r.ok && project ? ok({ ...r.value, board: r.value.board.filter((b) => sameRepo(b.project, project)) }) : r));

// ---------- GitHub reads and writes, as the member ----------

interface Issue {
  number: number;
  title: string;
  state: string;
  body: string | null;
  labels: string[];
  assignees: string[];
  isPull: boolean;
}
interface Comment {
  by: string;
  body: string;
  at: number;
}

async function readIssue(ctx: Ctx, repo: string, n: number): Promise<Result<Issue | null>> {
  const r = await ctx.gh.api(ctx.login, `repos/${repo}/issues/${n}`);
  if (!r.ok) return /HTTP 404|Not Found/i.test(r.error) ? ok(null) : err(`could not read ${repo}#${n}: ${r.error}`);
  try {
    const j = JSON.parse(r.value) as { number: number; title: string; state: string; body: string | null; labels?: { name: string }[]; assignees?: { login: string }[]; pull_request?: unknown };
    return ok({ number: j.number, title: j.title, state: j.state, body: j.body, labels: (j.labels ?? []).map((l) => l.name), assignees: (j.assignees ?? []).map((a) => a.login), isPull: !!j.pull_request });
  } catch {
    return err(`could not read ${repo}#${n}: GitHub's answer was not JSON`);
  }
}

async function readComments(ctx: Ctx, repo: string, n: number): Promise<Result<Comment[]>> {
  const r = await ctx.gh.api(ctx.login, "--paginate", `repos/${repo}/issues/${n}/comments?per_page=100`, "--jq", ".[] | {by: .user.login, body: .body, at: .created_at}");
  if (!r.ok) return err(`could not read the comments of ${repo}#${n}: ${r.error}`);
  const out: Comment[] = [];
  for (const line of r.value.split("\n")) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as { by: string; body: string; at: string };
      out.push({ by: j.by, body: j.body ?? "", at: Date.parse(j.at) });
    } catch {
      /* a line that is not a comment */
    }
  }
  return ok(out);
}

interface PullRef {
  number: number;
  title: string;
  body: string;
  head: string;
  author: string;
  /** the head branch lives in a fork: never a branch of the project repo */
  fork: boolean;
}

async function openPulls(ctx: Ctx, repo: string): Promise<Result<PullRef[]>> {
  const r = await ctx.gh.run(ctx.login, ["pr", "list", "-R", repo, "--state", "open", "--limit", "100", "--json", "number,title,body,headRefName,author,isCrossRepository"]);
  if (!r.ok) return err(`could not list the PRs of ${repo}: ${r.error}`);
  try {
    return ok((JSON.parse(r.value) as { number: number; title: string; body: string; headRefName: string; author?: { login: string }; isCrossRepository?: boolean }[]).map((x) => ({ number: x.number, title: x.title, body: x.body ?? "", head: x.headRefName, author: x.author?.login ?? "", fork: x.isCrossRepository === true })));
  } catch {
    return err(`could not list the PRs of ${repo}: not JSON`);
  }
}

async function remoteBranches(ctx: Ctx, repo: string): Promise<Result<string[]>> {
  const r = await ctx.gh.api(ctx.login, "--paginate", `repos/${repo}/git/matching-refs/heads/`, "--jq", ".[].ref");
  if (!r.ok) return err(`could not list the branches of ${repo}: ${r.error}`);
  return ok(r.value.split("\n").map((l) => l.trim().replace(/^refs\/heads\//, "")).filter(Boolean));
}

const linksTo = (text: string, n: number) => new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\\s*:?\\s*#${n}(?!\\d)`, "i").test(text);
/** a branch a hive account builds this ticket on: `feat/issue-<n>-<slug>` (hive-ticket) */
const accountBranch = (b: string, n: number) => new RegExp(`^(?:[A-Za-z]+/)?issue-${n}-`).test(b);
/** the branch a human claim builds on: `<type>/issue-<n>-<slug>` (ADR 0005, hive-ticket's form). The older bare `<n>-<slug>` is still read, so earlier claims stay tied to their tickets. */
const humanBranch = (b: string, n: number) => new RegExp(`^${n}-`).test(b) || accountBranch(b, n);

/** a branch name safe to hand to git: no leading dash, no `..`, ordinary characters only */
const safeBranch = (b: string) => /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(b) && !b.includes("..") && !b.endsWith("/") && !b.endsWith(".lock");

const slugOf = (title: string) =>
  title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "work";

// ---------- the command ----------

export async function claimCommand(io: Io, p: Paths, cmd: string, args: string[], o: ClaimOptions): Promise<number> {
  const flags: Record<string, string> = {};
  const bools = new Set<string>();
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (BOOL_FLAGS.includes(a)) bools.add(a);
    else if (VALUE_FLAGS.includes(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) {
        o.say(`${a} needs a value`);
        return 1;
      }
      flags[a] = v;
    } else if (a.startsWith("--")) {
      o.say(`unknown option ${a}`);
      return 1;
    } else words.push(a);
  }
  const ticketArg = words[0] ? /^#?(\d+)$/.exec(words[0]) : null;
  if (words[0] && !ticketArg) {
    o.say(`${words[0]} is not a ticket number`);
    return 1;
  }
  const given = ticketArg ? Number(ticketArg[1]) : null;
  // before any command can write (`file --claim` makes the ticket first)
  if (flags["--type"] !== undefined && !BRANCH_TYPES.includes(flags["--type"])) {
    o.say(`--type must be one of ${BRANCH_TYPES.join(", ")}.`);
    return 1;
  }
  const ask = { io, p, o, flags, bools, given };
  switch (cmd as CmdName) {
    case "claim":
      return claim(ask);
    case "release":
      return release(ask);
    case "available":
      return available(ask);
    case "board":
      return boardCmd(ask);
    case "fires":
      return firesCmd(ask);
    case "watch":
      return watch(ask);
    case "file":
      return file(ask);
    default:
      o.say(`unknown command ${cmd}`);
      return 1;
  }
}

interface Ask {
  io: Io;
  p: Paths;
  o: ClaimOptions;
  flags: Record<string, string>;
  bools: Set<string>;
  given: number | null;
}

/** the ticket a command is about: its argument, else the number the session's current branch names */
async function ticketOf(a: Ask): Promise<number | null> {
  if (a.given !== null) return a.given;
  const b = await runOk(a.io, "git", ["-C", a.o.cwd, "branch", "--show-current"]);
  const m = b.ok ? /^(?:[A-Za-z]+\/)?(?:issue-)?(\d+)-/.exec(b.value.trim()) : null;
  return m ? Number(m[1]) : null;
}

function overlapLines(mine: string[], others: BoardEntry[], self: number): string[] {
  const out: string[] = [];
  for (const b of others) {
    if (b.number === self) continue;
    const shared = touchesOverlap(mine, b.touches);
    if (shared.length) out.push(`WARNING: its Touches overlap #${b.number} (${b.title}, in development, held by ${b.holder ?? "nobody"}): ${shared.join(", ")}`);
  }
  return out;
}

/** make the claim on GitHub and in the session's checkout; shared by `claim` and `file --claim` */
async function doClaim(a: Ask, ctx: Ctx, project: string, n: number): Promise<number> {
  const { io, o } = a;
  const takeOver = a.bools.has("--take-over");
  const type = a.flags["--type"] ?? "feat"; // checked in claimCommand, before anything is written
  const b = await board(io, ctx, project);
  if (!b.ok) return fail(o, b.error);
  const got = await readIssue(ctx, project, n);
  if (!got.ok) return fail(o, got.error);
  const issue = got.value;
  if (!issue) return fail(o, `${project}#${n} does not exist.`);
  if (issue.isPull) return fail(o, `#${n} is a pull request, not a ticket.`);
  if (issue.state !== "open") return fail(o, `#${n} is closed.`);
  if (issue.labels.includes("epic")) return fail(o, `#${n} is an epic: epics cannot be claimed, claim one of its tickets.`);
  if (issue.labels.includes("ready-for-human")) return fail(o, `#${n} waits for a decision from a person: answer that first.`);
  if (!issue.labels.includes("ready-for-agent")) return fail(o, `#${n} is not triaged (it is not ready-for-agent): triage it first (priority, Touches), then claim it.`);

  const me = lc(ctx.login);
  const mine = issue.labels.includes(HUMAN_LABEL) && issue.assignees.some((x) => lc(x) === me);
  if (issue.labels.includes(HUMAN_LABEL) && !mine) return fail(o, `#${n} is already claimed by ${issue.assignees.join(", ") || "another member"}: release it there first.`);

  // has an account started it? (a [CLAIM] in the last 24 hours, a branch named for it, or an open PR for it)
  const others = issue.assignees.filter((x) => lc(x) !== me);
  let started: string[] = [];
  let theirBranch: string | null = null;
  let existingMine: string | null = null;
  if (!mine) {
    const comments = await readComments(ctx, project, n);
    if (!comments.ok) return fail(o, comments.error);
    const branches = await remoteBranches(ctx, project);
    if (!branches.ok) return fail(o, branches.error);
    const pulls = await openPulls(ctx, project);
    if (!pulls.ok) return fail(o, pulls.error);
    const now = io.now();
    for (const c of comments.value)
      if (/^\s*\[CLAIM\]/i.test(c.body) && !/\(human\)/i.test(c.body) && lc(c.by) !== me && now - c.at < STARTED_WITHIN_MS) started.push(`a [CLAIM] from ${c.by} at ${new Date(c.at).toISOString()}`);
    // a branch in the account's form is the account's, unless this member claimed the ticket before (a re-claim after a release): then it is theirs to reuse
    const claimedBefore = comments.value.some((c) => /^\s*\[CLAIM\]/i.test(c.body) && /\(human\)/i.test(c.body) && lc(c.by) === me);
    theirBranch = claimedBefore ? null : (branches.value.find((x) => accountBranch(x, n) && safeBranch(x)) ?? null);
    if (theirBranch) started.push(`the branch ${theirBranch}`);
    const prs = pulls.value.filter((x) => (linksTo(`${x.title}\n${x.body}`, n) || accountBranch(x.head, n)) && lc(x.author) !== me);
    for (const x of prs) {
      started.push(`PR #${x.number}`);
      if (!x.fork) theirBranch ??= x.head;
    }
    existingMine = branches.value.find((x) => humanBranch(x, n) && safeBranch(x)) ?? null;
    if (theirBranch && !safeBranch(theirBranch)) theirBranch = null;
    started = [...new Set(started)];
    if (started.length && !takeOver) {
      return fail(o, `#${n} is started: ${started.join("; ")}${others.length ? ` (held by ${others.join(", ")})` : ""}. Taking it over means the work continues on that branch and PR: run \`hive claim ${n} --take-over\`.`);
    }
  } else {
    // already the member's claim, run again (maybe on another machine): continue on the branch it has, never make a second one
    const branches = await remoteBranches(ctx, project);
    if (branches.ok) existingMine = branches.value.find((x) => humanBranch(x, n) && safeBranch(x)) ?? null;
  }

  // the claim: label (created if the repo has none), assignee, comment
  await ctx.gh.run(ctx.login, ["label", "create", HUMAN_LABEL, "-R", project, "--color", "1d76db", "--description", "a member builds this ticket themselves", "--force"]);
  if (!mine) {
    const edit = ["issue", "edit", String(n), "-R", project, "--add-label", HUMAN_LABEL, "--add-assignee", ctx.login];
    if (others.length) edit.push("--remove-assignee", others.join(","));
    const e = await ctx.gh.run(ctx.login, edit);
    if (!e.ok) return fail(o, `could not claim #${n}: ${e.error}`);
    // two members may claim at the same moment, and both writes land: the later look settles it, and the member who finds another
    // assignee beside them steps back (the other one may do the same; either way nobody builds it twice, and a retry settles it)
    const after = await readIssue(ctx, project, n);
    const rivals = after.ok && after.value ? after.value.assignees.filter((x) => lc(x) !== me) : [];
    if (rivals.length) {
      await ctx.gh.run(ctx.login, ["issue", "edit", String(n), "-R", project, "--remove-assignee", ctx.login]);
      return fail(o, `#${n} was claimed by ${rivals.join(", ")} at the same moment: you stepped back. Pick another ticket, or try again if they release it.`);
    }
    const text = started.length || others.length
      ? `[CLAIM] ${ctx.login} (human)\n\nTaking over #${n}${others.length ? ` from ${others.join(", ")}` : ""}${started.length ? ` (${started.join("; ")})` : ""}. The work continues on ${theirBranch ? `the branch \`${theirBranch}\` and its PR` : "the existing branch and PR"}. The hive stops building this ticket: push what you have and comment where it got to.`
      : `[CLAIM] ${ctx.login} (human)`;
    const c = await ctx.gh.run(ctx.login, ["issue", "comment", String(n), "-R", project, "--body", text]);
    if (!c.ok) o.say(`WARNING: #${n} is claimed, but the [CLAIM] comment failed (${c.error}): add it by hand.`);
    // the account is told on the agent channel (the comment above is the record)
    if (started.length || others.length) {
      for (const acct of others) {
        if (!ctx.channelAs) {
          o.say(`WARNING: no hive account on this machine to send ${acct} the hand-over notice; the comment on #${n} is the record.`);
          continue;
        }
        const lines: string[] = [];
        const code = await msgCommand(io, a.p, ["send", "RELEASE", "--to", acct, "--hive", ctx.hive, "--as", ctx.channelAs, `${project}#${n} is now a human claim by ${ctx.login}: push your work-in-progress branch and comment where it got to, then leave the ticket. They continue on your branch and PR.`], { env: {}, say: (l) => lines.push(l), waitMs: o.msgWaitMs });
        if (code === 1) o.say(`WARNING: the hand-over notice to ${acct} was refused (${lines.join(" ").trim()}); the comment on #${n} is the record.`);
      }
    }
  }
  o.say(`claimed ${project}#${n} (${issue.title}) for ${ctx.login}${mine ? " (it was already yours)" : ""}`);
  for (const w of overlapLines(parseTouches(issue.body), b.value.board, n)) o.say(w);

  // the branch, in the session's own checkout of the project
  const rem = await io.run("git", ["-C", o.cwd, "remote", "get-url", "origin"]);
  const here = rem.ok && rem.value.code === 0 ? repoOfRemote(rem.value.stdout) : null;
  const name = theirBranch ?? existingMine ?? `${type}/issue-${n}-${slugOf(issue.title)}`;
  if (!here || !sameRepo(here, project)) {
    o.say(`this folder is not a checkout of ${project}, so no branch was made: in a checkout run \`git checkout -b ${name}\` and push it (the hive finds the work by the branch name).`);
    return 0;
  }
  const br = await checkoutBranch(io, o.cwd, name, theirBranch !== null || existingMine !== null);
  if (!br.ok) {
    o.say(`the claim is recorded, but the branch ${name} could not be made: ${br.error}`);
    return 1;
  }
  o.say(`on branch ${name}${theirBranch ? " (the account's branch: continue its work and its PR)" : ""}`);
  return 0;
}

/** check a branch out in `cwd`: an existing remote branch is tracked as it is; a new one starts at the default branch and is pushed */
async function checkoutBranch(io: Io, cwd: string, name: string, exists: boolean): Promise<Result<void>> {
  const f = await runOk(io, "git", ["-C", cwd, "fetch", "origin"]);
  if (!f.ok) return err(f.error);
  const local = await io.run("git", ["-C", cwd, "show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
  if (local.ok && local.value.code === 0) {
    const c = await runOk(io, "git", ["-C", cwd, "checkout", name]);
    return c.ok ? ok(undefined) : err(c.error);
  }
  if (exists) {
    const c = await runOk(io, "git", ["-C", cwd, "checkout", "-b", name, "--track", `origin/${name}`]);
    return c.ok ? ok(undefined) : err(c.error);
  }
  const def = await defaultBranch(io, cwd);
  const base = def.ok ? def.value : "main";
  const c = await runOk(io, "git", ["-C", cwd, "checkout", "-b", name, `origin/${base}`]);
  if (!c.ok) return err(c.error);
  const push = await runOk(io, "git", ["-C", cwd, "push", "-u", "origin", name]);
  return push.ok ? ok(undefined) : err(`${push.error} (the branch exists locally; push it with \`git push -u origin ${name}\`)`);
}

const fail = (o: ClaimOptions, msg: string): number => {
  o.say(msg);
  return 1;
};

async function claim(a: Ask): Promise<number> {
  if (a.given === null) return fail(a.o, "hive claim needs a ticket number. To file a new ticket and claim it in one step: hive file --title <t> --body-file <f> --priority <p> --claim");
  const ctx = await context(a.io, a.p, a.o, a.flags, true);
  if (!ctx.ok) return fail(a.o, ctx.error);
  return doClaim(a, ctx.value, ctx.value.project!, a.given);
}

async function release(a: Ask): Promise<number> {
  const { io, o } = a;
  const ctx = await context(io, a.p, o, a.flags, true);
  if (!ctx.ok) return fail(o, ctx.error);
  const c = ctx.value;
  const project = c.project!;
  const n = await ticketOf(a);
  if (n === null) return fail(o, "hive release needs a ticket number (or run it on the claim's branch).");
  const reach = await board(io, c, null);
  if (!reach.ok) return fail(o, reach.error);
  const got = await readIssue(c, project, n);
  if (!got.ok) return fail(o, got.error);
  const issue = got.value;
  if (!issue) return fail(o, `${project}#${n} does not exist.`);
  if (!issue.labels.includes(HUMAN_LABEL)) return fail(o, `#${n} is not under a human claim: nothing to release.`);
  if (!issue.assignees.some((x) => lc(x) === lc(c.login))) return fail(o, `#${n} is claimed by ${issue.assignees.join(", ") || "someone else"}, not by ${c.login}: only the claimant releases it.`);
  const branches = await remoteBranches(c, project);
  const pulls = await openPulls(c, project);
  const branch = branches.ok ? (branches.value.find((x) => humanBranch(x, n)) ?? branches.value.find((x) => accountBranch(x, n)) ?? null) : null;
  const pr = pulls.ok ? pulls.value.find((x) => linksTo(`${x.title}\n${x.body}`, n) || humanBranch(x.head, n) || accountBranch(x.head, n)) : null;
  const e = await c.gh.run(c.login, ["issue", "edit", String(n), "-R", project, "--remove-label", HUMAN_LABEL, "--remove-assignee", issue.assignees.join(",")]);
  if (!e.ok) return fail(o, `could not release #${n}: ${e.error}`);
  const text = [
    `[RELEASE] ${c.login} (human) is releasing #${n}; it returns to the triagemaster's pool.`,
    `- Branch: ${branch ? `\`${branch}\`` : "none found"}`,
    `- PR: ${pr ? `#${pr.number}` : "none"}`,
    "Whoever the ticket goes to next continues on that branch and PR.",
  ].join("\n");
  const cm = await c.gh.run(c.login, ["issue", "comment", String(n), "-R", project, "--body", text]);
  if (!cm.ok) o.say(`WARNING: #${n} is released, but the comment failed (${cm.error}).`);
  o.say(`released ${project}#${n}. Push your branch${branch ? ` (${branch})` : ""} so the hive can continue on it.`);
  return 0;
}

const ago = (ms: number, now: number) => {
  const m = Math.max(0, Math.floor((now - ms) / 60_000));
  return m < 60 ? `${m}m ago` : m < 2880 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
};

async function available(a: Ask): Promise<number> {
  const { io, o } = a;
  const all = a.bools.has("--all");
  const ctx = await context(io, a.p, o, a.flags, !all);
  if (!ctx.ok) return fail(o, ctx.error);
  const c = ctx.value;
  const r = await hubGet<{ available: AvailableEntry[]; unread?: string[] }>(io, c, `/available${all ? "" : `?project=${encodeURIComponent(c.project!)}`}`);
  if (!r.ok) return fail(o, r.error);
  if (a.bools.has("--json")) {
    o.say(JSON.stringify(r.value));
    return 0;
  }
  const list = r.value.available;
  for (const repo of r.value.unread ?? []) o.say(`WARNING: the hub could not read ${repo} just now: its list may be missing or old, not empty.`);
  if (!list.length) {
    o.say(`nothing is available${all ? "" : ` in ${c.project}`}.`);
    return 0;
  }
  o.say(`${list.length} available${all ? " across the hive" : ` in ${c.project}`}, in the hive's order of work:`);
  const now = io.now();
  for (const t of list) {
    const held = t.assignee ? `assigned to ${t.assignee} (changed ${t.updatedAt ? ago(t.updatedAt * 1000, now) : "unknown"}, no PR yet)` : "nobody holds it";
    o.say(`#${t.number} [${t.priority ?? "medium"}] ${all ? `${t.projectName}: ` : ""}${t.title} (${held})${t.touches.length ? ` touches ${t.touches.join(", ")}` : ""}`);
    for (const ov of t.overlaps) o.say(`  WARNING: touches overlap #${ov.number} in development: ${ov.paths.join(", ")}`);
  }
  return 0;
}

async function boardCmd(a: Ask): Promise<number> {
  const { io, o } = a;
  const all = a.bools.has("--all");
  const ctx = await context(io, a.p, o, a.flags, !all);
  if (!ctx.ok) return fail(o, ctx.error);
  const c = ctx.value;
  const r = await board(io, c, all ? null : c.project);
  if (!r.ok) return fail(o, a.bools.has("--brief") ? `hub unreachable: the list of what is in development is missing, not empty (${r.error})` : r.error);
  const list = r.value.board;
  const now = io.now();
  const line = (t: BoardEntry) => `#${t.number} ${all ? `${t.projectName}: ` : ""}${t.title}: ${t.holder ?? "nobody"}${t.human ? " (human)" : ""}, ${t.state}${t.lastPush ? `, last push ${ago(t.lastPush * 1000, now)}` : ""}`;
  const lines: string[] = [];
  for (const repo of r.value.unread ?? []) lines.push(`WARNING: the hub could not read ${repo} just now: the list may be missing or old.`);
  // a member's own tickets that need action come first
  const action = list.filter((t) => t.human && t.holder && lc(t.holder) === lc(c.login) && t.state === "review blocked");
  for (const t of action) lines.push(`ACTION: your #${t.number} is review blocked${t.pr ? ` (PR #${t.pr.number}: ${t.pr.url})` : ""}: fix the findings`);
  if (!list.length) lines.push(`nothing is in development${all ? "" : ` in ${c.project}`}.`);
  else {
    lines.push(`In development${all ? "" : ` in ${c.project}`} (${list.length}):`);
    for (const t of list) lines.push(line(t));
  }
  if (a.bools.has("--brief") && lines.length > BRIEF_MAX) {
    const shown = lines.slice(0, BRIEF_MAX - 1);
    shown.push(`…and ${lines.length - shown.length} more: run \`hive board\``);
    for (const l of shown) o.say(l);
    return 0;
  }
  for (const l of lines) o.say(l);
  return 0;
}

// ---------- fires ----------

/** the hive's FIREs as the site shows them (#599): open ones first, then the ones cleared in the last 24 hours */
async function firesCmd(a: Ask): Promise<number> {
  const { io, o } = a;
  const ctx = await context(io, a.p, o, a.flags, false);
  if (!ctx.ok) return fail(o, ctx.error);
  const r = await hubGet<{ fires: FireEntry[] }>(io, ctx.value, "/fires");
  if (!r.ok) return fail(o, `the list of FIREs is missing, not empty: ${r.error}`);
  if (!Array.isArray(r.value.fires)) return fail(o, "the list of FIREs is missing, not empty: the hub's answer had no list.");
  if (a.bools.has("--json")) {
    o.say(JSON.stringify(r.value));
    return 0;
  }
  const now = io.now();
  // a FIRE's text is data (a machine or a check wrote it): one line each, so none of it can pass for this command's own output
  const line = (t: string) => t.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
  const open = r.value.fires.filter((f) => f.clearedAt === null);
  const cleared = r.value.fires.filter((f) => f.clearedAt !== null);
  o.say(open.length ? `${open.length} open FIRE${open.length === 1 ? "" : "s"} in ${ctx.value.hive}:` : `no open FIREs in ${ctx.value.hive}.`);
  for (const f of open) o.say(`- ${line(f.text)} (from ${line(f.from)}, raised ${ago(f.raisedAt, now)})`);
  if (cleared.length) o.say("Cleared in the last 24 hours:");
  for (const f of cleared) o.say(`- ${line(f.text)} (from ${line(f.from)}, raised ${ago(f.raisedAt, now)}, cleared ${ago(f.clearedAt!, now)})`);
  return 0;
}

// ---------- watch ----------

interface PullState {
  number: number;
  url: string;
  state: string;
  draft: boolean;
  mergeable: string;
  labels: string[];
  mergedAt: string | null;
  lastCommit: number | null;
  failing: string[];
  comments: Comment[];
}

/**
 * The newest commit's date of one PR (#558). Read on its own: `commits` in the 60-PR list below made gh ask for every
 * commit's authors too, 60 x 100 x 100 nodes, over GitHub's 500,000-node limit, so the watch never watched.
 */
async function lastCommitOf(ctx: Ctx, repo: string, n: number): Promise<Result<number | null>> {
  const [owner, name] = repo.split("/") as [string, string];
  const s = (v: string) => JSON.stringify(v);
  const q = `query { repository(owner: ${s(owner)}, name: ${s(name)}) { pullRequest(number: ${n}) { commits(last: 1) { nodes { commit { committedDate } } } } } }`;
  const r = await ctx.gh.run(ctx.login, ["api", "graphql", "-f", `query=${q}`]);
  if (!r.ok) return err(`could not read the last commit of ${repo}#${n}: ${r.error}`);
  try {
    const d = JSON.parse(r.value)?.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.committedDate;
    return ok(typeof d === "string" ? Date.parse(d) || null : null);
  } catch {
    return err(`could not read the last commit of ${repo}#${n}: not JSON`);
  }
}

async function readPull(ctx: Ctx, repo: string, n: number): Promise<Result<PullState | null>> {
  const r = await ctx.gh.run(ctx.login, ["pr", "list", "-R", repo, "--state", "all", "--limit", "60", "--json", "number,title,body,url,headRefName,state,isDraft,mergeable,labels,mergedAt,statusCheckRollup,comments"]);
  if (!r.ok) return err(`could not read the PRs of ${repo}: ${r.error}`);
  type Raw = {
    number: number; title: string; body: string; url: string; headRefName: string; state: string; isDraft: boolean; mergeable: string; mergedAt?: string | null;
    labels?: { name: string }[];
    statusCheckRollup?: { name?: string; context?: string; conclusion?: string; state?: string; status?: string }[];
    comments?: { author?: { login: string }; body: string; createdAt: string }[];
  };
  let all: Raw[];
  try {
    all = JSON.parse(r.value) as Raw[];
  } catch {
    return err("could not read the PRs: not JSON");
  }
  const mine = all.filter((x) => linksTo(`${x.title}\n${x.body ?? ""}`, n) || humanBranch(x.headRefName, n) || accountBranch(x.headRefName, n));
  const x = mine.find((y) => y.state === "OPEN") ?? mine.sort((l, rr) => rr.number - l.number)[0];
  if (!x) return ok(null);
  // only an open PR that is not a draft is judged against its last commit (pullEvent)
  const last = x.state === "OPEN" && !x.isDraft ? await lastCommitOf(ctx, repo, x.number) : ok(null);
  if (!last.ok) return last;
  const bad = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
  return ok({
    number: x.number,
    url: x.url,
    state: x.state,
    draft: x.isDraft,
    mergeable: x.mergeable,
    labels: (x.labels ?? []).map((l) => l.name),
    mergedAt: x.mergedAt ?? null,
    lastCommit: last.value,
    failing: (x.statusCheckRollup ?? []).filter((s) => bad.has(s.conclusion ?? "") || bad.has(s.state ?? "")).map((s) => s.name ?? s.context ?? "a check"),
    comments: (x.comments ?? []).map((cm) => ({ by: cm.author?.login ?? "", body: cm.body ?? "", at: Date.parse(cm.createdAt) })),
  });
}

/** what, if anything, the PR needs from its author now; "waiting" for none */
export function pullEvent(s: PullState): { kind: string; text: string } | null {
  if (s.mergedAt || s.state === "MERGED") return { kind: "merged", text: `PR #${s.number} was merged: ${s.url}` };
  if (s.state === "CLOSED") return { kind: "closed", text: `PR #${s.number} was closed without merging: ${s.url}` };
  // a draft is ignored by the hive (epic #488): nothing waits on it
  if (s.draft) return null;
  const since = s.lastCommit ?? 0;
  const newest = (is: (body: string) => boolean) => s.comments.filter((c) => is(c.body)).sort((x, y) => y.at - x.at)[0];
  // a block counts until the author pushes a fix: the review's comment is newer than the PR's last commit
  // a comment that only quotes the marker, as the merger's [MERGER] one does, is not the review's findings (#620)
  const review = newest(isReviewComment);
  if (s.labels.includes("review-blocked") && review && review.at >= since) return { kind: "review-blocked", text: `PR #${s.number} is review blocked. The review's findings:\n${review.body.trim().slice(0, 6000)}` };
  const integrator = newest((b) => b.includes("[INTEGRATOR]"));
  if (integrator && integrator.at > since) return { kind: "rebase", text: `The merger asks PR #${s.number} to rebase:\n${integrator.body.trim().slice(0, 2000)}` };
  if (s.mergeable === "CONFLICTING") return { kind: "conflict", text: `PR #${s.number} conflicts with the default branch: merge or rebase it and push.` };
  if (s.failing.length) return { kind: "checks-failing", text: `PR #${s.number} has failing checks: ${s.failing.join(", ")}.` };
  return null;
}

async function watch(a: Ask): Promise<number> {
  const { io, o } = a;
  const ctx = await context(io, a.p, o, a.flags, true);
  if (!ctx.ok) return fail(o, ctx.error);
  const c = ctx.value;
  const project = c.project!;
  const n = await ticketOf(a);
  if (n === null) return fail(o, "hive watch needs a ticket number (or run it on the claim's branch).");
  const reach = await board(io, c, null);
  if (!reach.ok) return fail(o, reach.error);
  const got = await readIssue(c, project, n);
  if (!got.ok) return fail(o, got.error);
  if (!got.value) return fail(o, `${project}#${n} does not exist.`);
  if (!got.value.labels.includes(HUMAN_LABEL) || !got.value.assignees.some((x) => lc(x) === lc(c.login))) return fail(o, `#${n} is not claimed by ${c.login}: claim it first.`);
  const maxMs = durationFlag(a.flags["--timeout"], WATCH_MAX_MS);
  const pollMs = durationFlag(a.flags["--poll"], WATCH_POLL_MS, true);
  const deadline = io.now() + maxMs;
  let errors = 0;
  for (;;) {
    const s = await readPull(c, project, n);
    if (!s.ok) {
      // a GitHub blip is retried; a run of them is reported
      if (++errors >= 5) return fail(o, s.error);
    } else {
      errors = 0;
      const ev = s.value ? pullEvent(s.value) : null;
      if (ev) {
        o.say(`EVENT ${ev.kind}`);
        o.say(ev.text);
        return 0;
      }
    }
    if (io.now() + pollMs > deadline) {
      o.say(`no event on ${project}#${n} within ${Math.round(maxMs / 60_000)} minutes${s.ok && !s.value ? " (no PR yet)" : ""}; run \`hive watch ${n}\` again.`);
      return 2;
    }
    await io.sleep(pollMs);
  }
}

/** a flag in minutes as ms (or seconds when `seconds`); the default when it is absent or not a number */
function durationFlag(v: string | undefined, def: number, seconds = false): number {
  const x = v === undefined ? NaN : Number(v);
  return Number.isFinite(x) && x > 0 ? x * (seconds ? 1000 : 60_000) : def;
}

// ---------- file ----------

async function file(a: Ask): Promise<number> {
  const { io, o } = a;
  const title = (a.flags["--title"] ?? "").trim();
  const bodyFile = a.flags["--body-file"];
  const priority = a.flags["--priority"];
  const problems: string[] = [];
  if (!title) problems.push("--title is required");
  if (!bodyFile) problems.push("--body-file is required (write the ticket to a file first)");
  if (!priority || !PRIORITIES.includes(priority)) problems.push(`--priority must be one of ${PRIORITIES.join(", ")}`);
  if (problems.length) return fail(o, `${problems.join("; ")}.`);
  const path = resolvePath(o.cwd, bodyFile!);
  const body = io.readFile(path);
  if (!body.ok) return fail(o, `could not read ${path}: ${body.error}`);
  // a ticket is public text: refuse a file that is not one (too big, or holding what looks like a secret)
  if (body.value.length > MAX_BODY) return fail(o, `${path} is over ${MAX_BODY} characters: a ticket body is not that long.`);
  if (scrub(body.value).redacted) return fail(o, `${path} holds what looks like a secret: take it out, nothing was filed.`);
  // the hive's filing standard: Touches always (a bug's Live check is asked below, once the project is known)
  const touches = parseTouches(body.value);
  if (!touches.length) problems.push("the body must list its files under **Touches** (backticked paths)");
  if (problems.length) return fail(o, `the ticket does not meet the filing standard: ${problems.join("; ")}.`);

  const ctx = await context(io, a.p, o, a.flags, true);
  if (!ctx.ok) return fail(o, ctx.error);
  const c = ctx.value;
  const project = c.project!;
  // only the hive's own repo has live checks to name; a game repo has none
  if (a.bools.has("--bug") && sameRepo(project, CLAUDE_HIVE_REPO) && !/^\s*Live check:\s*\S+/im.test(body.value))
    return fail(o, "the ticket does not meet the filing standard: a bug ticket names its live check as a line `Live check: <check id>`.");
  const b = await board(io, c, project);
  if (!b.ok) return fail(o, b.error);
  const warnings = overlapLines(touches, b.value.board, -1);
  const labels = ["ready-for-agent", priority!];
  if (a.bools.has("--bug")) labels.push("bug");
  if (a.bools.has("--conflict-risk")) labels.push("conflict-risk");
  if (a.bools.has("--needs-plan")) labels.push("needs-plan");
  const made = await c.gh.run(c.login, ["issue", "create", "-R", project, "--title", title, "--body-file", path, ...labels.flatMap((l) => ["--label", l])]);
  if (!made.ok) return fail(o, `could not file the ticket: ${made.error}`);
  const num = /\/issues\/(\d+)/.exec(made.value)?.[1];
  if (!num) return fail(o, `the ticket was filed but GitHub gave no number: ${made.value.trim()}`);
  o.say(`filed ${project}#${num}: ${title} [${labels.join(", ")}]`);
  for (const w of warnings) o.say(w);
  if (warnings.length && !a.bools.has("--conflict-risk")) o.say("If it edits (not only appends to) those files, add the conflict-risk label.");
  if (a.bools.has("--claim")) return doClaim(a, c, project, Number(num));
  o.say(`left for the triagemaster to assign. To build it yourself: hive claim ${num}`);
  return 0;
}

