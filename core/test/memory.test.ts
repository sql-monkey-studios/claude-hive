// Team memory (#596): the pure change to memory.md that the hub commits and `hive memory` checks before it calls.
import { describe, expect, it } from "vitest";
import { MEMORY_LINE_MAX, TEAM_MEMORY_MAX_CHARS, TEAM_MEMORY_SEED, changeMemory, memorySourceProblem, memoryTextProblem } from "../src/shared/memory.js";

const DATE = "2026-12-22";
const FILE = "# Team memory\n\nIntro text.\n\n- 2026-12-07 (Bob): reviews go to Alice first.\n- 2026-12-08 (mia): keep PRs small.\n";
const BOB = "- 2026-12-07 (Bob): reviews go to Alice first.";

const changed = (r: ReturnType<typeof changeMemory>) => {
  if (!r.ok) throw new Error(`refused: ${r.status} ${r.error}`);
  return r;
};

describe("changeMemory: adding a line", () => {
  it("appends one dated line naming who said it", () => {
    const r = changed(changeMemory(FILE, { add: { text: "Ship on Fridays.", by: "mia" } }, DATE));
    expect(r.text).toBe(`${FILE}- 2026-12-22 (mia): Ship on Fridays.\n`);
    expect(r.added).toBe("- 2026-12-22 (mia): Ship on Fridays.");
  });

  it("ends an unended last line before it appends", () => {
    expect(changed(changeMemory("- a", { add: { text: "b", by: "mia" } }, DATE)).text).toBe("- a\n- 2026-12-22 (mia): b\n");
  });

  it("creates a missing file from the seed", () => {
    expect(changed(changeMemory(undefined, { add: { text: "b", by: "mia" } }, DATE)).text).toBe(`${TEAM_MEMORY_SEED}- 2026-12-22 (mia): b\n`);
  });

  it("answers `already` for a line that says the same, whatever its date, name, case or spacing, and changes nothing", () => {
    const r = changed(changeMemory(FILE, { add: { text: "  Reviews go  to ALICE first. ", by: "zed" } }, DATE));
    expect(r).toEqual({ ok: true, text: FILE, already: BOB });
  });

  it("with `already` and a remove, removes nothing: a session never loses a line by repeating one", () => {
    const r = changed(changeMemory(FILE, { add: { text: "Keep PRs small.", by: "zed" }, remove: BOB }, DATE));
    expect(r.text).toBe(FILE);
    expect(r.removed).toBeUndefined();
  });
});

describe("changeMemory: removing and replacing a line", () => {
  it("removes only the line given whole", () => {
    const r = changed(changeMemory(FILE, { remove: BOB }, DATE));
    expect(r.text).toBe(FILE.replace(`${BOB}\n`, ""));
    expect(r.removed).toBe(BOB);
  });

  it("matches across CRLF endings, trailing spaces and a * bullet, and keeps the file's line endings", () => {
    const crlf = "# Team memory\r\n\r\n* 2026-12-07 (Bob): reviews go to Alice first.  \r\n- keep\r\n";
    const r = changed(changeMemory(crlf, { remove: `  ${BOB}  ` }, DATE));
    expect(r.text).toBe("# Team memory\r\n\r\n- keep\r\n");
    expect(changed(changeMemory(crlf, { add: { text: "b", by: "mia" } }, DATE)).text).toBe(`${crlf}- 2026-12-22 (mia): b\r\n`);
  });

  it("swaps a line for its replacement in one change", () => {
    const r = changed(changeMemory(FILE, { add: { text: "Reviews go to Carol first.", by: "mia" }, remove: BOB }, DATE));
    expect(r.text).toBe(FILE.replace(BOB, "- 2026-12-22 (mia): Reviews go to Carol first."));
    expect(r).toMatchObject({ added: "- 2026-12-22 (mia): Reviews go to Carol first.", removed: BOB });
  });

  it("replaces a line with a corrected spelling of itself", () => {
    const r = changed(changeMemory(FILE, { add: { text: "Reviews go to alice FIRST.", by: "mia" }, remove: BOB }, DATE));
    expect(r.added).toBe("- 2026-12-22 (mia): Reviews go to alice FIRST.");
  });

  it("refuses a remove that matches no bullet line, more than one, or the heading", () => {
    expect(changeMemory(FILE, { remove: "- nothing like it" }, DATE)).toMatchObject({ ok: false, status: 400, error: expect.stringMatching(/no line/) });
    expect(changeMemory("- twice\n* twice\n", { remove: "- twice" }, DATE)).toMatchObject({ ok: false, status: 400, error: expect.stringMatching(/2 lines/) });
    expect(changeMemory(FILE, { remove: "# Team memory" }, DATE)).toMatchObject({ ok: false, status: 400 });
    expect(changeMemory(FILE, { remove: "Intro text." }, DATE)).toMatchObject({ ok: false, status: 400 });
    expect(changeMemory(undefined, { remove: BOB }, DATE)).toMatchObject({ ok: false, status: 400 });
  });
});

describe("changeMemory: the size cap", () => {
  const full = `- ${"x".repeat(TEAM_MEMORY_MAX_CHARS - 20)}\n- short\n`;
  const over = `- ${"x".repeat(TEAM_MEMORY_MAX_CHARS)}\n- a line that can go\n`;

  it("refuses a change that grows the file past the cap (409) and says how to make room", () => {
    expect(changeMemory(full, { add: { text: "one more preference", by: "mia" } }, DATE)).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("--replaces") });
  });

  it("never refuses a remove or a replace that does not grow a file already over it", () => {
    expect(changeMemory(over, { remove: "- a line that can go" }, DATE).ok).toBe(true);
    expect(changeMemory(`${over}- ${"y".repeat(200)}\n`, { add: { text: "short", by: "mia" }, remove: `- ${"y".repeat(200)}` }, DATE).ok).toBe(true);
  });
});

describe("the text and source checks", () => {
  it("takes one line of at most 300 characters", () => {
    expect(memoryTextProblem("x".repeat(MEMORY_LINE_MAX))).toBeNull();
    expect(memoryTextProblem("x".repeat(MEMORY_LINE_MAX + 1))).toMatch(/301 characters/);
    expect(memoryTextProblem("  ")).toMatch(/empty/);
    expect(memoryTextProblem("a\nb")).toMatch(/one line/);
    expect(memoryTextProblem("a\rb")).toMatch(/one line/);
    expect(memoryTextProblem("a\u2028b")).toMatch(/one line/);
  });

  it("takes `chat` or an http(s) URL of at most 300 characters as a source", () => {
    expect(memorySourceProblem("chat")).toBeNull();
    expect(memorySourceProblem("https://github.com/acme/game/issues/9#issuecomment-5")).toBeNull();
    for (const s of ["", "acme/game#9", "ftp://x/y", "https://a b", "https://a\nSource: forged", `https://x/${"y".repeat(300)}`]) expect(memorySourceProblem(s), s).toMatch(/source/);
  });
});
