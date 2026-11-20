import { afterEach, describe, expect, it } from "vitest";
import { HubDb } from "../src/server/db.js";
import { GitHubError, type Account, type GitHub } from "../src/server/github.js";
import { parseActive, parseStack, renderActive, renderStack, setConfLines } from "../src/server/parse.js";
import { HubStore } from "../src/server/store.js";

describe("studio file parsers", () => {
  it("reads the stack top first, skipping comments, junk and duplicates", () => {
    expect(parseStack("# header\no/a\n\no/b  # note\nnot a repo\no/a\r\n")).toEqual(["o/a", "o/b"]);
  });
  it("reads on/off lines; unlisted handles are on", () => {
    const m = parseActive("# x\nsam=off\ntk = on # back\nbad=maybe\n");
    expect([...m.entries()]).toEqual([["sam", false], ["tk", true]]);
  });
  it("rewrites the accounts file in queue order, keeping the header", () => {
    expect(renderActive("# head\n# sam=on (example)\nsam=off\ntk=on\n", [["tk", true], ["sam", false]])).toBe("# head\n# sam=on (example)\ntk=on\nsam=off\n");
  });
  it("rewrites one key and keeps the rest, or appends it", () => {
    const text = "# head\n# sam=on (example)\nsam=on\ntk=on\n";
    expect(setConfLines(text, [["sam", "off"]])).toBe("# head\n# sam=on (example)\nsam=off\ntk=on\n");
    expect(setConfLines(text, [["agage-JG", "off"]])).toBe(`${text}agage-JG=off\n`);
  });
  it("keeps the stack header and replaces the repo lines", () => {
    expect(renderStack("# a\n# b\no/x\no/y\n", ["o/y", "o/x"])).toBe("# a\n# b\no/y\no/x\n");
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

  it("switching an account out commits, announces in every project's stream, and survives a race", async () => {
    const { store, files, commits, race } = await makeStore({ "hive/accounts-active.conf": "# keep me\ntk=on\n" });
    race();
    await store.setActive("tk", "SAM", false);
    expect(files["hive/accounts-active.conf"]).toBe("# keep me\ntk=on\nsam=off\n");
    expect(commits).toEqual(["hub: tk switched out sam"]);
    expect(store.studioState().accounts.find((a) => a.handle === "sam")!.active).toBe(false);
    expect(store.state("pickfight")!.stream.map((m) => `${m.from} ${m.text}`)).toEqual(["tk switched sam out of the hive"]);
    await expect(store.setActive("tk", "nobody", true)).rejects.toMatchObject({ status: 400 });
  });

  it("orders the roster by the accounts file; the highest account that is in is the triagemaster", async () => {
    const { store, files, commits } = await makeStore({ "hive/accounts-active.conf": "# head\nsam=off\ntk=on\n" }, [acct("tk", 1), acct("sam", 2), acct("austin", 3)]);
    // file order first (sam, tk), then unlisted accounts by rank
    expect(store.studioState().accounts.map((a) => a.handle)).toEqual(["sam", "tk", "austin"]);
    // sam is out, so tk holds the role
    expect(store.state("derelict")!.triagemaster).toBe("tk");
    await store.setOrder("sam", ["austin", "SAM", "tk"]);
    expect(files["hive/accounts-active.conf"]).toBe("# head\naustin=on\nsam=off\ntk=on\n");
    expect(commits).toEqual(["hub: sam reordered the triagemaster queue"]);
    expect(store.studioState().accounts.map((a) => a.handle)).toEqual(["austin", "sam", "tk"]);
    expect(store.state("derelict")!.triagemaster).toBe("austin");
    expect(store.studioState().triagemasters.find((t) => t.projectId === "derelict")!.handle).toBe("austin");
    expect(store.studioState().activity.at(-1)!.text).toBe("set the triagemaster order: AUSTIN > SAM > TK");
    await store.setActive("tk", "austin", false);
    expect(store.state("pickfight")!.triagemaster).toBe("tk");
    await expect(store.setOrder("sam", ["tk", "sam"])).rejects.toMatchObject({ status: 409 });
  });

  it("reorders the stack, creating the file if missing, and refuses a stale list", async () => {
    const { store, files } = await makeStore({});
    await store.setStack("sam", ["o/pickfight", "o/derelict"]);
    expect(parseStack(files["hive/projects.conf"])).toEqual(["o/pickfight", "o/derelict"]);
    expect(files["hive/projects.conf"]).toMatch(/^# Project priority stack/);
    expect(store.studioState().activity.at(-1)!.text).toBe("set the project priority: Pickfight > Derelict");
    await expect(store.setStack("sam", ["o/pickfight"])).rejects.toMatchObject({ status: 409 });
  });
});
