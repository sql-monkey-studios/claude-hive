// The site's Studio controls on the new hive (#379): every control writes to the hive's config repo through the
// ConfigWriter, committed as the signed-in member, and the page shows the change once the hive is read again.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HubConfig } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import type { GitHub } from "../src/server/github.js";
import type { HiveDecisions, ProjectDecision } from "../src/server/hives/decisions.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { HiveProtocol } from "../src/server/hives/protocol.js";
import { addProject, orderProjects, removeProject, updateAccount, updateProject, updateSettings, type WriteResult } from "../src/server/hives/writes.js";
import { SiteHive, siteProjects } from "../src/server/sitehive.js";
import { HubStore, StudioError, type SiteWriter } from "../src/server/store.js";

const HIVE = "acme/acme-hive";
const config: HubConfig = {
  hiveName: "the hive",
  studioName: "Acme",
  studio: { repo: "acme/studio" },
  projects: [{ id: "pickfight", name: "Pickfight", repo: "acme/pickfight", topicEnv: "T1" }],
  hives: [HIVE],
};
const entry = (repo: string, paused = false): ProjectDecision => ({ repo, paused, ticketMaker: "full", mergeMethod: "squash", rules: {} });

describe("the site's controls write to the hive's config repo (#379)", () => {
  let decisions: HiveDecisions;
  let store: HubStore;
  let site: SiteHive;
  let writes: string[];
  let refuse: WriteResult | null;

  /** the config repo: each write applies the ConfigWriter's own pure change to `decisions` */
  const apply = (what: string, r: WriteResult<unknown>, set: (v: unknown) => void): WriteResult => {
    if (refuse) return refuse;
    if (!r.ok) return r;
    writes.push(what);
    set(r.value);
    return { ok: true, value: undefined };
  };
  const writer: SiteWriter = {
    updateAccount: async (_h, login, account, u) =>
      apply(`${login}: ${account} ${JSON.stringify(u)}`, updateAccount(decisions.accounts[account.toLowerCase()], u), (v) => {
        decisions = { ...decisions, accounts: { ...decisions.accounts, [account.toLowerCase()]: v as HiveDecisions["accounts"][string] } };
      }),
    updateProject: async (_h, login, repo, u) =>
      apply(`${login}: ${String(repo)} ${JSON.stringify(u)}`, updateProject(decisions.projects, String(repo), u), (v) => (decisions = { ...decisions, projects: v as ProjectDecision[] })),
    orderProjects: async (_h, login, repos) => apply(`${login}: order ${JSON.stringify(repos)}`, orderProjects(decisions.projects, repos), (v) => (decisions = { ...decisions, projects: v as ProjectDecision[] })),
    addProject: async (_h, login, repo) =>
      apply(`${login}: add ${String(repo)}`, addProject(decisions.projects, String(repo)), (v) => (decisions = { ...decisions, projects: (v as { repo: string }[]).map((p) => ({ ...entry(p.repo), ...p })) })),
    removeProject: async (_h, login, repo) => apply(`${login}: remove ${String(repo)}`, removeProject(decisions.projects, String(repo)), (v) => (decisions = { ...decisions, projects: v as ProjectDecision[] })),
    updateSettings: async (_h, login, u) => apply(`${login}: settings ${JSON.stringify(u)}`, updateSettings({ release: decisions.release, autoUpgrade: decisions.autoUpgrade }, u), (v) => (decisions = { ...decisions, ...(v as object) })),
  };

  beforeEach(async () => {
    writes = [];
    refuse = null;
    decisions = {
      name: "Acme", hubUrl: "https://hub", release: "v2.0.0", autoUpgrade: true, ntfyTopic: null,
      projects: [entry("acme/pickfight"), entry("acme/claude-hive")],
      accounts: {
        tk: { succession: 1, paused: false, maxWorkers: 3, limits: { fiveHourStop: 80, reserve: 0 } },
        sam: { succession: 2, paused: false, maxWorkers: null, limits: {} },
      },
    };
    const db = new HubDb(":memory:");
    const dec = { get: async () => ({ decisions, error: null }) };
    const protocol = new HiveProtocol({ hives: [HIVE], store: new LiveStore(db.raw), now: () => Date.now(), membership: { isMember: async () => ({ ok: true, value: true }) }, decisions: dec });
    site = new SiteHive({ hive: HIVE, view: (h) => protocol.view(h), decisions: dec, db: db.raw });
    const read = async () => {
      const s = await site.refresh();
      store.syncProjects(siteProjects(config, s.decisions));
      store.siteChanged();
    };
    const github = { roster: async () => [], openIssues: async () => [], epics: async () => [], recentMerges: async () => [], file: async () => null, markdownDocs: async () => [], issue: async () => null } as unknown as GitHub;
    store = new HubStore({ config, db, github, topics: {}, site, siteWriter: () => writer, siteRefresh: read });
    await read();
    await store.start();
  });
  afterEach(() => store.stop());

  const account = (h: string) => store.studioState().accounts.find((a) => a.handle === h)!;

  it("switching an account Out pauses it in the config repo, as the member who did it (none of the old roster needed)", async () => {
    await store.setActive("newbie", "sam", false);
    expect(writes).toEqual(['newbie: sam {"paused":true}']);
    expect(decisions.accounts.sam!.paused).toBe(true);
    expect(account("sam").active).toBe(false);
    await store.setActive("newbie", "sam", true);
    expect(account("sam").active).toBe(true);
  });

  it("stops and max workers: sets the stops, keeps other limits, null goes back to core's default", async () => {
    await store.setLimits("tk", "tk", { fiveHour: 70, weekly: 50, maxWorkers: 2 });
    expect(decisions.accounts.tk).toMatchObject({ maxWorkers: 2, limits: { fiveHourStop: 70, weeklyStop: 50, reserve: 0 } });
    expect(account("tk").limits).toMatchObject({ fiveHour: 70, weekly: 50, maxWorkers: 2 });
    await store.setLimits("tk", "tk", { fiveHour: null, weekly: 50 });
    expect(decisions.accounts.tk!.limits).toEqual({ weeklyStop: 50, reserve: 0 });
    expect(decisions.accounts.tk!.maxWorkers).toBe(2);
  });

  it("a reserve: on writes limits reserve=1 and the page shows a reserve; off takes it away and keeps the stops", async () => {
    await store.setLimits("tk", "sam", { fiveHour: 90, weekly: 80, reserve: true });
    expect(decisions.accounts.sam).toMatchObject({ limits: { fiveHourStop: 90, weeklyStop: 80, reserve: 1 } });
    expect(account("sam").reserve).toBe(true);
    await store.setLimits("tk", "sam", { fiveHour: 90, weekly: 80, reserve: false });
    expect(decisions.accounts.sam!.limits).toEqual({ fiveHourStop: 90, weeklyStop: 80 });
    expect(account("sam").reserve).toBe(false);
    // left out = unchanged: tk keeps its reserve line (reserve 0) while its stops move
    await store.setLimits("tk", "tk", { fiveHour: 75, weekly: 50 });
    expect(decisions.accounts.tk!.limits).toEqual({ fiveHourStop: 75, weeklyStop: 50, reserve: 0 });
  });

  it("the TM queue order is the accounts' succession; an account already in its place is not rewritten", async () => {
    await store.setOrder("tk", ["sam", "tk"]);
    expect(writes).toEqual(['tk: sam {"succession":1}', 'tk: tk {"succession":2}']);
    expect(store.studioState().accounts.map((a) => a.handle)).toEqual(["sam", "tk"]);
    await expect(store.setOrder("tk", ["sam"])).rejects.toMatchObject({ status: 409 });
  });

  it("ticket-maker, project priority, pause, add and remove write projects.json; the tabs follow", async () => {
    await store.setTicketMaker("tk", "acme/pickfight", "off");
    expect(decisions.projects[0]!.ticketMaker).toBe("off");
    await store.setStack("tk", ["acme/claude-hive", "acme/pickfight"]);
    expect(store.studioState().stack.map((s) => s.repo)).toEqual(["acme/claude-hive", "acme/pickfight"]);
    await store.changeProject("tk", "pause", "acme/pickfight", true);
    expect(store.studioState().hive!.projects.find((p) => p.repo === "acme/pickfight")!.paused).toBe(true);
    await store.changeProject("tk", "add", "acme/space-game");
    expect(store.projects().map((p) => p.repo)).toContain("acme/space-game");
    await store.changeProject("tk", "remove", "acme/space-game");
    expect(store.projects().map((p) => p.repo)).not.toContain("acme/space-game");
  });

  it("release and auto-upgrade write hive.json and show on the page", async () => {
    expect(store.studioState().hive).toMatchObject({ id: HIVE, release: "v2.0.0", autoUpgrade: true });
    await store.setHiveSettings("tk", { release: "v2.0.1", autoUpgrade: false });
    expect(store.studioState().hive).toMatchObject({ release: "v2.0.1", autoUpgrade: false });
    await expect(store.setHiveSettings("tk", {})).rejects.toMatchObject({ status: 400 });
  });

  it("a write the config repo refuses comes back with its status and changes nothing", async () => {
    refuse = { ok: false, status: 502, error: "GitHub said no" };
    const e = await store.setActive("tk", "sam", false).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StudioError);
    expect(e).toMatchObject({ status: 502, message: "GitHub said no" });
    expect(account("sam").active).toBe(true);
  });
});
