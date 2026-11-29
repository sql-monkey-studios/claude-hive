import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubDb } from "../src/server/db.js";
import { GitHubError, type Account, type GitHub } from "../src/server/github.js";
import { parseActive, parseLimits, parseSettings, parseStack, parseTicketMaker, renderActive, renderStack, setConfLines, setLimitsLine } from "../src/server/parse.js";
import { HubStore } from "../src/server/store.js";
import { isStudioOwner } from "../src/shared/types.js";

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
  it("reads ticket limits per handle; keys optional, bad values ignored", () => {
    const m = parseLimits("# head five_h=1\nTK five_h=90 weekly=70 auto_file=1\nsam weekly=50 auto_file=0 # note\nbo five_h=0 weekly=101 five_h=x auto_file=2 auto_file=yes\nTK five_h=5\n");
    expect([...m.entries()]).toEqual([
      ["tk", { fiveHour: 90, weekly: 70, autoFile: true }],
      ["sam", { fiveHour: null, weekly: 50, autoFile: false }],
      ["bo", { fiveHour: null, weekly: null, autoFile: null }],
    ]);
  });
  it("sets one handle's limits, keeping other lines and comments; a cleared value drops its key, an empty line goes", () => {
    const text = "# head\n# tk five_h=1 (example)\ntk five_h=90 weekly=70\nsam weekly=50\n";
    const no = { autoFile: null };
    expect(setLimitsLine(text, "TK", { fiveHour: 80, weekly: null, ...no })).toBe("# head\n# tk five_h=1 (example)\ntk five_h=80\nsam weekly=50\n");
    expect(setLimitsLine(text, "sam", { fiveHour: null, weekly: null, ...no })).toBe("# head\n# tk five_h=1 (example)\ntk five_h=90 weekly=70\n");
    expect(setLimitsLine(text, "bo", { fiveHour: 95, weekly: 60, ...no })).toBe(`${text}bo five_h=95 weekly=60\n`);
    expect(setLimitsLine(text, "bo", { fiveHour: null, weekly: null, ...no })).toBe(text);
    expect(setLimitsLine("tk five_h=90 extra=1\n", "tk", { fiveHour: null, weekly: 40, ...no })).toBe("tk weekly=40 extra=1\n");
  });
  it("writes auto_file on the same line: 1, 0, or no key for the game default", () => {
    const text = "tk five_h=90 weekly=70\n";
    expect(setLimitsLine(text, "tk", { fiveHour: 90, weekly: 70, autoFile: true })).toBe("tk five_h=90 weekly=70 auto_file=1\n");
    expect(setLimitsLine(text, "tk", { fiveHour: 90, weekly: 70, autoFile: false })).toBe("tk five_h=90 weekly=70 auto_file=0\n");
    expect(setLimitsLine("tk five_h=90 auto_file=1 extra=1\n", "tk", { fiveHour: 90, weekly: null, autoFile: null })).toBe("tk five_h=90 extra=1\n");
    expect(setLimitsLine("# h\ntk auto_file=1\n", "tk", { fiveHour: null, weekly: null, autoFile: null })).toBe("# h\n");
    expect(setLimitsLine("# h\n", "sam", { fiveHour: null, weekly: null, autoFile: false })).toBe("# h\nsam auto_file=0\n");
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

  it("shows each account's limits in force (own line, then \"*\", then 95/90/on) and lets any member set any account's", async () => {
    const reserve = { ...acct("res", 3), reserve: true };
    const { store, files, commits } = await makeStore(
      { "hive/account-limits.conf": "# keep me\nsam five_h=90 weekly=70\n" },
      [acct("tkneeland", 1), acct("sam", 2), reserve],
    );
    const limits = () => Object.fromEntries(store.studioState().accounts.map((a) => [a.handle, a.limits]));
    const dflt = { fiveHour: 95, weekly: 90, autoFile: true, maxWorkers: 3 };
    expect(limits()).toEqual({ tkneeland: dflt, sam: { fiveHour: 90, weekly: 70, autoFile: true, maxWorkers: 3 }, res: dflt });

    // the first save adds the "*" line, and writes the account's whole line
    await store.setLimits("Sam", "SAM", { fiveHour: 90, weekly: 60 });
    expect(files["hive/account-limits.conf"]).toBe("# keep me\nsam five_h=90 weekly=60 auto_file=1 max_workers=3\n* five_h=95 weekly=90 auto_file=1 max_workers=3\n");
    expect(commits.at(-1)).toBe("hub: Sam set sam ticket limits 5h=90 weekly=60 max_workers=3");
    expect(store.studioState().activity.at(-1)!.text).toBe("set sam's ticket limits: 5h=90 weekly=60 max_workers=3");
    expect(limits().sam).toEqual({ fiveHour: 90, weekly: 60, autoFile: true, maxWorkers: 3 });

    // a null (older client) means the studio default
    await store.setLimits("tkneeland", "res", { fiveHour: 80, weekly: null });
    expect(files["hive/account-limits.conf"]).toBe("# keep me\nsam five_h=90 weekly=60 auto_file=1 max_workers=3\n* five_h=95 weekly=90 auto_file=1 max_workers=3\nres five_h=80 weekly=90 auto_file=1 max_workers=3\n");

    // any member may set any account's limits, a reserve's or another member's
    await store.setLimits("sam", "tkneeland", { fiveHour: 50, weekly: 50 });
    await store.setLimits("sam", "res", { fiveHour: 50, weekly: 50 });
    await store.setLimits("tkneeland", "sam", { fiveHour: 50, weekly: 50 });
    await expect(store.setLimits("sam", "nobody", { fiveHour: 50, weekly: 50 })).rejects.toMatchObject({ status: 400 });
    await expect(store.setLimits("stranger", "sam", { fiveHour: 50, weekly: 50 })).rejects.toMatchObject({ status: 403 });
    expect(commits).toHaveLength(5);
  });

  it("a \"*\" line in the file is the default for everyone without their own value", async () => {
    const { store } = await makeStore({ "hive/account-limits.conf": "* five_h=97 auto_file=0\nsam weekly=80\n" }, [acct("tkneeland", 1), acct("sam", 2)]);
    const limits = () => Object.fromEntries(store.studioState().accounts.map((a) => [a.handle, a.limits]));
    expect(limits()).toEqual({ tkneeland: { fiveHour: 97, weekly: 90, autoFile: false, maxWorkers: 3 }, sam: { fiveHour: 97, weekly: 80, autoFile: false, maxWorkers: 3 } });
  });

  it("lets any member set auto-file, on any account; a body without autoFile keeps it", async () => {
    const { store, files, commits } = await makeStore(
      { "hive/account-limits.conf": "* five_h=95 weekly=90 auto_file=1\nsam five_h=90 weekly=70 auto_file=1\n" },
      [acct("tkneeland", 1), acct("sam", 2)],
    );
    const auto = () => Object.fromEntries(store.studioState().accounts.map((a) => [a.handle, a.limits.autoFile]));
    expect(auto()).toEqual({ tkneeland: true, sam: true });

    await store.setLimits("sam", "sam", { fiveHour: 80, weekly: 70 });
    expect(files["hive/account-limits.conf"]).toBe("* five_h=95 weekly=90 auto_file=1\nsam five_h=80 weekly=70 auto_file=1 max_workers=3\n");
    await store.setLimits("sam", "sam", { fiveHour: 75, weekly: 70, autoFile: true, maxWorkers: 3 });

    await store.setLimits("sam", "sam", { fiveHour: 75, weekly: 70, autoFile: false, maxWorkers: 3 });
    await store.setLimits("sam", "sam", { fiveHour: 75, weekly: 70, autoFile: true, maxWorkers: 3 });

    await store.setLimits("tkneeland", "sam", { fiveHour: 75, weekly: 70, autoFile: false, maxWorkers: 3 });
    expect(files["hive/account-limits.conf"]).toBe("* five_h=95 weekly=90 auto_file=1\nsam five_h=75 weekly=70 auto_file=0 max_workers=3\n");
    expect(commits.at(-1)).toBe("hub: tkneeland set sam ticket limits 5h=75 weekly=70 max_workers=3 auto_file=0");
    expect(auto().sam).toBe(false);
    await store.setLimits("tkneeland", "sam", { fiveHour: 50, weekly: 70, autoFile: true, maxWorkers: 3 });
    expect(commits).toHaveLength(6);
  });

  it("creates the limits file with its header and the studio default line", async () => {
    const { store, files } = await makeStore({});
    await store.setLimits("tk", "tk", { fiveHour: 90, weekly: 70 });
    expect(files["hive/account-limits.conf"]).toMatch(/^# Per-account ticket limits for the studio hive\. Edited from the hub app\.\n(#.*\n)+\* five_h=95 weekly=90 auto_file=1 max_workers=3\ntk five_h=90 weekly=70 auto_file=1 max_workers=3\n$/);
  });

  it("parses studio settings, keeping only known keys in range", () => {
    expect(parseSettings("# reset_spend_hours=1\nreset_spend_hours = 12 # note\noffline_hours=0\nready_ticket_min=x\nchat_switch_margin=50\nbogus=3\n")).toEqual({
      resetSpendHours: 12, // a chat_switch_margin line left in an old file is ignored
    });
  });

  it("lets any member change studio settings, writing every key", async () => {
    const { store, files, commits } = await makeStore({ "hive/settings.conf": "offline_hours=8\n" }, [acct("tkneeland", 1), acct("sam", 2)]);
    expect(store.studioState().settings).toEqual({ resetSpendHours: 24, offlineHours: 8, readyTicketMin: 5 });
    await expect(store.setSettings("outsider", { resetSpendHours: 12 })).rejects.toMatchObject({ status: 403 });
    await expect(store.setSettings("tkneeland", { resetSpendHours: 99 })).rejects.toMatchObject({ status: 400 });
    await expect(store.setSettings("tkneeland", { bogus: 5 } as never)).rejects.toMatchObject({ status: 400 });
    await expect(store.setSettings("tkneeland", {})).rejects.toMatchObject({ status: 400 });
    await store.setSettings("tkneeland", { resetSpendHours: 12 });
    expect(files["hive/settings.conf"]).toContain("reset_spend_hours=12\n");
    expect(files["hive/settings.conf"]).toContain("offline_hours=8\n");
    expect(files["hive/settings.conf"]).not.toContain("chat_switch_margin");
    expect(commits.at(-1)).toBe("hub: tkneeland set studio settings reset_spend_hours=12");
    expect(store.settings().resetSpendHours).toBe(12);
    const n = commits.length;
    await store.setSettings("tkneeland", { resetSpendHours: 12 });
    expect(commits).toHaveLength(n);
  });

  it("personas=on|off in settings.conf: names reach the roster, off drops them for everyone, saving settings keeps the line (#182)", async () => {
    const withPersona = (h: string, rank: number): Account => ({ ...acct(h, rank), persona: h === "tkneeland" ? "Vesper" : null });
    const on = await makeStore({ "hive/settings.conf": "offline_hours=8\n" }, [withPersona("tkneeland", 1), withPersona("sam", 2)]);
    expect(on.store.roster().accounts.map((a) => a.persona)).toEqual(["Vesper", null]);
    const off = await makeStore({ "hive/settings.conf": "offline_hours=8\npersonas=off\n" }, [withPersona("tkneeland", 1), withPersona("sam", 2)]);
    expect(off.store.roster().accounts.map((a) => a.persona)).toEqual([null, null]);
    await off.store.setSettings("tkneeland", { resetSpendHours: 12 });
    expect(off.files["hive/settings.conf"]).toContain("personas=off\n");
    expect(off.store.roster().accounts.map((a) => a.persona)).toEqual([null, null]);
  });

  it("drops a stale chat_switch_margin line and its header comment on save; a retired key from an old page is ignored", async () => {
    const old = "# Studio-wide hive settings.\n# chat_switch_margin: hub chat moves only when this many points lower.\noffline_hours=8\nchat_switch_margin=10\n";
    const { store, files } = await makeStore({ "hive/settings.conf": old }, [acct("tkneeland", 1)]);
    await store.setSettings("tkneeland", { resetSpendHours: 12 });
    expect(files["hive/settings.conf"]).not.toContain("chat_switch_margin");
    expect(files["hive/settings.conf"]).toContain("offline_hours=8\n");
    expect(files["hive/settings.conf"]).toContain("reset_spend_hours=12\n");
    const retired = { chatSwitchMargin: 5 } as never;
    await store.setSettings("tkneeland", retired); // alone: nothing to do, no error
    await store.setSettings("tkneeland", { ...(retired as object), resetSpendHours: 6 } as never);
    expect(store.settings().resetSpendHours).toBe(6);
    expect(Object.keys(store.settings())).not.toContain("chatSwitchMargin");
    await expect(store.setSettings("tkneeland", { constructor: 1 } as never)).rejects.toMatchObject({ status: 400, message: "unknown setting constructor" });
  });

  it("parses ticket-maker modes per game, ignoring bad lines", () => {
    expect([...parseTicketMaker("# o/a=off\nO/Derelict = suggestions\r\no/pf=maybe\nnot a repo=off\no/m3=off # note\n")]).toEqual([
      ["o/derelict", "suggestions"],
      ["o/m3", "off"],
    ]);
  });

  it("lets any member set a game's ticket-maker; a game not listed is full", async () => {
    const { store, files, commits } = await makeStore({ "hive/projects.conf": "o/derelict\no/pickfight\n" }, [acct("tkneeland", 1), acct("sam", 2)]);
    const modes = () => store.studioState().ticketMaker.map((g) => `${g.name}:${g.mode}`);
    expect(modes()).toEqual(["Derelict:full", "Pickfight:full"]);
    await expect(store.setTicketMaker("outsider", "o/derelict", "off")).rejects.toMatchObject({ status: 403 });
    await expect(store.setTicketMaker("tkneeland", "o/derelict", "on")).rejects.toMatchObject({ status: 400 });
    await expect(store.setTicketMaker("tkneeland", "o/nope", "off")).rejects.toMatchObject({ status: 400 });
    await store.setTicketMaker("tkneeland", "O/Derelict", "suggestions");
    expect(files["hive/ticket-maker.conf"]).toMatch(/^# Each game's ticket-maker.*\n(#.*\n)*o\/derelict=suggestions\n$/);
    expect(commits.at(-1)).toBe("hub: tkneeland set Derelict ticket-maker suggestions");
    expect(store.studioState().activity.at(-1)!.text).toBe("set the Derelict ticket-maker to suggestions only");
    expect(modes()).toEqual(["Derelict:suggestions", "Pickfight:full"]);
    const n = commits.length;
    await store.setTicketMaker("tkneeland", "o/derelict", "suggestions");
    expect(commits).toHaveLength(n);
  });

  it("reorders the stack, creating the file if missing, and refuses a stale list", async () => {
    const { store, files } = await makeStore({});
    await store.setStack("sam", ["o/pickfight", "o/derelict"]);
    expect(parseStack(files["hive/projects.conf"])).toEqual(["o/pickfight", "o/derelict"]);
    expect(files["hive/projects.conf"]).toMatch(/^# Project priority stack/);
    expect(store.studioState().activity.at(-1)!.text).toBe("set the project priority: Pickfight > Derelict");
    await expect(store.setStack("sam", ["o/pickfight"])).rejects.toMatchObject({ status: 409 });
  });

  it("every studio member may change every control, case-insensitive; a non-member may change none", async () => {
    const members = ["Sam", "austin"];
    expect(isStudioOwner("SAM", members)).toBe(true);
    expect(isStudioOwner("outsider", members)).toBe(false);

    const { store, commits } = await makeStore({ "hive/projects.conf": "o/derelict\no/pickfight\n" }, [acct("tk", 1), acct("sam", 2), acct("austin", 3)]);
    expect(store.studioState().members).toEqual(expect.arrayContaining(["tk", "sam", "austin"]));
    // sam is not the old hardcoded owner and can still change everything
    await store.setTicketMaker("SAM", "o/derelict", "off");
    await store.setSettings("sam", { offlineHours: 9 });
    await store.setLimits("sam", "austin", { fiveHour: 80, weekly: 70, autoFile: false });
    await store.setOrder("sam", ["austin", "sam", "tk"]);
    await store.setStack("sam", ["o/pickfight", "o/derelict"]);
    await store.setActive("sam", "austin", false);
    expect(commits).toHaveLength(6);
    expect(store.studioState().activity.map((m) => m.from.toLowerCase())).toEqual(Array(6).fill("sam"));

    // a GitHub user who is not on the roster or allowed logins is refused on every control
    const before = commits.length;
    const refused = { status: 403 };
    await expect(store.setTicketMaker("outsider", "o/derelict", "full")).rejects.toMatchObject(refused);
    await expect(store.setSettings("outsider", { offlineHours: 10 })).rejects.toMatchObject(refused);
    await expect(store.setLimits("outsider", "sam", { fiveHour: 50, weekly: 50, autoFile: false })).rejects.toMatchObject(refused);
    await expect(store.setLimits("outsider", "sam", { fiveHour: 50, weekly: 50 })).rejects.toMatchObject(refused);
    await expect(store.setOrder("outsider", ["tk", "sam", "austin"])).rejects.toMatchObject(refused);
    await expect(store.setStack("outsider", ["o/derelict", "o/pickfight"])).rejects.toMatchObject(refused);
    await expect(store.setActive("outsider", "sam", false)).rejects.toMatchObject(refused);
    expect(commits).toHaveLength(before);
  });

  it("has no studio-specific owner names in the hub's source", () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
    const src = walk(join(__dirname, "../src")).filter((f) => /\.(ts|tsx)$/.test(f));
    expect(src.length).toBeGreaterThan(5);
    for (const f of src) expect(readFileSync(f, "utf8"), f).not.toMatch(/tkneeland|tommykneeland|STUDIO_OWNERS/i);
  });

  it("keeps what the hub wrote for a while instead of a stale GitHub read right after the commit", async () => {
    const { store, files } = await makeStore({ "hive/settings.conf": "offline_hours=6\n" }, [acct("tkneeland", 1)]);
    await store.setSettings("tkneeland", { offlineHours: 9 });
    const written = files["hive/settings.conf"];
    files["hive/settings.conf"] = "offline_hours=6\n"; // GitHub serves the old text for a bit
    await store.refreshStudio(true);
    expect(store.settings().offlineHours).toBe(9);
    // a second save in that window builds on the hub's own text
    files["hive/settings.conf"] = written;
    await store.setSettings("tkneeland", { readyTicketMin: 7 });
    expect(store.settings()).toMatchObject({ offlineHours: 9, readyTicketMin: 7 });
    // once the hold is over, GitHub is the source again
    files["hive/settings.conf"] = "offline_hours=12\n";
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now + 3 * 60_000);
    try {
      await store.refreshStudio(true);
    } finally {
      spy.mockRestore();
    }
    expect(store.settings().offlineHours).toBe(12);
  });
});
