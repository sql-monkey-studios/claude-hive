// Team memory (#596): the pure change to memory.md that the hub commits and `hive memory` checks before it calls.
import { resolve as resolvePath } from "node:path";
import { describe, expect, it } from "vitest";
import { out } from "../src/io/fake.js";
import { memoryCommand } from "../src/memory.js";
import { HIVE, P, hiveFiles, world } from "./helpers.js";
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

describe("changeMemory: a bullet that wraps onto the next line is edited in git", () => {
  const line = "- 2026-12-07 (Bob): keep PRs small and";
  const change = (cur: string) => [changeMemory(cur, { remove: line }, DATE), changeMemory(cur, { remove: line, add: { text: "other", by: "mia" } }, DATE)];

  it("refuses an unindented continuation, a nested sub-bullet and a second paragraph", () => {
    for (const tail of ["squash them.\n", "  - except hotfixes\n", "\n  and squash them.\n"]) {
      for (const r of change(`# Team memory\n\n${line}\n${tail}`)) expect(r).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("wraps") });
    }
  });

  it("lets an entry followed by a blank line, a top-level bullet, a heading or nothing be changed", () => {
    for (const tail of ["", "\nA closing note.\n", "- next\n", "* next\n", "## More\n"]) {
      for (const r of change(`# Team memory\n\n${line}\n${tail}`)) expect(r).toMatchObject({ ok: true, removed: line });
    }
  });

  const wrapped = "# Team memory\n\n- 2026-12-07 (Bob): reviews go to Alice\n  first, then Carol.\n- next\n";
  const first = "- 2026-12-07 (Bob): reviews go to Alice";

  it("refuses to remove or replace it (400), on LF and CRLF files", () => {
    for (const cur of [wrapped, wrapped.replaceAll("\n", "\r\n"), wrapped.replace("  first", "\tfirst")]) {
      for (const change of [{ remove: first }, { add: { text: "Reviews go to Dan.", by: "mia" }, remove: first }]) {
        expect(changeMemory(cur, change, DATE)).toMatchObject({ ok: false, status: 400, error: expect.stringMatching(/wraps.*a member has to edit that entry in git/) });
      }
    }
  });

  it("still takes out a bullet followed by a blank line", () => {
    for (const next of ["", "   "]) {
      expect(changed(changeMemory(`- old\n${next}\n`, { remove: "- old" }, DATE)).text, JSON.stringify(next)).toBe(`${next}\n`);
    }
  });
});

const HIDDEN = { NUL: "\u0000", ESC: "\u001b", TAB: "\t", "U+0085": "\u0085", "U+202E": "\u202e", "U+200B": "\u200b", "U+E0041": "\u{e0041}", "U+2028": "\u2028" };

describe("the text and source checks: invisible and control characters", () => {
  it.each(Object.entries(HIDDEN))("refuses %s in the text and in the source", (_name, c) => {
    expect(memoryTextProblem(`ship${c}it`)).not.toBeNull();
    expect(memorySourceProblem(`https://x.example/a${c}b`)).toMatch(/source/);
  });

  it("takes accents, other scripts and emoji", () => {
    expect(memoryTextProblem("Répondre en français, 日本語 too \u{1f680}")).toBeNull();
  });

  it.each(Object.entries(HIDDEN))("still removes a hand-written line that holds %s", (_name, c) => {
    const line = `- hand${c}written`;
    expect(changed(changeMemory(`${line}\n- keep\n`, { remove: line }, DATE)).text).toBe("- keep\n");
  });
});

// ---------- `hive memory`: what a session or a member types, against a stubbed hub ----------

const CWD = "/work/game";
const POST = `HTTP POST https://hub.example/hives/${HIVE}/memory`;
const URL = "https://github.com/acme/game/issues/9#issuecomment-5";
const ADDED = "- 2026-12-22 (mia): Ship on Fridays.";

function rig(reply: { status?: number; body?: unknown } | "down" = {}) {
  const io = world(hiveFiles());
  const posts: unknown[] = [];
  const headers: Record<string, string>[] = [];
  io.on(`git -C ${CWD} remote get-url origin`, out("https://github.com/acme/game.git\n"))
    .on("gh auth token --user mia", out("tok-mia\n"))
    .on("gh api user --jq .login", out("mia\n"))
    .on(POST, (_a, opts) => {
      headers.push(opts.env ?? {});
      posts.push(JSON.parse(opts.input ?? "null"));
      if (reply === "down") return { ok: false as const, error: "ECONNREFUSED" };
      const body = reply.body ?? { added: ADDED };
      return out(typeof body === "string" ? body : JSON.stringify(body), reply.status === undefined || reply.status === 200 ? 0 : reply.status);
    });
  const said: string[] = [];
  const run = (...args: string[]) => memoryCommand(io, P, args, { say: (l) => said.push(l), cwd: CWD });
  const file = (name: string, text: string) => {
    io.files.set(resolvePath(CWD, name), text);
    return name;
  };
  return { run, file, posts, headers, said, text: () => said.join("\n") };
}

/** two apostrophes, backticks and `$`: what cannot be single-quoted on a command line */
const HARD = "- 2026-12-07 (bo): don't say \"can't\": run `make` with $HOME.";
const ADD = ["add", "--text", "Ship on Fridays.", "--by", "mia", "--source", URL];

describe("hive memory add", () => {
  it("posts one line to the hive's memory route, signed in as the gh login, and prints what landed", async () => {
    const r = rig();
    expect(await r.run(...ADD)).toBe(0);
    expect(r.posts).toEqual([{ add: { text: "Ship on Fridays.", by: "mia", source: URL } }]);
    expect(r.headers[0]).toMatchObject({ Authorization: "GitHub tok-mia" });
    expect(r.said).toEqual([`added: ${ADDED}`]);
  });

  it("--text-file arrives as written, one trailing newline (the heredoc's) dropped, and takes --source chat and --in", async () => {
    const r = rig();
    const f = r.file("t.txt", "Price it at $5 and run `make`.\n");
    expect(await r.run("add", "--text-file", f, "--by", "mia", "--source", "chat", "--in", HIVE)).toBe(0);
    expect(r.posts).toEqual([{ add: { text: "Price it at $5 and run `make`.", by: "mia", source: "chat" } }]);
  });

  it("--replaces-file swaps a whole line, and says both", async () => {
    const r = rig({ body: { added: ADDED, removed: "- 2026-12-07 (bo): ship on Mondays." } });
    expect(await r.run(...ADD, "--replaces-file", r.file("mondays.txt", "- 2026-12-07 (bo): ship on Mondays.\n"))).toBe(0);
    expect(r.posts).toEqual([{ add: { text: "Ship on Fridays.", by: "mia", source: URL }, remove: "- 2026-12-07 (bo): ship on Mondays." }]);
    expect(r.said).toEqual(["removed: - 2026-12-07 (bo): ship on Mondays.", `added: ${ADDED}`]);
  });

  it("--replaces-file takes a line with apostrophes, backticks and $ as it is written", async () => {
    const r = rig({ body: { added: ADDED, removed: HARD } });
    const f = r.file("old.txt", `${HARD}\n`);
    expect(await r.run(...ADD, "--replaces-file", f)).toBe(0);
    expect(r.posts).toEqual([{ add: { text: "Ship on Fridays.", by: "mia", source: URL }, remove: HARD }]);
  });

  it("exits 0 on a line that was already there", async () => {
    const r = rig({ body: { already: ADDED } });
    expect(await r.run(...ADD)).toBe(0);
    expect(r.said).toEqual([`already there: ${ADDED} (nothing was changed)`]);
  });

  it("says the old line may still be there when the new one was already there", async () => {
    const r = rig({ body: { already: ADDED } });
    expect(await r.run(...ADD, "--replaces-file", r.file("old.txt", "- old\n"))).toBe(0);
    expect(r.text()).toContain("drop it with `hive memory remove --line-file <f>`");
  });

  it("refuses bad usage before any call: no source, no name, two texts, a long or two-line text, an unknown option", async () => {
    const r = rig();
    const f = r.file("two.txt", "one\ntwo\n");
    for (const [args, why] of [
      [["add", "--text", "x", "--by", "mia"], /--source/],
      [["add", "--text", "x", "--source", URL], /--by/],
      [["add", "--by", "mia", "--source", URL], /--text or --text-file/],
      [[...ADD, "--text-file", f], /not both/],
      [["add", "--text-file", "missing.txt", "--by", "mia", "--source", URL], /cannot read/],
      [["add", "--text-file", f, "--by", "mia", "--source", URL], /one line/],
      [["add", "--text", "x".repeat(301), "--by", "mia", "--source", URL], /301 characters/],
      [["add", "--text", "x", "--by", "mia", "--source", "acme/game#9"], /source must be/],
      [[...ADD, "--date", "2026-01-01"], /unknown option --date/],
      [[...ADD, "stray"], /usage/],
      [["remove"], /--line-file/],
      [["remove", "--line", "- a"], /unknown option --line/],
      [["remove", "--line-file", "missing.txt"], /cannot read/],
      [["remove", "--line-file", r.file("blank.txt", "\n")], /--line-file/],
      [[...ADD, "--replaces", "- a"], /unknown option --replaces/],
      [[...ADD, "--replaces-file", "missing.txt"], /cannot read/],
      [[...ADD, "--replaces-file", r.file("blank2.txt", "\n")], /empty/],
      [["list"], /usage/],
      [[...ADD, "--in", "other/hive"], /does not serve other\/hive/],
    ] as const) {
      r.said.length = 0;
      expect(await r.run(...args), args.join(" ")).toBe(1);
      expect(r.text()).toMatch(why);
    }
    expect(r.posts).toEqual([]);
  });

  it("names only the file forms for a whole line in its usage, so no session is told to quote one", async () => {
    const r = rig();
    expect(await r.run("list")).toBe(1);
    expect(r.text()).toContain("--replaces-file <f>");
    expect(r.text()).toContain("--line-file <f>");
    expect(r.text()).not.toMatch(/--(replaces|line)(?![-\w])/);
  });
});

describe("hive memory remove", () => {
  it("--line-file takes a line with apostrophes, backticks and $ as it is written", async () => {
    const r = rig({ body: { removed: HARD } });
    const f = r.file("line.txt", `${HARD}\n`);
    expect(await r.run("remove", "--line-file", f)).toBe(0);
    expect(r.posts).toEqual([{ remove: HARD }]);
  });

  it("posts the whole line to take out", async () => {
    const r = rig({ body: { removed: ADDED } });
    expect(await r.run("remove", "--line-file", r.file("added.txt", ADDED))).toBe(0);
    expect(r.posts).toEqual([{ remove: ADDED }]);
    expect(r.said).toEqual([`removed: ${ADDED}`]);
  });
});

describe("hive memory: a refusal says why and that nothing was changed, and exits 1", () => {
  it.each([
    [400, "mallory is not a member of this hive", /mallory is not a member/],
    [401, "", /gh auth login/],
    [403, "", /mia is not a member of acme\/acme-hive/],
    [404, "not found", /older hub release/],
    [409, "memory.md would be 8100 characters", /8100 characters/],
    [413, "the request is too large", /too large/],
    [429, "mia has made 3 team memory changes in the last 24 hours", /3 team memory changes/],
    [502, "GitHub answered 500", /GitHub answered 500/],
    [500, "", /answered 500/],
  ])("%i", async (status, error, why) => {
    const r = rig({ status, body: { error } });
    expect(await r.run(...ADD)).toBe(1);
    expect(r.text()).toMatch(why);
    expect(r.text()).toMatch(/[Nn]othing was changed/);
  });

  it("a hub that cannot be reached", async () => {
    const r = rig("down");
    expect(await r.run(...ADD)).toBe(1);
    expect(r.text()).toContain("may or may not have been made: check memory.md");
  });

  it("a 200 that is not the memory route's does not claim the line landed", async () => {
    const r = rig({ body: "<html>" });
    expect(await r.run(...ADD)).toBe(1);
    expect(r.text()).toMatch(/may or may not/);
  });
});
