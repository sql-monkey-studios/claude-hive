// The member plugin's confirmation for `hive decide` (#564), run by its PreToolUse hook (plugin-member/bin/decide-confirm.mjs hands
// the tool call to `hive decide-confirm`, so the logic is the installed release's, like the session-start hook's).
//
// A decision's text (a Discord quote in a suggestion, a ticket's decision block) reaches an LLM session that can write an answer.
// An answer on the tab needs a person's click behind the OAuth cookie; from the terminal this hook is that click: it makes Claude
// Code ask the member, quoting what would be recorded (the option or recommendation text from the snapshot, the answer or note
// file's text). It is a confirmation for the designed path, not a security boundary: raw `gh` or curl remain.
//
//   the call is not a Bash or PowerShell call, or does not look like `hive decide`           -> nothing (exit 0, no output)
//   exactly one plain `hive decide ...` (or `node .../cli.js decide ...`)      -> ask, naming the project, item, verb and the words
//   a decide inside a longer command (chaining, redirection, substitution,
//   `bash -c`, `env`, `xargs`, ...)                                            -> deny: run `hive decide` alone. The files it reads are
//                                                                                 read now, before the rest of the command could rewrite them
//   exactly one plain `hive settled ...` command (#565: its text may say "decide")  -> nothing; chained, it is judged as above
//   words that only mention it, or any PowerShell call that looks like one     -> ask (PowerShell: the raw command shown)
//   in a hive session (HIVE_SESSION)                                           -> deny a decide, pass the rest
//   a command that already carries `--unprompted` (#642: only this hook adds it)    -> deny, in every mode
//   a permission mode in which `ask` would not stop for the member             -> deny instead of ask
//   but in bypassPermissions, with the member's own setting on (#642)          -> allow the one plain command, adding --unprompted
//                                                                                 so the recorded answer says no prompt was shown
//
// That setting is off by default. Its stored value is in the hub's database, written only through the site's Settings page by
// the signed-in member for themselves: no token a terminal holds writes it there. It is read here with the member's token from
// the hub address in this machine's copy of the hive config, and whatever cannot be read is off. ADR 0008 states the limits.
import { bashRead, decidesAnswer } from "./plugin/guard.js";
import { describePrepared, prepareDecide } from "./decide.js";
import { hubRequest, type Ctx } from "./claim.js";
import type { Io } from "./io/types.js";
import type { Paths } from "./paths.js";

/** the modes in which Claude Code stops and asks the member; in any other (bypassPermissions, dontAsk, auto, ...) an `ask` may not reach them */
export const ASKING_MODES = new Set(["default", "acceptEdits", "plan"]);

/**
 * the cheap test the launcher runs first, so a call that is nothing like `hive decide` costs no node start: the word `decide` with
 * `hive` or `cli.js`, read as bash reads it (`hive de\cide`, `hive "dec"ide`). The launcher keeps its own copy of this test (it
 * cannot import the release, which it exists to find); core/test/decide-confirm.test.ts holds the two together.
 */
export const mayDecide = (cmd: string): boolean => {
  const text = bashRead(cmd);
  return /\bdecide\b/i.test(text) && /hive|cli\.js/i.test(text);
};

/**
 * The words of a command that is one plain invocation, or null: any unquoted control operator, redirection, substitution,
 * expansion, glob, comment or newline, and any quoting left open, makes it not plain. `~` at the start of a word is the home folder.
 */
export function plainWords(cmd: string, home: string): string[] | null {
  const words: string[] = [];
  let cur = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  const text = cmd.trim();
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "$" || c === "`") return null;
      else if (c === "\\") {
        const d = text[++i];
        if (d === undefined) return null;
        cur += /["\\$`]/.test(d) ? d : c + d;
      } else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === "\\") {
      const d = text[++i];
      if (d === undefined || d === "\n") return null;
      cur += d;
      started = true;
    } else if (c === " " || c === "\t") {
      if (started) words.push(cur);
      cur = "";
      started = false;
    } else if (/[&;|<>(){}$`*?[\]!#\n\r]/.test(c)) return null;
    else {
      // `~` and `~/x` at the start of a word are the home folder
      cur += c === "~" && !started && (text[i + 1] === undefined || text[i + 1] === "/" || text[i + 1] === " ") ? home : c;
      started = true;
    }
  }
  if (quote) return null;
  if (started) words.push(cur);
  return words;
}

const base = (w: string) => w.split(/[\\/]/).pop() ?? w;

/** `NAME=value` in front of a command: bash sets the variable and runs the NEXT word, whatever the value ends in */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

/** the arguments after `sub`, when the words are `hive <sub> ...` or `node <path>/cli.js <sub> ...` */
function subcommandArgs(words: string[], sub: string): string[] | null {
  if (words.length === 0 || ASSIGNMENT.test(words[0]!)) return null;
  let at = -1;
  if (/^hive(\.exe|\.cmd)?$/i.test(base(words[0]!))) at = 1;
  else if (/^node(\.exe)?$/.test(base(words[0]!)) && words[1] !== undefined && base(words[1]) === "cli.js") at = 2;
  return at > 0 && words[at] === sub ? words.slice(at + 1) : null;
}

/** the arguments after `decide`, when the words are `hive decide ...` or `node <path>/cli.js decide ...` */
export const decideArgs = (words: string[]): string[] | null => subcommandArgs(words, "decide");

/** the arguments after `settled`, when the words are `hive settled ...` or `node <path>/cli.js settled ...` */
export const settledArgs = (words: string[]): string[] | null => subcommandArgs(words, "settled");

const answer = (decision: "ask" | "deny" | "allow", reason: string, updatedInput?: Record<string, unknown>) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason, ...(updatedInput ? { updatedInput } : {}) } });

/** the setting's name, as the hub's Settings page shows it */
export const BYPASS_SETTING = "Answer decisions in bypass permissions mode";
/** short, so a slow hub ends in "off" well before the launcher gives up on this whole check */
const SETTING_READ_MS = 4_000;

/** the member's own setting on the hub: true or false as the hub says it, null when it could not be read (which counts as off) */
async function bypassSetting(io: Io, ctx: Ctx): Promise<boolean | null> {
  try {
    const res = await hubRequest(io, ctx, "GET", "/decide-bypass", undefined, SETTING_READ_MS);
    if (!res.ok || res.value.status !== 200) return null;
    const on = (JSON.parse(res.value.body) as { on?: unknown } | null)?.on;
    return typeof on === "boolean" ? on : null;
  } catch {
    return null;
  }
}

/** the hook's whole job: the JSON to print for this tool call, or null to say nothing */
export async function decideConfirm(io: Io, p: Paths, raw: string, env: Record<string, string | undefined>): Promise<string | null> {
  let call: { tool_name?: unknown; tool_input?: Record<string, unknown>; cwd?: unknown; permission_mode?: unknown };
  try {
    call = JSON.parse(raw);
  } catch {
    // not JSON: fail closed for input that looks like a decide, pass anything else
    return mayDecide(raw) ? answer("deny", "hive decide confirmation: the tool call could not be read, so a `hive decide` in it is not allowed to run.") : null;
  }
  // PowerShell (Windows, #417) is a Bash-like tool: guard.ts judges it the same way
  const tool = call?.tool_name;
  if (tool !== "Bash" && tool !== "PowerShell") return null;
  const cmd = typeof call.tool_input?.command === "string" ? call.tool_input.command : "";
  if (!mayDecide(cmd)) return null;

  // `hive settled ...` carries free text (an answer may say "decide"). Only a command that parses as exactly one plain `hive settled ...`
  // is exempt: anything chained, piped, substituted or wrapped (`bash -c`) is not plain, so it is judged below as it always was. PowerShell is
  // judged before the words are parsed (its quoting is not bash's), so a `hive settled add` there that says decide still asks: the
  // --answer-file form avoids it, since the words are in the file.
  if (tool === "Bash") {
    const plain = plainWords(cmd, io.home);
    if (plain && settledArgs(plain)) return null;
  }

  const invoked = decidesAnswer(cmd);
  if (env.HIVE_SESSION !== undefined) return invoked ? answer("deny", "A hive session never answers decisions: they are a person's to make. `hive decide` is for a member's own terminal.") : null;

  // the mark says no prompt was shown, so one that arrives already written is refused: a plain command by its words, anything
  // else by its text
  const written = tool === "Bash" ? plainWords(cmd, io.home) : null;
  if (written ? written.includes("--unprompted") : bashRead(cmd).includes("--unprompted"))
    return answer("deny", "This command already carries `--unprompted`, and only this hook adds `--unprompted`, to a command it ran without a prompt. Run the command without it. If it is only text (a commit message or a comment), put it in a file.");

  const mode = typeof call.permission_mode === "string" ? call.permission_mode : "default";
  /** an ask that cannot be relied on to stop for the member is a deny, saying how to answer */
  const asking = (reason: string, more = "") =>
    ASKING_MODES.has(mode) ? answer("ask", reason) : answer("deny", `${reason}\n\nThis session's permission mode (${mode}) would not stop to ask the member, so \`hive decide\` is not run. Leave that mode to answer decisions.${more}`);
  const bypass = mode === "bypassPermissions";

  // the bash-style word parse does not read PowerShell: any call that looks like a decide asks, showing the raw command
  if (tool === "PowerShell")
    return asking(
      ["A PowerShell command mentions `hive decide`, which answers a decision as you (the hub records it under your login):", "", cmd.slice(0, 2000), "", "Allow only if this is the answer you chose."].join("\n"),
      bypass ? ` The "${BYPASS_SETTING}" setting covers only the one plain command in a Bash call.` : "",
    );

  const words = plainWords(cmd, io.home);
  const args = words ? decideArgs(words) : null;
  if (!args) {
    return invoked
      ? answer("deny", "Run `hive decide` alone, as the one plain command of the call: no `&&`, `;`, pipes, redirection, command substitution, `bash -c`, `env`, `xargs` or quoted tricks. The member is shown the answer's exact words before it runs, and the files it reads must be written by an earlier call. If these words are only text (a commit message or a comment), put them in a file and pass it with -F or --body-file.")
      : asking("This command mentions `hive decide` in a form that is not one plain `hive decide` command. Confirm it only if it does not answer a decision.");
  }

  const cwd = typeof call.cwd === "string" && call.cwd ? call.cwd : process.cwd();
  const prep = await prepareDecide(io, p, args, { say: () => {}, cwd, env });
  if (!prep.ok) return answer("deny", `This \`hive decide\` would be refused before anything is sent: ${prep.error}`);
  const shown = ["The session wants to answer a decision as you (the hub records it under your login):", ...describePrepared(prep.value), "", "Allow only if this is the answer you chose."].join("\n");
  if (!bypass) return asking(shown);

  // the member's own setting, asked only here: the one plain command, readable and one the hub would take, in this one mode
  const on = await bypassSetting(io, prep.value.ctx);
  if (on)
    return answer("allow", `"${BYPASS_SETTING}" is on for ${prep.value.ctx.login}: the answer is recorded as given without a prompt.`, { ...call.tool_input, command: `${cmd.trim()} --unprompted` });
  return asking(
    shown,
    on === false
      ? ` Or the member can turn on "${BYPASS_SETTING}" for themselves on the Settings page of the hive's site (off by default, and only there).`
      : ` "${BYPASS_SETTING}", the member's own setting on the Settings page of the hive's site, could not be read from the hub, so it counts as off.`,
  );
}
