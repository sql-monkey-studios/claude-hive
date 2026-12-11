import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubDb } from "../src/server/db.js";
import type { Account, GitHub } from "../src/server/github.js";
import { HubStore } from "../src/server/store.js";

/** a stub GitHub that records every read, so a test can see which repos the hub touched */
function stubGitHub(projectAccounts: Account[]) {
  const reads: string[] = [];
  const note = (what: string, repo: string) => reads.push(`${what} ${repo}`);
  const gh = {
    roster: async (repo: string, dir?: string) => (note(`roster${dir ? `:${dir}` : ""}`, repo), projectAccounts),
    openIssues: async (repo: string) => (note("openIssues", repo), []),
    recentMerges: async (repo: string) => (note("recentMerges", repo), []),
    epics: async (repo: string) => (note("epics", repo), []),
    file: async (repo: string, path: string) => (note(`file:${path}`, repo), null),
    issue: async (repo: string) => (note("issue", repo), null),
  };
  return { gh: gh as unknown as GitHub, reads };
}

const acct = (handle: string, rank: number): Account => ({ handle, displayName: handle.toUpperCase(), rank });
const projects = [
  { id: "derelict", name: "Derelict", repo: "o/derelict", topicEnv: "A" },
  { id: "pickfight", name: "Pickfight", repo: "o/pickfight", topicEnv: "B" },
];

let stores: HubStore[] = [];
afterEach(() => {
  for (const s of stores) s.stop();
  stores = [];
});

async function makeStore(projectAccounts = [acct("tk", 1), acct("sam", 2)]) {
  const g = stubGitHub(projectAccounts);
  // a config that still names a studio repo (an old hub.config.json): the key is ignored
  const config = { hiveName: "h", studioName: "s", studio: { repo: "o/studio" }, projects } as unknown as ConstructorParameters<typeof HubStore>[0]["config"];
  const store = new HubStore({ config, db: new HubDb(":memory:"), github: g.gh, topics: {} });
  stores.push(store);
  await store.start();
  await store.refreshAll();
  return { store, ...g };
}

describe("the hub has one mode (#476)", () => {
  it("never reads the old studio repo, on start or on a refresh", async () => {
    const { reads } = await makeStore();
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter((r) => r.endsWith(" o/studio"))).toEqual([]);
    expect(new Set(reads.map((r) => r.split(" ")[1]))).toEqual(new Set(["o/derelict", "o/pickfight"]));
  });

  it("takes the roster from the projects: the union at each account's best rank, and who may log in", async () => {
    const { store } = await makeStore([acct("tk", 1), acct("agage-JG", 3)]);
    expect(store.studioState().accounts.map((a) => [a.handle, a.active])).toEqual([["tk", true], ["agage-JG", true]]);
    expect(store.allowedHandles()).toEqual(new Set(["tk", "agage-jg"]));
    expect(store.members()).toEqual(["tk", "agage-jg"]);
  });

  it("shows the default limits, settings and ticket-maker where no site hive sets them", async () => {
    const { store } = await makeStore();
    const s = store.studioState();
    expect(s.accounts[0]!.limits).toEqual({ fiveHour: 95, weekly: 90, autoFile: true, maxWorkers: 3 });
    expect(s.settings).toEqual({ resetSpendHours: 24, offlineHours: 6, readyTicketMin: 5 });
    expect(s.ticketMaker.map((t) => [t.repo, t.mode])).toEqual([["o/derelict", "full"], ["o/pickfight", "full"]]);
    expect(s.stack.map((x) => [x.name, x.projectId])).toEqual([["Derelict", "derelict"], ["Pickfight", "pickfight"]]);
    for (const k of ["repo", "rosterFrom", "source", "docs", "epics", "gates", "issues"]) expect(s).not.toHaveProperty(k);
  });

  it("writes nothing without a site hive: every control answers 404", async () => {
    const { store, reads } = await makeStore();
    const before = reads.length;
    const none = { status: 404 };
    await expect(store.setActive("tk", "sam", false)).rejects.toMatchObject(none);
    await expect(store.setLimits("tk", "sam", { fiveHour: 50, weekly: 50 })).rejects.toMatchObject(none);
    await expect(store.setTicketMaker("tk", "o/derelict", "off")).rejects.toMatchObject(none);
    await expect(store.setOrder("tk", ["sam", "tk"])).rejects.toMatchObject(none);
    await expect(store.setStack("tk", ["o/pickfight", "o/derelict"])).rejects.toMatchObject(none);
    expect(reads.length).toBe(before);
  });

  it("serves no epic tree for \"studio\": only a project id", async () => {
    const { store } = await makeStore();
    expect(await store.epicDetail("studio", 1)).toBeNull();
    expect(await store.epicDetail("_studio", 1)).toBeNull();
  });

  it("has no studio-specific owner names in the hub's source", () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
    const src = walk(join(__dirname, "../src")).filter((f) => /\.(ts|tsx)$/.test(f));
    expect(src.length).toBeGreaterThan(5);
    for (const f of src) expect(readFileSync(f, "utf8"), f).not.toMatch(/tkneeland|tommykneeland|STUDIO_OWNERS/i);
  });
});
