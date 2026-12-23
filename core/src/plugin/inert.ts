// Which Bash commands only CARRY a guarded command's words, as data (#643): a search for them, or a quoted heredoc written to a
// file. Both guards (guard.ts and decideconfirm.ts) let such a command pass without judging its words. This is an allowlist of two
// shapes, not a shell parser: whatever is not read with certainty as one of them is judged as before. PowerShell has no inert shape.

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
        // bash removes a backslash-newline here: kept, it would hide the `-` that starts an option (`"\<newline>--pre=x"`)
        if (d !== "\n") cur += /["\\$`]/.test(d) ? d : c + d;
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

/**
 * The options each search tool may carry: none of them runs a program. `flags` take no value; `valued` take the rest of their word,
 * or else the whole next word, exactly as the tool does (that is what keeps the reading of `--` right). Anything else is refused,
 * among it `rg --pre` and `--hostname-bin`, `git grep -O` / `--open-files-in-pager`, and `-f`.
 */
const SEARCH = {
  grep: { flags: "nilLwvcEFGPIhHoqrRsxab", valued: "eABCm" },
  rg: { flags: "nilLwvcFPIHoqsxuSNU", valued: "eABCmgt" },
  gitGrep: { flags: "nilLwvcEFGPIhHoqrpWa", valued: "eABC" },
};
const LONG_FLAG = /^--(line-number|ignore-case|files-with-matches|count|word-regexp|invert-match|extended-regexp|fixed-strings|recursive|only-matching|no-messages|hidden|no-ignore|heading|no-heading|cached|untracked)$/;
/** a long option with a value, only in the one-word `=` form */
const LONG_VALUED = /^--(regexp|include|exclude|exclude-dir|glob|type|context|after-context|before-context|color|max-count)=/;

/** one plain `grep`, `egrep`, `fgrep`, `rg` or `git grep`, by that bare name (a path could name any script), with listed options only */
function isSearch(cmd: string): boolean {
  if (/[^\S \t\n]|\0/.test(cmd)) return false;
  const words = plainWords(cmd, "~");
  if (!words) return false;
  const [name, second] = words;
  const tool = name === "grep" || name === "egrep" || name === "fgrep" ? SEARCH.grep : name === "rg" ? SEARCH.rg : name === "git" && second === "grep" ? SEARCH.gitGrep : null;
  if (!tool) return false;
  const short = new RegExp(`^-(?=.)[${tool.flags}]*(?:([${tool.valued}])(.*))?$`);
  for (let i = tool === SEARCH.gitGrep ? 2 : 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--") return true; // the rest are patterns and paths
    if (w === "-" || !w.startsWith("-") || /^-\d+$/.test(w) || LONG_FLAG.test(w) || LONG_VALUED.test(w)) continue;
    const m = short.exec(w);
    if (!m) return false;
    if (m[1] !== undefined && m[2] === "") i++; // the next word is this option's value, whatever it looks like
  }
  return true;
}

const TARGET = String.raw`([A-Za-z0-9_./~:+@-]+|'[^']+'|"[^"$\x60\\]+")`;
const DELIMITER = String.raw`<<[ \t]*'([A-Za-z_][A-Za-z0-9_]*)'`;
const REDIRECT = String.raw`>>?[ \t]*` + TARGET;
// a space before `<<`: in `> 2<<'EOF'` bash reads `2` as a descriptor, not as the file
const TO_FILE_FIRST = new RegExp(String.raw`^[ \t]*cat[ \t]*${REDIRECT}[ \t]+${DELIMITER}[ \t]*$`);
const DELIMITER_FIRST = new RegExp(String.raw`^[ \t]*cat[ \t]*${DELIMITER}[ \t]*${REDIRECT}[ \t]*$`);

/**
 * `cat > file <<'WORD'` (or `>>`, in either order), the body, and the `WORD` line, with nothing after it. The quoted delimiter makes
 * bash take the body literally, and `cat` only writes it.
 */
function isQuotedHeredocToFile(cmd: string): boolean {
  // a carriage return or a NUL could make the delimiter line read differently by the time bash sees it
  if (/[\r\0]/.test(cmd)) return false;
  const lines = cmd.split("\n");
  const first = lines[0]!;
  const a = TO_FILE_FIRST.exec(first);
  const b = a ? null : DELIMITER_FIRST.exec(first);
  const target = a ? a[1] : b?.[2];
  const word = a ? a[2] : b?.[1];
  // /dev/tcp and the like are not files
  if (!target || !word || /^['"]?\/+(dev|proc)\//.test(target)) return false;
  const end = lines.indexOf(word, 1);
  return end > 0 && lines.slice(end + 1).every((l) => l === "");
}

/** is every word in this Bash command data: it cannot run any of them */
export const onlyCarries = (cmd: string): boolean => isSearch(cmd) || isQuotedHeredocToFile(cmd);
