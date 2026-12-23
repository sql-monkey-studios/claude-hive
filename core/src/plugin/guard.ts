// The hive plugin's PreToolUse hook (#330): refuses, in a hive session, the few things the rules say a session never
// does because the core does them (core/plugin/rules/hive.md section 1). Claude Code runs it before each matching
// tool call with the call as JSON on stdin; exit 2 refuses the call and shows stderr to the session. It is a
// backstop for the rules, not a security boundary: the rules are what a session follows.
import { isAbsolute, relative, resolve } from "node:path";
import { onlyCarries } from "./inert.js";

export interface ToolCall {
  tool_name: string;
  tool_input: Record<string, unknown>;
  /** the session's working directory when the call is made */
  cwd?: string;
}

/** why the call is refused, or null to let it run */
export function guard(call: ToolCall, hiveDir: string): string | null {
  const t = call.tool_name;
  if (t === "AskUserQuestion")
    return "This hive session runs headless: nobody can answer a question menu. Ask on the ticket with its decision block (hive.md section 2, item 9), label it ready-for-human, and carry on with other work.";

  if (t === "Edit" || t === "Write" || t === "MultiEdit" || t === "NotebookEdit") {
    const p = String(call.tool_input.file_path ?? call.tool_input.notebook_path ?? "");
    const area = protectedArea(p, call.cwd ?? hiveDir, hiveDir);
    if (area) return area;
    return null;
  }

  // a merge tool from an MCP server (the GitHub plugin's merge_pull_request, #417) never reaches Bash
  if (t.startsWith("mcp__") && /merge/i.test(t) && /pull|(^|_)prs?(_|$)/i.test(t)) return MERGE_WHY;

  // PowerShell (Windows, #417) is judged like Bash: the same merge forms, the same git commands
  if (t === "Bash" || t === "PowerShell") {
    const cmd = String(call.tool_input.command ?? "");
    if (mergesPr(cmd)) return MERGE_WHY;
    // #643: a search or a quoted heredoc to a file only carries the words
    if (!(t === "Bash" && onlyCarries(cmd)) && decidesAnswer(cmd)) return DECIDE_WHY;
    let dir = call.cwd ?? hiveDir;
    for (const part of cmd.split(/&&|\|\||;|\n|\|/)) {
      const words = part.trim().split(/\s+/);
      // a `cd` moves the rest of the command line (and a `( cd x && … )` subshell is read the same way)
      if (words[0]?.replace(/^\(/, "") === "cd" && words[1]) {
        dir = resolve(dir, unquote(words[1]));
        continue;
      }
      const why = bashPart(part.trim().replace(/^\(\s*/, "").replace(/\s*\)$/, ""), dir, hiveDir);
      if (why) return why;
    }
  }
  return null;
}

function protectedArea(p: string, cwd: string, hiveDir: string): string | null {
  if (!p) return null;
  const rel = relative(resolve(hiveDir), resolve(cwd, p));
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  const top = rel.split(/[\\/]/)[0];
  if (top === "projects")
    return `${p} is in a project's main checkout, which the daemon keeps up to date. Work in a git worktree under ./work/<your login>/ instead.`;
  if (top === "config") return `${p} is the hive's config repo. Settings change only through the hub.`;
  return null;
}

const MERGE_WHY =
  "The merger merges PRs once the review and every check pass. Never merge a PR in a hive session (gh pr merge, the merge API or a merge tool). If the words are only text (a commit message or a comment), put them in a file and pass it with -F or --body-file.";

/** a gh anywhere in the command, by name or by path (gh.exe and quoted Windows paths included) */
const GH = String.raw`(?:^|[\s;&|(=])(?:\S*[\\/])?gh(?:\.exe)?`;
/** gh with any flags before the subcommand (`gh -R o/r pr merge`), then `pr merge` */
const GH_PR_MERGE = new RegExp(GH + String.raw`\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*pr\s+merge(?![\w-])`, "i");
const GH_ALIAS_MERGE = new RegExp(GH + String.raw`\s+alias\s+set\b.*\bpr\s+merge(?![\w-])`, "i");
const API_CALL = new RegExp(GH + String.raw`\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*api(?![\w-])|(?:^|[\s;&|(])(?:curl|wget|Invoke-RestMethod|Invoke-WebRequest|irm|iwr)(?:\.exe)?(?![\w-])`, "i");
const API_MERGE = /mergePullRequest|enablePullRequestAutoMerge|pulls\/[^/\s]+\/merge(?![\w-])/i;

/**
 * does the command merge a PR, in any form a session could write it (#417: match3#245 merged past a guard that only
 * knew `gh pr merge` as a command's first words). Quotes, backticks and `$(` are read through, so `bash -c '…'`,
 * `eval "…"`, `$(…)`, `env`/`xargs` prefixes and quoted paths to gh are all seen. Text that only mentions the words is
 * refused too: a backstop errs that way, and the message says how to pass such text.
 */
export function mergesPr(cmd: string): boolean {
  const text = cmd.replace(/\$\(/g, " ").replace(/["'`]/g, "");
  if (GH_PR_MERGE.test(text) || GH_ALIAS_MERGE.test(text)) return true;
  return API_CALL.test(text) && API_MERGE.test(text);
}

const DECIDE_WHY =
  "A decision on the Decisions panel is a person's to make: `hive decide` is for a member's own terminal, never a hive session. Ask on the ticket with its decision block (hive.md section 2, item 9) instead. `hive decisions` (read-only) is fine.";

/** the hive CLI's `decide` subcommand: `hive decide` or `cli.js decide`, never `decisions` */
export const DECIDE_COMMAND = /(?:^|[\s;&|(=/])(?:hive(?:\.exe|\.cmd)?|cli\.js)\s+decide(?![\w-])/i;

/**
 * does the command run `hive decide` (#564), in any form: read through the same quotes, `$(`, `bash -c`, `env`/`xargs` and
 * quoted paths as mergesPr. A backstop for the rule, as that one is.
 */
export function decidesAnswer(cmd: string): boolean {
  const text = cmd.replace(/\$\(/g, " ");
  // bash drops quotes and backslashes (and a backslash-newline) before it runs the words: `hive de\cide`, `hive "dec"ide`. A Windows
  // path keeps its backslashes in the first reading, so a path to hive is seen in either.
  return DECIDE_COMMAND.test(text.replace(/["'`]/g, "")) || DECIDE_COMMAND.test(bashRead(text));
}

/** a command's text as bash reads its words, for a cheap substring test: line continuations, backslashes and quotes dropped */
export const bashRead = (cmd: string): string => cmd.replace(/\\\r?\n/g, "").replace(/[\\'"]/g, "");

const MUTATING_GIT = /^(checkout|switch|reset|commit|merge|rebase|pull|stash|clean|cherry-pick|am|restore|revert|apply|rm|mv|add)$/;

function bashPart(part: string, cwd: string, hiveDir: string): string | null {
  const words = part.split(/\s+/).filter(Boolean);
  if (words[0] === "gh" && words[1] === "pr" && words[2] === "checkout" && inArea(cwd, hiveDir, "projects"))
    return "gh pr checkout would switch a project's main checkout. Check the PR out in a worktree under ./work/<your login>/.";
  // a chat ask's session (#376) only looks: no substitution or redirect, and none of its git commands may write a file or run a configured program
  if (process.env.HIVE_SESSION?.startsWith("ask:") && words[0] === "git" && /(^|\s)(--output(=|\s)|-o\s|--ext-diff|--textconv|-c\s)/.test(part))
    return "A chat session only looks: git --output, -c and external diff drivers are not allowed.";
  if (process.env.HIVE_SESSION?.startsWith("ask:") && /\$\(|`|[<>]/.test(part)) return "A chat session only looks: no command substitution or redirection.";
  if (words[0] !== "git") return null;

  // git [-C dir]... <subcommand> ...
  let dir = cwd;
  let i = 1;
  while (i < words.length && words[i]!.startsWith("-")) {
    if (words[i] === "-C" && words[i + 1] !== undefined) {
      dir = resolve(dir, unquote(words[i + 1]!));
      i += 2;
    } else if (words[i] === "-c") i += 2;
    else i += 1;
  }
  const sub = words[i] ?? "";
  const args = words.slice(i + 1);

  if (sub === "push") {
    if (args.includes("--mirror") || args.includes("--all")) return "Push one branch of your own at a time, never --all or --mirror.";
    for (const a of args) {
      if (a.startsWith("-")) continue;
      const dst = unquote(a).replace(/^\+/, "").split(":").pop() ?? "";
      if (/^(refs\/heads\/)?(main|master)$/.test(dst))
        return "Never push to a default branch: open a PR and let the merger merge it.";
    }
    return null;
  }
  if (MUTATING_GIT.test(sub) && inArea(dir, hiveDir, "projects"))
    return `git ${sub} in a project's main checkout would stop the daemon keeping it up to date. Work in a git worktree under ./work/<your login>/ instead.`;
  if (MUTATING_GIT.test(sub) && inArea(dir, hiveDir, "config")) return "The config repo changes only through the hub.";
  return null;
}

function inArea(dir: string, hiveDir: string, area: string): boolean {
  const rel = relative(resolve(hiveDir), resolve(dir));
  return !rel.startsWith("..") && !isAbsolute(rel) && rel.split(/[\\/]/)[0] === area;
}

const unquote = (s: string) => s.replace(/^["']|["']$/g, "");

/** the hook's entry point: read the call, refuse with exit 2 or allow with exit 0 */
export async function main(): Promise<number> {
  const hiveDir = process.env.CLAUDE_PROJECT_DIR;
  let raw = "";
  for await (const chunk of process.stdin) raw += String(chunk);
  let call: ToolCall;
  try {
    call = JSON.parse(raw) as ToolCall;
  } catch {
    process.stderr.write("hive guard: the tool call was not JSON, so it is refused.\n");
    return 2;
  }
  if (!hiveDir) {
    process.stderr.write("hive guard: CLAUDE_PROJECT_DIR is not set, so the hive folder is unknown and the call is refused.\n");
    return 2;
  }
  let why: string | null;
  try {
    why = guard(call, hiveDir);
  } catch (e) {
    // fail closed (#417): Claude Code lets a call through on any exit but 2, so a guard that throws must not allow
    why = `the guard failed (${e instanceof Error ? e.message : String(e)}), so the call is refused.`;
  }
  if (why) {
    process.stderr.write(`hive guard: ${why}\n`);
    return 2;
  }
  return 0;
}

if (process.argv[1] && /guard\.js$/.test(process.argv[1])) main().then((c) => process.exit(c));
