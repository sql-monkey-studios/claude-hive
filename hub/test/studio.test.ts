import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubDb } from "../src/server/db.js";
import { GitHubError, type Account, type GitHub } from "../src/server/github.js";
import { parseActive, parseLimits, parseSettings, parseStack, parseTicketMaker } from "../src/server/parse.js";
import { HubStore } from "../src/server/store.js";

describe("studio file parsers", () => {
  it("reads the stack top first, skipping comments, junk and duplicates", () => {
    expect(parseStack("# header\no/a\n\no/b  # note\nnot a repo\no/a\r\n")).toEqual(["o/a", "o/b"]);
  });
  it("reads on/off lines; unlisted handles are on", () => {
    const m = parseActive("# x\nsam=off\ntk = on # back\nbad=maybe\n");
    expect([...m.entries()]).toEqual([["sam", false], ["tk", true]]);
  });
  it("reads ticket limits per handle; keys optional, bad values ignored", () => {
    const m = parseLimits("# head five_h=1\nTK five_h=90 weekly=70 auto_file=1\nsam weekly=50 auto_file=0 # note\nbo five_h=0 weekly=101 five_h=x auto_file=2 auto_file=yes\nTK five_h=5\n");
    expect([...m.entries()]).toEqual([
      ["tk", { fiveHour: 90, weekly: 70, autoFile: true }],
      ["sam", { fiveHour: null, weekly: 50, autoFile: false }],
      ["bo", { fiveHour: null, weekly: null, autoFile: null }],
    ]);
  });
});

/** a fake studio repo in memory, with GitHub's sha checks */
function fakeStudio(files: Record<string, string>, studioAccounts: Account[], projectAccounts: Account[]) {
  const shas: Record<string, number> = Object.fromEntries(Object.keys(files).map((k) => [k, 1]));
  const commits: string[] = [];
  let raceOnce = false;
  const gh = {
    roster: async (repo: string, dir?: string) => (dir === "accounts" ? studioAccounts : projectAccounts),
    openIssues: async () => [],
    recentMerges: async () => [],
    epics: async () => [],
    markdownDocs: async () => [{ path: "README.md", url: "u" }],
    file: async (_repo: string, path: string) => (path in files ? { text: files[path], sha: String(shas[path]) } : null),
    putFile: async (_repo: string, path: string, text: string, sha: string | null, message: string) => {
      if (raceOnce) {
        raceOnce = false;
        shas[path] = (shas[path] ?? 0) + 1; // someone else committed first
        throw new GitHubError(409, "stale");
      }
      if ((sha ?? null) !== (path in files ? String(shas[path]) : null)) throw new GitHubError(409, "stale");
      files[path] = text;
      shas[path] = (shas[path] ?? 0) + 1;
      commits.push(message);
      return String(shas[path]);
    },
  };
  return { gh: gh as unknown as GitHub, files, commits, race: () => (raceOnce = true) };
}

const acct = (handle: string, rank: number): Account => ({ handle, displayName: handle.toUpperCase(), rank, reserve: false });
const projects = [
  { id: "derelict", name: "Derelict", repo: "o/derelict", topicEnv: "A" },
  { id: "pickfight", name: "Pickfight", repo: "o/pickfight", topicEnv: "B" },
];

let stores: HubStore[] = [];
afterEach(() => {
  for (const s of stores) s.stop();
  stores = [];
});

async function makeStore(files: Record<string, string>, studioAccounts = [acct("tk", 1), acct("sam", 2)], projectAccounts = [acct("tk", 1)]) {
  const f = fakeStudio(files, studioAccounts, projectAccounts);
  const store = new HubStore({
    config: { hiveName: "h", studioName: "s", studio: { repo: "o/studio" }, projects },
    db: new HubDb(":memory:"),
    github: f.gh,
    topics: {},
  });
  stores.push(store);
  await store.start();
  return { store, ...f };
}

describe("studio hive state", () => {
  it("uses the studio roster for every project and appends unlisted projects to the stack", async () => {
    const { store } = await makeStore({ "hive/projects.conf": "o/pickfight\n", "hive/accounts-active.conf": "tk=on\nsam=off\n" });
    const s = store.studioState();
    expect(s.rosterFrom).toBe("studio");
    expect(s.stack.map((x) => [x.name, x.projectId])).toEqual([["Pickfight", "pickfight"], ["Derelict", "derelict"]]);
    expect(s.accounts.map((a) => [a.handle, a.active])).toEqual([["tk", true], ["sam", false]]);
    // one userbase: derelict's tab shows sam even though only tk has a conf in the game repo
    expect(store.state("derelict")!.accounts.map((a) => [a.handle, a.active])).toEqual([["tk", true], ["sam", false]]);
    expect(store.allowedHandles()).toEqual(new Set(["tk", "sam"]));
    expect(s.docs.map((d) => d.path)).toEqual(["README.md"]);
  });

  it("falls back to the union of game repo rosters while the studio repo has no accounts", async () => {
    const { store } = await makeStore({}, [], [acct("tk", 1), acct("agage-JG", 3)]);
    expect(store.studioState().rosterFrom).toBe("projects");
    expect(store.studioState().accounts.map((a) => a.handle)).toEqual(["tk", "agage-JG"]);
  });

  it("orders the roster by the accounts file; the highest account that is in is the triagemaster", async () => {
    const { store } = await makeStore({ "hive/accounts-active.conf": "# head\nsam=off\ntk=on\n" }, [acct("tk", 1), acct("sam", 2), acct("austin", 3)]);
    // file order first (sam, tk), then unlisted accounts by rank
    expect(store.studioState().accounts.map((a) => a.handle)).toEqual(["sam", "tk", "austin"]);
    // sam is out, so tk holds the role
    expect(store.state("derelict")!.triagemaster).toBe("tk");
  });

  it("shows each account's limits in force (own line, then \"*\", then 95/90/on)", async () => {
    const reserve = { ...acct("res", 3), reserve: true };
    const { store } = await makeStore(
      { "hive/account-limits.conf": "# keep me\nsam five_h=90 weekly=70\n" },
      [acct("tkneeland", 1), acct("sam", 2), reserve],
    );
    const limits = () => Object.fromEntries(store.studioState().accounts.map((a) => [a.handle, a.limits]));
    const dflt = { fiveHour: 95, weekly: 90, autoFile: true, maxWorkers: 3 };
    expect(limits()).toEqual({ tkneeland: dflt, sam: { fiveHour: 90, weekly: 70, autoFile: true, maxWorkers: 3 }, res: dflt });
  });

  it("writes nothing to the old .conf files: with no hive on the site every studio control answers 404", async () => {
    const { store, files, commits } = await makeStore({ "hive/accounts-active.conf": "tk=on\n" });
    const before = { ...files };
    const none = { status: 404 };
    await expect(store.setActive("tk", "sam", false)).rejects.toMatchObject(none);
    await expect(store.setLimits("tk", "sam", { fiveHour: 50, weekly: 50 })).rejects.toMatchObject(none);
    await expect(store.setTicketMaker("tk", "o/derelict", "off")).rejects.toMatchObject(none);
    await expect(store.setOrder("tk", ["sam", "tk"])).rejects.toMatchObject(none);
    await expect(store.setStack("tk", ["o/pickfight", "o/derelict"])).rejects.toMatchObject(none);
    expect(files).toEqual(before);
    expect(commits).toEqual([]);
  });

  it("a \"*\" line in the file is the default for everyone without their own value", async () => {
    const { store } = await makeStore({ "hive/account-limits.conf": "* five_h=97 auto_file=0\nsam weekly=80\n" }, [acct("tkneeland", 1), acct("sam", 2)]);
    const limits = () => Object.fromEntries(store.studioState().accounts.map((a) => [a.handle, a.limits]));
    expect(limits()).toEqual({ tkneeland: { fiveHour: 97, weekly: 90, autoFile: false, maxWorkers: 3 }, sam: { fiveHour: 97, weekly: 80, autoFile: false, maxWorkers: 3 } });
  });

  it("parses studio settings, keeping only known keys in range", () => {
    expect(parseSettings("# reset_spend_hours=1\nreset_spend_hours = 12 # note\noffline_hours=0\nready_ticket_min=x\nchat_switch_margin=50\nbogus=3\n")).toEqual({
      resetSpendHours: 12, // a chat_switch_margin line left in an old file is ignored
    });
  });

  it("parses ticket-maker modes per game, ignoring bad lines", () => {
    expect([...parseTicketMaker("# o/a=off\nO/Derelict = suggestions\r\no/pf=maybe\nnot a repo=off\no/m3=off # note\n")]).toEqual([
      ["o/derelict", "suggestions"],
      ["o/m3", "off"],
    ]);
  });

  it("has no studio-specific owner names in the hub's source", () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
    const src = walk(join(__dirname, "../src")).filter((f) => /\.(ts|tsx)$/.test(f));
    expect(src.length).toBeGreaterThan(5);
    for (const f of src) expect(readFileSync(f, "utf8"), f).not.toMatch(/tkneeland|tommykneeland|STUDIO_OWNERS/i);
  });

});
