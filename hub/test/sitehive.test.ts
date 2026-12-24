// The site at / on the new hive: tabs from the hive's projects.json (added and removed without a restart), accounts,
// usage, the TM and FIREs from the machines' reports, the health light from the hive's view, and the activity feed.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HubConfig } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import type { GhIssue, GitHub } from "../src/server/github.js";
import type { HiveDecisions, ProjectDecision } from "../src/server/hives/decisions.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { HiveProtocol, STALE_MS } from "../src/server/hives/protocol.js";
import { SiteHive, siteProjects } from "../src/server/sitehive.js";
import { HubStore } from "../src/server/store.js";
import type { CheckReport, ReportMsg, UsageSnapshot } from "../src/shared/core/protocol.js";
import { FAIL_FIRE_MS } from "../src/shared/core/protocol.js";

const HIVE = "acme/acme-hive";
const config: HubConfig = {
  hiveName: "the hive",
  studioName: "Acme",
  projects: [
    { id: "pickfight", name: "Pickfight", repo: "acme/pickfight", topicEnv: "T1" },
    { id: "hive", name: "The hive", repo: "acme/claude-hive", topicEnv: "T2" },
  ],
  hives: [HIVE],
};

const entry = (repo: string, paused = false): ProjectDecision => ({ repo, paused, ticketMaker: "suggestions", mergeMethod: "squash", rules: {} });

describe("siteProjects", () => {
  it("follows projects.json's order, keeps known ids and names, names new repos after themselves, never on a reserved tab id (#469)", () => {
    const d = {
      name: "Acme", hubUrl: "https://hub", release: "v2.0.0", autoUpgrade: true, ntfyTopic: null, accounts: {},
      projects: [entry("acme/Space-Game"), entry("acme/studio"), entry("ACME/pickfight", true), entry("other/hive"), entry("acme/claude-hive")],
    } satisfies HiveDecisions;
    expect(siteProjects(config, d).map((p) => [p.id, p.name, p.repo, p.paused])).toEqual([
      ["space-game", "Space-Game", "acme/Space-Game", false],
      ["studio-2", "studio", "acme/studio", false],
      ["pickfight", "Pickfight", "ACME/pickfight", true],
      ["hive-2", "hive", "other/hive", false],
      ["hive", "The hive", "acme/claude-hive", false],
    ]);
  });

  it("never gives a project the Overview or Settings tab's id (#469)", () => {
    const d = {
      name: "Acme", hubUrl: "https://hub", release: "v2.0.0", autoUpgrade: true, ntfyTopic: null, accounts: {},
      projects: [entry("acme/overview"), entry("acme/settings"), entry("other/Settings")],
    } satisfies HiveDecisions;
    expect(siteProjects(config, d).map((p) => [p.id, p.repo])).toEqual([
      ["overview-2", "acme/overview"],
      ["settings-2", "acme/settings"],
      ["settings-3", "other/Settings"],
    ]);
  });

  it("uses hub.config.json's projects until the config repo has been read", () => {
    expect(siteProjects(config, null).map((p) => p.id)).toEqual(["pickfight", "hive"]);
  });
});

describe("the site on the new hive", () => {
  let now: number;
  let decisions: HiveDecisions;
  let decisionError: string | null;
  let db: HubDb;
  let protocol: HiveProtocol;
  let site: SiteHive;
  let store: HubStore;
  let reads: string[];
  const issues: Record<string, GhIssue[]> = {};

  const github = {
    roster: async () => [],
    openIssues: async (repo: string) => {
      reads.push(repo);
      return issues[repo] ?? [];
    },
    epics: async () => [],
    recentMerges: async (repo: string) =>
      repo === "acme/pickfight" ? [{ number: 41, title: "Faster saves", html_url: "u41", user: { login: "sam" }, merged_at: new Date(now - 3_600_000).toISOString() }] : [],
    file: async () => null,
    issue: async () => null,
  } as unknown as GitHub;

  const usage = (fiveHour: number, weekly: number): UsageSnapshot => ({ at: now, fiveHour, weekly });
  function report(machineId: string, accounts: { login: string; live?: boolean; usage?: UsageSnapshot | null }[], checks: CheckReport[] = []): ReportMsg {
    return {
      type: "report", machineId, release: "v2.0.0", at: now, children: [], checks,
      accounts: accounts.map((a) => ({ login: a.login, hives: [HIVE], live: a.live ?? true, usage: a.usage ?? null })),
    };
  }
  const read = async () => {
    const s = await site.refresh();
    store.syncProjects(siteProjects(config, s.decisions));
    store.siteChanged();
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));

  beforeEach(async () => {
    now = Date.now();
    reads = [];
    decisionError = null;
    decisions = {
      name: "Acme", hubUrl: "https://hub", release: "v2.0.0", autoUpgrade: true, ntfyTopic: null,
      projects: [entry("acme/pickfight")],
      accounts: {
        tk: { succession: 1, paused: false, maxWorkers: 3, limits: { fiveHourStop: 80 } },
        sam: { succession: 2, paused: false, maxWorkers: null, limits: {} },
        ann: { succession: 3, paused: true, maxWorkers: null, limits: {} },
      },
    };
    db = new HubDb(":memory:");
    const dec = { get: async () => ({ decisions, error: decisionError }) };
    protocol = new HiveProtocol({
      hives: [HIVE],
      store: new LiveStore(db.raw),
      now: () => now,
      membership: { isMember: async () => ({ ok: true, value: true }) },
      decisions: dec,
    });
    site = new SiteHive({ hive: HIVE, view: (h) => protocol.view(h), recentFires: (h, since) => new LiveStore(db.raw).recentFires(h, since), decisions: dec, db: db.raw, now: () => now });
    store = new HubStore({ config, db, github, topics: {}, site, now: () => Math.floor(now / 1000) });
    await read();
    await store.start();
  });
  afterEach(() => store.stop());

  it("shows the hive's projects.json as the tabs, adding and dropping projects without a restart", async () => {
    expect(store.projects()).toEqual([{ id: "pickfight", name: "Pickfight", repo: "acme/pickfight", paused: false, decisions: 0, fire: false }]);
    expect(store.state("hive")).toBeNull();
    decisions = { ...decisions, projects: [entry("acme/pickfight", true), entry("acme/space-game")] };
    reads = [];
    await read();
    await settle();
    expect(store.projects().map((p) => [p.id, p.paused])).toEqual([["pickfight", true], ["space-game", false]]);
    expect(reads).toContain("acme/space-game");
    expect(store.state("space-game")?.repo).toBe("acme/space-game");
    decisions = { ...decisions, projects: [entry("acme/space-game")] };
    await read();
    expect(store.projects().map((p) => p.id)).toEqual(["space-game"]);
    expect(store.state("pickfight")).toBeNull();
    expect(store.healthFor("pickfight")).toBeNull();
    // the studio page's priority list and ticket-makers follow the hive too
    expect(store.studioState().stack.map((s) => s.repo)).toEqual(["acme/space-game"]);
    expect(store.studioState().ticketMaker.map((t) => t.mode)).toEqual(["suggestions"]);
  });

  it("takes accounts, usage, online, paused, max workers and the TM from the machines' reports", async () => {
    await protocol.handle("tk", report("m1", [{ login: "tk", usage: usage(42, 17) }, { login: "sam", live: false }]));
    await read();
    const s = store.state("pickfight")!;
    expect(s.triagemaster).toBe("tk");
    expect(s.accounts.map((a) => [a.handle, a.role, a.online, a.active, a.paused, a.maxWorkers])).toEqual([
      ["tk", "triagemaster", true, true, false, 3],
      ["sam", "dev", true, true, false, null],
      ["ann", "dev", false, false, true, null],
    ]);
    expect(s.accounts[0].usage).toMatchObject({ fiveHour: 42, weekly: 17, fiveHourReset: null, weeklyReset: null, at: Math.floor(now / 1000) });
    expect(s.accounts[0].machines).toEqual(["m1"]);
    expect(s.accounts[0].lastSeen).toBe(Math.floor(now / 1000));
    expect(s.accounts[2].usage).toBeNull();
    expect(s.sources.hive?.ok).toBe(true);
    // the studio page's members are the hive's accounts with its stops
    expect(store.studioState().accounts.map((a) => [a.handle, a.active, a.limits.fiveHour, a.limits.weekly, a.limits.maxWorkers])).toEqual([
      ["tk", true, 80, 100, 3],
      ["sam", true, 90, 100, null],
      ["ann", false, 90, 100, null],
    ]);
    expect(store.studioState().triagemasters).toEqual([{ projectId: "pickfight", name: "Pickfight", handle: "tk" }]);
    // a machine gone quiet: its accounts go offline
    now += STALE_MS + 1;
    await read();
    expect(store.state("pickfight")!.accounts[0].online).toBe(false);
  });

  it("counts an assigned ticket as in dev", async () => {
    issues["acme/pickfight"] = [
      { number: 7, title: "Save bug", html_url: "u7", body: null, labels: [{ name: "ready-for-agent" }], assignees: [{ login: "sam" }], user: null },
      { number: 8, title: "Menu", html_url: "u8", body: null, labels: [{ name: "ready-for-agent" }], assignees: [], user: null },
    ];
    await store.refreshAll();
    expect(store.state("pickfight")!.tickets.map((t) => [t.number, t.state, t.claimedBy])).toEqual([
      [7, "working", "sam"],
      [8, "queued", null],
    ]);
    delete issues["acme/pickfight"];
  });

  it("builds the Overview lanes, the board and the available list from the hive's tickets (#493)", async () => {
    const t = (number: number, labels: string[], assignee?: string, body: string | null = null) =>
      ({ number, title: `T${number}`, html_url: `u${number}`, body, labels: labels.map((name) => ({ name })), assignees: assignee ? [{ login: assignee }] : [], user: null }) as GhIssue;
    issues["acme/pickfight"] = [
      t(1, ["ready-for-agent"], "sam", "**Touches:** `src/a.ts`"),
      t(2, ["ready-for-agent", "claimed-by-human"], "ann", "**Touches:** `src/`"),
      t(3, ["ready-for-agent"], undefined, "**Touches:** `src/b.ts`"),
    ];
    await store.refreshAll();
    // ann is switched out (paused) but holds a human claim, which is the Humans lane, not hers
    expect(store.studioState().lanes!.map((l) => [l.label, l.active, l.cards.map((c) => c.number)])).toEqual([
      ["tk", true, []],
      ["sam", true, [1]],
      ["Humans", true, [2]],
    ]);
    expect(store.studioState().lanes!.at(-1)!.cards[0]).toMatchObject({ member: "ann", project: "pickfight" });
    const w = store.work()!;
    expect(w.hive).toBe(HIVE);
    expect(w.board.map((b) => [b.number, b.holder, b.human])).toEqual([[1, "sam", false], [2, "ann", true]]);
    expect(w.available.map((a) => [a.number, a.overlaps])).toEqual([[3, [{ number: 2, paths: ["src/b.ts"] }]], [1, [{ number: 2, paths: ["src/a.ts"] }]]]);
    expect(w.unread).toEqual([]);
    // a project the hive does not list is no such project, not "nothing available"
    expect(store.work("acme/other")).toBeNull();
    expect(store.work("ACME/Pickfight")!.available.map((a) => a.number)).toEqual([3, 1]);
    // a project whose GitHub read failed is named, so a session never takes its empty list for "nothing"
    const gh = github as unknown as { openIssues: (repo: string) => Promise<GhIssue[]> };
    const working = gh.openIssues;
    gh.openIssues = async () => {
      throw new Error("GitHub answered 502");
    };
    try {
      await store.refreshGitHub("pickfight", true);
      expect(store.work()!.unread).toEqual(["acme/pickfight"]);
    } finally {
      gh.openIssues = working;
    }
    delete issues["acme/pickfight"];
  });

  it("serves the hive's open and recently cleared FIREs to the terminal (#599)", () => {
    const live = new LiveStore(db.raw);
    const at = Date.now();
    live.raiseFire(HIVE.toLowerCase(), "k1", "machine:tk", "disk full", at - 1000);
    live.raiseFire(HIVE.toLowerCase(), "k2", "hub", "long over", at - 90 * 3600_000);
    live.clearFire(HIVE.toLowerCase(), "k2", at - 25 * 3600_000);
    live.raiseFire(HIVE.toLowerCase(), "k3", "hub", "just over", at - 90 * 3600_000);
    live.clearFire(HIVE.toLowerCase(), "k3", at - 3600_000);
    expect(store.fires()).toEqual({
      hive: HIVE,
      fires: [expect.objectContaining({ from: "tk", text: "disk full", clearedAt: null }), expect.objectContaining({ from: "hub", text: "just over", clearedAt: at - 3600_000 })],
    });
  });

  it("gives each project tab its open decision count, and marks it when the project has an open fire (#468)", async () => {
    issues["acme/pickfight"] = [
      { number: 9, title: "Which art style?", html_url: "u9", body: null, labels: [{ name: "ready-for-human" }], assignees: [], user: null },
      { number: 10, title: "Which arena?", html_url: "u10", body: null, labels: [{ name: "ready-for-human" }], assignees: [], user: null },
    ];
    await store.refreshAll();
    expect(store.projects()).toEqual([expect.objectContaining({ id: "pickfight", decisions: 2, fire: false })]);
    // a check failing for five minutes raises a FIRE on the project
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [{ id: "A03", scope: "account:tk", status: "FAIL", detail: "usage stale" }]));
    now += FAIL_FIRE_MS;
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [{ id: "A03", scope: "account:tk", status: "FAIL", detail: "usage stale" }]));
    await read();
    expect(store.projects()).toEqual([expect.objectContaining({ id: "pickfight", decisions: 2, fire: true })]);
    delete issues["acme/pickfight"];
  });

  it("lights health from the hive's view: no TM, open FIREs, no machine reporting, failing checks, an unreadable config", async () => {
    expect(store.healthFor("studio")).toMatchObject({ level: "red", reasons: [{ key: "tm-down" }] });
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [{ id: "A03", scope: "account:tk", status: "FAIL", detail: "usage stale" }]));
    await read();
    let h = store.healthFor("pickfight")!;
    expect(h.level).toBe("amber");
    expect(h.reasons.map((r) => r.key)).toEqual(["check:m1:A03:account:tk"]);
    // five minutes on: the check's FIRE says it once, in red
    now += FAIL_FIRE_MS;
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [{ id: "A03", scope: "account:tk", status: "FAIL", detail: "usage stale" }]));
    await read();
    h = store.healthFor("pickfight")!;
    expect(h.level).toBe("red");
    expect(h.reasons.map((r) => r.key)).toEqual([expect.stringMatching(/^fire:/)]);
    expect(store.state("pickfight")!.fires.map((f) => [f.type, f.from])).toEqual([["FIRE", "hub"]]);
    // the only machine goes quiet: red until the hub's own FIRE for it takes over the reason
    now += STALE_MS + 1;
    await read();
    expect(store.healthFor("pickfight")!.reasons.map((r) => r.key)).toContain("machines-silent");
    await protocol.tick();
    await read();
    expect(store.healthFor("pickfight")!.reasons.map((r) => r.key)).not.toContain("machines-silent");
    decisionError = "GitHub answered 502 for acme/acme-hive/hive.json";
    await read();
    expect(store.healthFor("studio")!.reasons.map((r) => r.key)).toContain("config");
    expect(store.state("pickfight")!.sources.hive).toMatchObject({ ok: false, error: decisionError });
  });

  it("shows an overloaded or silent machine on its account, not in the health light (#605)", async () => {
    const hot = [{ id: "M07", scope: "machine", status: "FAIL" as const, detail: "throttled: heat=cpu-limit-73% load=16.04/8cpu" }];
    await protocol.handle("tk", report("m1", [{ login: "tk" }], hot));
    await protocol.handle("sam", report("m2", [{ login: "sam" }]));
    await read();
    const of = (login: string) => store.state("pickfight")!.accounts.find((a) => a.handle === login)!;
    expect(of("tk")).toMatchObject({ online: true, overloaded: "hot, slowed to 73%, load 16.04 on 8 cores" });
    expect(of("sam").overloaded).toBeNull();
    expect(store.healthFor("studio")!.level).toBe("green");
    // tk's machine goes to sleep: offline on its card, and what it last reported is no longer "now"
    now += STALE_MS + 1;
    await protocol.handle("sam", report("m2", [{ login: "sam" }]));
    await protocol.tick();
    await read();
    expect(of("tk")).toMatchObject({ online: false, overloaded: null });
    expect(store.healthFor("studio")!.level).toBe("green");
  });

  // #689: the card says which account cannot push workflow files, and how to fix it
  it("names the fix on the account without the workflow scope only, whether or not its machine reports", async () => {
    const scoped = (machineId: string, login: string, workflowScope: boolean) => {
      const r = report(machineId, [{ login }]);
      return { ...r, accounts: r.accounts.map((a) => ({ ...a, workflowScope })) };
    };
    await protocol.handle("tk", scoped("m1", "tk", false));
    await protocol.handle("sam", scoped("m2", "sam", true));
    await read();
    const of = (login: string) => store.state("pickfight")!.accounts.find((a) => a.handle === login)!;
    expect(of("tk").workflowFix).toContain("`gh auth switch -u tk`");
    expect(of("tk").workflowFix).toContain("`gh auth refresh -h github.com -s workflow`");
    expect(of("sam").workflowFix).toBeNull();
    now += STALE_MS + 1;
    await protocol.handle("sam", report("m2", [{ login: "sam" }]));
    await read();
    expect(of("tk")).toMatchObject({ online: false, workflowFix: expect.stringContaining("-s workflow") });
  });

  it("puts an overload only on the accounts live on that machine, and keeps free text whole (#605)", async () => {
    const hot = [{ id: "M07", scope: "machine", status: "FAIL" as const, detail: "throttled: cpu=99% (last known; sampling now fails: pmset exited 1)" }];
    await protocol.handle("tk", report("m1", [{ login: "tk" }, { login: "sam", live: false }], hot));
    await protocol.handle("sam", report("m2", [{ login: "sam" }]));
    await read();
    const of = (login: string) => store.state("pickfight")!.accounts.find((a) => a.handle === login)!;
    expect(of("tk").overloaded).toBe("processor at 99% (last known; sampling now fails: pmset exited 1)");
    expect(of("sam").overloaded).toBeNull();
  });

  it("feeds the activity panel with merges, FIREs raised and cleared, checks failing and passing, and TM changes", async () => {
    const failing = [{ id: "A03", scope: "account:tk", status: "FAIL" as const, detail: "usage stale" }];
    await protocol.handle("tk", report("m1", [{ login: "tk" }], failing));
    await read();
    now += FAIL_FIRE_MS;
    await protocol.handle("tk", report("m1", [{ login: "tk" }], failing));
    await read();
    now += 60_000;
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [{ ...failing[0], status: "PASS", detail: "ok" }]));
    await read();
    const kinds = store.state("pickfight")!.stream.map((m) => `${m.type} ${m.from}`);
    expect(kinds).toEqual(["MERGE sam", "FAILING m1", "TM tk", "FIRE hub", "PASSING m1", "CLEARED hub"]);
    // the feed survives a hub restart: transitions are in the hub DB, FIREs in hive_fire
    const again = new SiteHive({ hive: HIVE, view: (h) => protocol.view(h), recentFires: (h, since) => new LiveStore(db.raw).recentFires(h, since), decisions: { get: async () => ({ decisions, error: null }) }, db: db.raw, now: () => now });
    await again.refresh();
    expect(again.events(0).map((m) => m.type)).toEqual(["FAILING", "TM", "FIRE", "PASSING", "CLEARED"]);
  });
});
