// `hive memory`: change the hive's team memory (memory.md in the config repo) from a session or a member's terminal (#596,
// ADR 0007). The hub writes the line and commits it as you; nothing here touches the config repo.
//
//   add (--text <t> | --text-file <f>) --by <login> --source <url|chat> [--replaces-file <f>]
//       one preference. The hub dates it and names who said it; --replaces-file swaps the stale line the file holds for it in
//       the same commit.
//   remove --line-file <f>
//       take out the bullet line the file holds.
//
// A whole line is only taken in a file: quoted on a command line, an apostrophe in it ends the quoting and its backticks run.
//
// Both take `--in <owner/repo>` to say which hive when the machine serves several. Exit 0 the change landed (or the line was
// already there), 1 failed, refused or bad usage.
import { context, hubRequest, type ClaimOptions, type Ctx } from "./claim.js";
import type { Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { err, ok, type Result } from "./result.js";
import { parseArgs, readText, type Parsed } from "./settled.js";
import { memorySourceProblem, memoryTextProblem } from "./shared/memory.js";

const USAGE_ADD = "usage: hive memory add (--text <t> | --text-file <f>) --by <login> --source <url|chat> [--replaces-file <f>] [--in <owner/repo>]";
const USAGE_REMOVE = "usage: hive memory remove --line-file <f> [--in <owner/repo>]";

const one = (x: Parsed, name: string): string | undefined => x.flags.get(name)?.at(-1);

const fail = (o: ClaimOptions, msg: string): number => {
  o.say(msg);
  return 1;
};

/** why the hub's answer was not the one wanted, as a line (every one says nothing was changed) */
function refusal(ctx: Ctx, status: number, error: string): string {
  switch (status) {
    case 400:
    case 409:
      return `the hub refused it: ${error}; nothing was changed.`;
    case 401:
      return "the hub did not accept your GitHub sign-in: run `gh auth login` and try again. Nothing was changed.";
    case 403:
      return `the hub says ${ctx.login} is not a member of ${ctx.hive}: only collaborators on the hive's config repo can change team memory. Nothing was changed.`;
    case 404:
      return `the hub does not serve team memory for ${ctx.hive} (an older hub release, or not this hive's hub). Nothing was changed.`;
    case 429:
      return `${error}; nothing was changed.`;
    case 502:
      return `the hub could not write to GitHub just now (${error || "502"}); nothing was changed. Try again in a minute.`;
    default:
      return `the hub answered ${status}${error ? `: ${error}` : ""}; nothing was changed.`;
  }
}

/** one change to the hive's hub, and what came of it */
async function send(io: Io, p: Paths, o: ClaimOptions, inHive: string | undefined, body: { add?: unknown; remove?: string }): Promise<number> {
  const ctx = await context(io, p, o, inHive ? { "--hive": inHive } : {}, false);
  if (!ctx.ok) return fail(o, ctx.error.replaceAll("--hive <owner/repo>", "--in <owner/repo>"));
  const res = await hubRequest(io, ctx.value, "POST", "/memory", body);
  // a request that timed out may still be committed by the hub, so this never says nothing was changed
  if (!res.ok) return fail(o, res.error.replace("nothing was changed. Try again in a minute.", "the change may or may not have been made: check memory.md before trying again."));
  let reply: Record<string, unknown> = {};
  try {
    reply = (JSON.parse(res.value.body) ?? {}) as Record<string, unknown>;
  } catch {
    // not JSON: handled below by what is missing
  }
  const text = (k: string): string | null => (typeof reply[k] === "string" ? (reply[k] as string) : null);
  if (res.value.status !== 200) return fail(o, refusal(ctx.value, res.value.status, text("error") ?? ""));
  const [added, removed, already] = [text("added"), text("removed"), text("already")];
  const left = body.remove !== undefined ? " If the old line should still go, drop it with `hive memory remove --line-file <f>`." : "";
  if (already !== null) o.say(`already there: ${already} (nothing was changed)${left}`);
  else if (added === null && removed === null)
    return fail(o, "the hub's answer was not what the memory route sends (an older hub release?); the change may or may not be made: check memory.md before trying again.");
  if (removed !== null) o.say(`removed: ${removed}`);
  if (added !== null) o.say(`added: ${added}`);
  return 0;
}

/** what the file named by `flag` holds; undefined when the flag is not given */
function fromFile(io: Io, cwd: string, x: Parsed, flag: string, what: string): Result<string | undefined> {
  const file = one(x, flag);
  return file === undefined ? ok(undefined) : readText(io, cwd, file, what);
}

async function addCmd(io: Io, p: Paths, args: string[], o: ClaimOptions): Promise<number> {
  const x = parseArgs(args, ["--text", "--text-file", "--by", "--source", "--replaces-file", "--in"], []);
  if (!x.ok) return fail(o, `${x.error}\n${USAGE_ADD}`);
  if (x.value.words.length) return fail(o, USAGE_ADD);
  const inline = one(x.value, "--text");
  const read = fromFile(io, o.cwd, x.value, "--text-file", "the text file");
  if (!read.ok) return fail(o, read.error);
  if (inline !== undefined && read.value !== undefined) return fail(o, "give --text or --text-file, not both.");
  const text = inline ?? read.value;
  if (text === undefined) return fail(o, `hive memory add needs --text or --text-file.\n${USAGE_ADD}`);
  const by = one(x.value, "--by");
  if (!by) return fail(o, "hive memory add needs --by <login>: the member who said it.");
  const source = one(x.value, "--source");
  if (!source) return fail(o, "hive memory add needs a --source: the URL of the comment, issue or message the feedback came from, or chat when it came in a chat with no link.");
  const problem = memoryTextProblem(text) ?? memorySourceProblem(source);
  if (problem) return fail(o, `${problem}.`);
  const old = fromFile(io, o.cwd, x.value, "--replaces-file", "the replaces file");
  if (!old.ok) return fail(o, old.error);
  const replaces = old.value;
  if (replaces !== undefined && !replaces.trim()) return fail(o, "the line to replace is empty: put the whole bullet line in the --replaces-file file.");
  return send(io, p, o, one(x.value, "--in"), { add: { text, by, source }, ...(replaces !== undefined ? { remove: replaces } : {}) });
}

async function removeCmd(io: Io, p: Paths, args: string[], o: ClaimOptions): Promise<number> {
  const x = parseArgs(args, ["--line-file", "--in"], []);
  if (!x.ok) return fail(o, `${x.error}\n${USAGE_REMOVE}`);
  const read = fromFile(io, o.cwd, x.value, "--line-file", "the line file");
  if (!read.ok) return fail(o, read.error);
  const line = read.value;
  if (x.value.words.length || !line?.trim())
    return fail(o, `hive memory remove needs --line-file <f>: a file holding the whole bullet line, written with a quoted heredoc.\n${USAGE_REMOVE}`);
  return send(io, p, o, one(x.value, "--in"), { remove: line });
}

export async function memoryCommand(io: Io, p: Paths, args: string[], o: ClaimOptions): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "add") return addCmd(io, p, rest, o);
  if (sub === "remove") return removeCmd(io, p, rest, o);
  return fail(o, `${USAGE_ADD}\n${USAGE_REMOVE}`);
}
