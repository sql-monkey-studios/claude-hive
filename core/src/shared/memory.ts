// Team memory (#385, #596): memory.md at the root of a hive's config repo, the standing preferences every session's prompt
// carries, one dated bullet line each. Sessions change it only through the hub (ADR 0007); `hive memory` checks the text and
// source before it calls, the hub checks everything. Shared by the core and the hub, so it imports nothing.

export const TEAM_MEMORY_FILE = "memory.md";
/** the most characters of memory.md a session's prompt carries (about 2,000 tokens); the rest is cut, with a note */
export const TEAM_MEMORY_MAX_CHARS = 8000;
/** the most characters of one preference */
export const MEMORY_LINE_MAX = 300;
/** the most characters of a source URL */
export const MEMORY_SOURCE_MAX = 300;
/** every change ends every running pass in the hive (#512), so a hive takes only this many in any 24 hours */
export const MEMORY_CHANGES_PER_DAY = 6;
/** and one caller only this many of them */
export const MEMORY_CHANGES_PER_LOGIN_PER_DAY = 3;
/** how the header of memory.md says it is changed */
export const TEAM_MEMORY_HOW = "Lines are added with `hive memory add` and replaced or removed with `hive memory`, through the hub.";
/** what the header of a hive made before #596 says instead; a prompt shows TEAM_MEMORY_HOW in its place */
export const TEAM_MEMORY_OLD_HOW = "Add a dated line with who said it, in a small PR to this repo.";
/** a new hive's memory.md, and what the hub starts a missing one with */
export const TEAM_MEMORY_SEED = `# Team memory\n\nStanding preferences every hive session should know, one dated line each with who said it. ${TEAM_MEMORY_HOW} Answers to Decisions go in the settled log (the decisions/ folder), not here.\n`;

export interface MemoryChange {
  /** the preference alone (no date, no dash) and the login of the member who said it */
  add?: { text: string; by: string };
  /** a whole bullet line to take out */
  remove?: string;
}

export type MemoryResult =
  | { ok: true; text: string; added?: string; removed?: string; already?: string }
  | { ok: false; status: 400 | 409; error: string };

/** characters a reader cannot see, or that steer how the text around them is read: controls, bidi and zero-width marks, tag
 * characters, lone surrogates and line separators */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

/** why `what` cannot be taken for a hidden character in it (named by its code point), or null */
function hiddenProblem(what: string, s: string): string | null {
  const found = HIDDEN.exec(s)?.[0];
  if (found === undefined) return null;
  const code = found.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
  return `the ${what} holds an invisible or control character (U+${code}): type it again in plain characters`;
}

export const memoryLine = (date: string, by: string, text: string): string => `- ${date} (${by}): ${text.trim()}`;

/** why this preference cannot be a memory line, or null */
export function memoryTextProblem(text: string): string | null {
  const t = text.trim();
  if (!t) return "the text is empty";
  if (/[\r\n\u2028\u2029]/.test(t)) return "the text must be one line";
  const hidden = hiddenProblem("text", t);
  if (hidden) return hidden;
  if (t.length > MEMORY_LINE_MAX) return `the text is ${t.length} characters; a memory line takes at most ${MEMORY_LINE_MAX}`;
  return null;
}

/** why this cannot be a line's source, or null */
export function memorySourceProblem(source: string): string | null {
  const hidden = hiddenProblem("source", source);
  if (hidden) return hidden;
  if (source === "chat" || (source.length <= MEMORY_SOURCE_MAX && /^https?:\/\/\S+$/.test(source))) return null;
  return `the source must be the URL the feedback came from (http or https, at most ${MEMORY_SOURCE_MAX} characters), or chat when it came in a chat with no link`;
}

const bare = (line: string) => line.replace(/\r?\n$/, "");
const isBullet = (line: string) => /^\s*[-*]\s/.test(line);
/**
 * whether the entry at `at` goes on below its first line. The line right after it may only be blank, another top-level bullet
 * or a heading: anything else (indented or not, a sub-bullet too) is read as part of it. After a blank line, only an indented
 * line is.
 */
function carriesOn(lines: readonly string[], at: number): boolean {
  const rest = lines.slice(at + 1).map(bare);
  const first = rest.findIndex((l) => l.trim());
  if (first < 0) return false;
  return first === 0 ? !/^([-*]|#{1,6})\s/.test(rest[0]!) : /^\s/.test(rest[first]!);
}
/** a line as it is matched: both sides trimmed, `* ` the same as `- ` */
const norm = (line: string) => bare(line).trim().replace(/^[-*]\s+/, "- ");
const fold = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
/** what a bullet line says, without its date and name */
const said = (line: string) => fold(norm(line).replace(/^- /, "").replace(/^\d{4}-\d{2}-\d{2}(\s*\([^)]*\))?\s*:\s*/, ""));

/**
 * memory.md after one change, `date` being the day the new line carries. `cur` is undefined when the file does not exist.
 * `already` means nothing changes: a line says the same thing, and then the remove is not made either.
 */
export function changeMemory(cur: string | undefined, change: MemoryChange, date: string): MemoryResult {
  const before = cur ?? TEAM_MEMORY_SEED;
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  // each line keeps its own ending, so the lines the change does not touch stay byte for byte
  const lines = before.split(/(?<=\n)/);
  const target = change.remove === undefined ? undefined : norm(change.remove);
  if (change.add) {
    const want = fold(change.add.text);
    const same = lines.find((l) => isBullet(l) && norm(l) !== target && said(l) === want);
    if (same !== undefined) return { ok: true, text: before, already: bare(same).trim() };
  }
  const added = change.add ? memoryLine(date, change.add.by, change.add.text) : undefined;
  let removed: string | undefined;
  if (target !== undefined) {
    const at = lines.flatMap((l, i) => (isBullet(l) && norm(l) === target ? [i] : []));
    if (!at.length) return { ok: false, status: 400, error: `no line in ${TEAM_MEMORY_FILE} is "${change.remove!.trim()}": give the whole bullet line as the file has it, in a file (--replaces-file or --line-file)` };
    if (at.length > 1) return { ok: false, status: 400, error: `${at.length} lines in ${TEAM_MEMORY_FILE} are "${change.remove!.trim()}": a member has to take the copies out in git` };
    if (carriesOn(lines, at[0]!))
      return { ok: false, status: 400, error: `the entry "${change.remove!.trim()}" in ${TEAM_MEMORY_FILE} wraps onto the next line: a member has to edit that entry in git` };
    const old = lines[at[0]!]!;
    removed = bare(old).trim();
    lines.splice(at[0]!, 1, ...(added ? [`${added}${old.slice(bare(old).length)}`] : []));
  } else if (added) {
    const last = lines.at(-1);
    if (last && !last.endsWith("\n")) lines[lines.length - 1] = `${last}${eol}`;
    lines.push(`${added}${eol}`);
  }
  const text = lines.join("");
  if (text === before) return { ok: true, text, ...(added ? { already: added } : {}) };
  // counted as the prompt counts it (session.ts memoryText): trimmed
  const size = text.trim().length;
  if (size > TEAM_MEMORY_MAX_CHARS && size > before.trim().length)
    return { ok: false, status: 409, error: `${TEAM_MEMORY_FILE} would be ${size} characters, over the ${TEAM_MEMORY_MAX_CHARS}-character cap: replace a stale line with --replaces-file, or remove one first` };
  return { ok: true, text, ...(added ? { added } : {}), ...(removed !== undefined ? { removed } : {}) };
}
