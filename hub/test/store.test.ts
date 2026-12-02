import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubDb } from "../src/server/db.js";
import { GitHubError, type Account, type GhIssue, type GitHub } from "../src/server/github.js";
import { HubStore } from "../src/server/store.js";
import { parseUsage } from "../src/server/parse.js";

const accounts: Account[] = [{ handle: "tk", displayName: "TK", rank: 1, reserve: false }];
const issues: GhIssue[] = [
  { number: 7, title: "Save bug", html_url: "u7", body: null, labels: [{ name: "ready-for-agent" }], assignees: [], user: null },
];
const fakeGitHub = {
  roster: async () => accounts,
  openIssues: async () => issues,
  epics: async () => [{ number: 5, title: "Epic: Saves", html_url: "u5", body: null, labels: [{ name: "epic" }], assignees: [], user: null, state: "open", sub_issues_summary: { total: 4, completed: 1, percent_completed: 25 } }],
  recentMerges: async () => [{ number: 9, title: "m", html_url: "u9", user: { login: "tk" }, merged_at: "2026-11-20T00:00:00Z" }],
  file: async () => ({ text: "# Roadmap", sha: "1" }),
} as unknown as GitHub;

let stores: HubStore[] = [];
afterEach(() => {
  for (const s of stores) s.stop();
  stores = [];
});

function ntfyFetch(lines: string[], seen: string[]): typeof fetch {
  return (async (url: string | URL | Request) => {
    seen.push(String(url));
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        // split mid-line to check the line reassembly
        const all = lines.join("\n") + "\n";
        c.enqueue(enc.encode(all.slice(0, 25)));
        c.enqueue(enc.encode(all.slice(25)));
        // stays open, like a live ntfy stream
      },
    });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
}

describe("HubStore", () => {
  it("streams the channel into the db and derives the dashboard", async () => {
    const now = Math.floor(Date.now() / 1000);
    const ev = (id: string, message: string) => JSON.stringify({ id, time: now - 30, event: "message", message });
    const seen: string[] = [];
    const db = new HubDb(":memory:");
    const store = new HubStore({
      config: { hiveName: "h", studioName: "s", projects: [{ id: "pf", name: "Pickfight", repo: "o/pf", topicEnv: "T" }] },
      db,
      github: fakeGitHub,
      topics: { pf: "secret-topic" },
      fetchImpl: ntfyFetch([JSON.stringify({ event: "open" }), ev("a", "tk CLAIM 7"), ev("b", "tk FIRE main red"), ev("c", "tk HELLO")], seen),
    });
    stores.push(store);
    let changes = 0;
    store.onChange("pf", () => changes++);
    await store.start();
    await new Promise((r) => setTimeout(r, 50));

    expect(seen[0]).toBe("https://ntfy.sh/secret-topic/json?since=12h");
    const s = store.state("pf")!;
    expect(s.sources.channel.ok).toBe(true);
    expect(s.tickets.map((t) => [t.number, t.state, t.claimedBy])).toEqual([[7, "working", "tk"]]);
    expect(s.fires.map((f) => f.text)).toEqual(["main red"]);
    expect(s.accounts[0].online).toBe(true);
    expect(changes).toBeGreaterThan(0);
    expect(store.allowedHandles()).toEqual(new Set(["tk"]));
    expect(db.lastId("pf")).toBe("c");
    expect(s.merges.map((m) => m.number)).toEqual([9]);
  });

  it("keeps TM ticks across a hub restart and relays the verdict per repo (issue #185)", async () => {
    const two: Account[] = [{ handle: "tk", displayName: "TK", rank: 1, reserve: false }, { handle: "sam", displayName: "Sam", rank: 2, reserve: false }];
    const gh = { ...fakeGitHub, roster: async () => two } as unknown as GitHub;
    const now = Math.floor(Date.now() / 1000);
    const ev = (id: string, message: string, ago: number) => JSON.stringify({ id, time: now - ago, event: "message", message });
    const dir = mkdtempSync(join(tmpdir(), "hub-ticks-"));
    const config = { hiveName: "h", studioName: "s", projects: [{ id: "pf", name: "P", repo: "o/pf", topicEnv: "T" }] };
    const lines = [JSON.stringify({ event: "open" }), ev("a", "tk HELLO", 60), ev("b", "sam HELLO", 60)];
    const db = new HubDb(join(dir, "hub.db"));
    const store = new HubStore({ config, db, github: gh, topics: { pf: "t-topic-1" }, fetchImpl: ntfyFetch(lines, []) });
    stores.push(store);
    await store.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(store.verdicts()).toEqual({ "o/pf": "tk" }); // nobody ticks: the first account heard
    let changes = 0;
    store.onChange("pf", () => changes++);
    store.tick("Sam");
    expect(store.ticks().sam).toBeGreaterThanOrEqual(now);
    expect(store.verdicts()).toEqual({ "o/pf": "sam" }); // the only working TM loop
    expect(changes).toBeGreaterThan(0); // the dashboard hears the handover
    // the handover is recorded with its cause (#272): the rule, and why tk (ranked above) was passed over
    expect(store.handovers("pf")[0]).toMatchObject({ project: "pf", from: "tk", to: "sam", reason: "leased" });
    expect(store.handovers("pf")[0].skipped).toEqual([{ handle: "tk", why: "its machine has sent no TM tick (its TM loop is not running healthy)" }]);
    // the studio repo gets the same verdict, so a machine running from the studio checkout follows the hub (#290)
    (config as { studio?: { repo: string } }).studio = { repo: "o/studio" };
    expect(store.verdicts()).toEqual({ "o/pf": "sam", "o/studio": "sam" });
    delete (config as { studio?: { repo: string } }).studio;
    store.stop();
    db.close();

    const db2 = new HubDb(join(dir, "hub.db"));
    const again = new HubStore({ config, db: db2, github: gh, topics: { pf: "t-topic-1" }, fetchImpl: ntfyFetch([JSON.stringify({ event: "open" })], []) });
    stores.push(again);
    await again.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(again.verdicts()).toEqual({ "o/pf": "sam" }); // the restart forgot nothing
    expect(again.handovers("pf")[0]).toMatchObject({ from: "tk", to: "sam", reason: "leased" }); // nor the handover's cause
    expect(again.state("pf")!.stream.some((m) => m.type === "TICK")).toBe(false);
  });

  it("reports a project with no topic instead of failing", async () => {
    const store = new HubStore({
      config: { hiveName: "h", studioName: "s", projects: [{ id: "pf", name: "P", repo: "o/pf", topicEnv: "HIVE_TOPIC_PF" }] },
      db: new HubDb(":memory:"),
      github: fakeGitHub,
      topics: {},
    });
    stores.push(store);
    await store.start();
    expect(store.state("pf")!.sources.channel).toMatchObject({ ok: false, at: null });
    expect(store.state("pf")!.sources.channel.error).toMatch(/set HIVE_TOPIC_PF on the hub, or it connects when a member's voice runner reports it/);
    expect(store.noChannel("pf")).toMatch(/^P has no channel yet: the hub needs the HIVE_TOPIC_PF secret/);
  });

  it("takes a channel topic a member's runner reports, keeps it across restarts, and never replaces one", async () => {
    const seen: string[] = [];
    const db = new HubDb(":memory:");
    const config = { hiveName: "h", studioName: "s", projects: [{ id: "pf", name: "P", repo: "o/pf", topicEnv: "T" }, { id: "m3", name: "M", repo: "o/m3", topicEnv: "T3" }] };
    const store = new HubStore({ config, db, github: fakeGitHub, topics: { m3: "env-topic-1" }, fetchImpl: ntfyFetch([JSON.stringify({ event: "open" })], seen) });
    stores.push(store);
    await store.start();
    expect(store.offerTopic("o/pf", "short", "tk")).toBe(false);
    expect(store.offerTopic("o/pf", "bad topic!!", "tk")).toBe(false);
    expect(store.offerTopic("o/other", "machine-topic-1", "tk")).toBe(false);
    expect(store.offerTopic("o/m3", "machine-topic-2", "tk")).toBe(false); // the env topic wins
    expect(store.offerTopic("O/PF", "machine-topic-1", "tk")).toBe(true);
    expect(store.offerTopic("o/pf", "machine-topic-9", "sam")).toBe(false); // the first report wins
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.some((u) => u.startsWith("https://ntfy.sh/machine-topic-1/json"))).toBe(true);
    expect(store.state("pf")!.sources.channel.ok).toBe(true);

    const again = new HubStore({ config, db, github: fakeGitHub, topics: {}, fetchImpl: ntfyFetch([JSON.stringify({ event: "open" })], seen) });
    stores.push(again);
    expect(again.offerTopic("o/pf", "machine-topic-9", "sam")).toBe(false);
    await again.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(again.state("pf")!.sources.channel.ok).toBe(true);
  });

  it("gives the hive its own tab: no roster of its own needed, the studio's triagemaster, its own channel or a clear why-not", async () => {
    const now = Math.floor(Date.now() / 1000);
    const db = new HubDb(":memory:");
    const roster: Account[] = [
      { handle: "tk", displayName: "TK", rank: 1, reserve: false },
      { handle: "sam", displayName: "Sam", rank: 2, reserve: false },
    ];
    const gh = {
      ...fakeGitHub,
      roster: async (repo: string, dir?: string) => {
        if (repo === "o/claude-hive" && dir === undefined) throw new GitHubError(404, "no accounts dir");
        return roster;
      },
      file: async () => null,
      markdownDocs: async () => [],
    } as unknown as GitHub;
    const store = new HubStore({
      config: {
        hiveName: "h",
        studioName: "s",
        studio: { repo: "o/studio" },
        projects: [
          { id: "derelict", name: "Derelict", repo: "o/derelict", topicEnv: "TD" },
          { id: "hive", name: "The hive", repo: "o/claude-hive", topicEnv: "HIVE_TOPIC_HIVE" },
        ],
      },
      db,
      github: gh,
      topics: { derelict: "derelict-topic" },
      fetchImpl: ntfyFetch([JSON.stringify({ event: "open" })], []),
    });
    stores.push(store);
    await store.start();
    const hive = store.state("hive")!;
    expect(hive.sources.github.ok).toBe(true);
    expect(hive.tickets.map((t) => t.number)).toEqual([7]);
    // sam claims the studio-wide role on Derelict's channel; the hive's tab shows the same triagemaster
    db.addMessage("derelict", { id: "h1", time: now - 60, from: "sam", type: "HELLO", text: "up" });
    db.addMessage("derelict", { id: "t1", time: now - 30, from: "sam", type: "TM", text: `sam until failover ${now + 600}` });
    expect(store.triagemaster("derelict")).toBe("sam");
    expect(store.triagemaster("hive")).toBe("sam");
    expect(store.studioState().stack.find((x) => x.repo === "o/claude-hive")).toMatchObject({ projectId: "hive", name: "The hive" });
    // no HIVE_TOPIC_HIVE: the hive's channel says why, and a runner's report connects it
    expect(store.noChannel("derelict")).toBeNull();
    expect(store.noChannel("hive")).toMatch(/^The hive has no channel yet: the hub needs the HIVE_TOPIC_HIVE secret/);
    expect(store.offerTopic("o/claude-hive", "hive-topic-123", "tk")).toBe(true);
    expect(store.noChannel("hive")).toBeNull();
  });

  it("returns each handle's newest USAGE across projects", () => {
    const db = new HubDb(":memory:");
    const store = new HubStore({
      config: {
        hiveName: "h",
        studioName: "s",
        projects: [
          { id: "a", name: "A", repo: "o/a", topicEnv: "TA" },
          { id: "b", name: "B", repo: "o/b", topicEnv: "TB" },
        ],
      },
      db,
      github: fakeGitHub,
      topics: {},
    });
    const usage = (weekly: number, at: string) => `10% ${weekly}% 2026-11-25T00:00:00Z r5=2026-11-20T05:00:00Z agents=1 at=${at}`;
    db.addMessage("a", { id: "1", time: 100, from: "TK", type: "USAGE", text: usage(40, "2026-11-20T01:00:00Z") });
    db.addMessage("b", { id: "2", time: 90, from: "tk", type: "USAGE", text: usage(42, "2026-11-20T02:00:00Z") });
    db.addMessage("b", { id: "3", time: 95, from: "sam", type: "USAGE", text: usage(7, "2026-11-20T00:00:00Z") });
    db.addMessage("a", { id: "4", time: 99, from: "sam", type: "HELLO", text: "" });
    const u = store.latestUsage();
    expect([...u.keys()].sort()).toEqual(["sam", "tk"]);
    expect(u.get("tk")!.weekly).toBe(42);
    expect(u.get("sam")!.weekly).toBe(7);
  });

  it("shows an account's usage on every project tab, whichever project heard it", async () => {
    const db = new HubDb(":memory:");
    const store = new HubStore({
      config: {
        hiveName: "h",
        studioName: "s",
        projects: [
          { id: "a", name: "A", repo: "o/a", topicEnv: "TA" },
          { id: "b", name: "B", repo: "o/b", topicEnv: "TB" },
        ],
      },
      db,
      github: fakeGitHub,
      topics: {},
    });
    const now = Math.floor(Date.now() / 1000);
    db.addMessage("a", { id: "1", time: now - 60, from: "tk", type: "USAGE", text: "10% 33% 2026-11-25T00:00:00Z r5=2026-11-20T05:00:00Z agents=1" });
    db.addMessage("a", { id: "2", time: now - 30, from: "tk", type: "HELLO", text: "" });
    await store.refreshGitHub("b", true);
    const b = store.state("b")!;
    const tk = b.accounts.find((x) => x.handle === "tk")!;
    expect(tk.usage?.weekly).toBe(33);
    expect(tk.online).toBe(true);
  });

  it("coalesces refresh clicks", async () => {
    const db = new HubDb(":memory:");
    let reads = 0;
    const gh = { ...fakeGitHub, openIssues: async () => (reads++, issues) } as unknown as GitHub;
    const store = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "TA" }] }, db, github: gh, topics: {} });
    await Promise.all([store.refreshAll(), store.refreshAll()]);
    await store.refreshAll();
    expect(reads).toBe(1);
  });

  it("approves and declines Discord suggestions on GitHub", async () => {
    const db = new HubDb(":memory:");
    const body = "Make the hook stronger please\n\nSource: owner in #suggestions, 2026-11-15, Discord message: 1571555231433752707";
    const sugg = (n: number): GhIssue => ({ number: n, title: `S${n}`, html_url: `u${n}`, body, labels: [{ name: "needs-triage" }], assignees: [], user: null });
    const writes: string[] = [];
    const gh = {
      ...fakeGitHub,
      openIssues: async () => [...issues, sugg(20), sugg(21)],
      addLabel: async (repo: string, n: number, name: string) => void writes.push(`label ${repo}#${n} ${name}`),
      comment: async (repo: string, n: number, text: string) => void writes.push(`comment ${repo}#${n} ${text}`),
      closeNotPlanned: async (repo: string, n: number) => void writes.push(`close ${repo}#${n}`),
    } as unknown as GitHub;
    const store = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "TA" }] }, db, github: gh, topics: {} });
    stores.push(store);
    await store.refreshGitHub("a", true);
    const seen: string[] = [];
    store.onDecision((d) => seen.push(`${d.verdict} ${d.suggestion.number} ${d.reason ?? "-"}`));
    expect(store.state("a")?.suggestions.map((s) => s.number)).toEqual([20, 21]);

    await store.decide("tk", "a", 20, "approve", null);
    await store.decide("tk", "a", 21, "deny", null);
    expect(writes).toEqual([
      "label o/a#20 approved",
      "comment o/a#20 ✅ Approved in the hive hub by tk.",
      "comment o/a#21 Declined in the hive hub by tk.",
      "close o/a#21",
    ]);
    expect(seen).toEqual(["approve 20 -", "deny 21 -"]);
    expect(store.state("a")?.suggestions).toEqual([]);
    await expect(store.decide("tk", "a", 7, "approve", null)).rejects.toMatchObject({ status: 404 });
  });
});


describe("owner decisions", () => {
  const conf = 'REPO="o/a"\nDECISIONS_ISSUE=1   # decisions\nOWNER="tk"\n';
  const body = "## Open\n- [ ] **#154 H1** Server default port 24600?\n- [ ] **Hold Q** pick one\n## Decided\n- [x] **Old Q** settled. Rule: contradiction\n";
  function make(issueBody: { v: string }, writes: string[], clock = { t: 1_000_000 }, db = new HubDb(":memory:"), extra: Account[] = []) {
    const gh = {
      ...fakeGitHub,
      roster: async () => [...accounts, { handle: "sam", displayName: "Sam", rank: 2, reserve: false }, { handle: "Pat", displayName: "Pat", rank: 3, reserve: false }, ...extra],
      file: async (_r: string, path: string) => (path === "hive.conf" ? { text: conf, sha: "c" } : { text: "# Roadmap", sha: "1" }),
      issue: async (_r: string, n: number) => (n === 1 ? { number: 1, title: "Owner decisions", html_url: "u1", body: issueBody.v, labels: [], assignees: [], user: null, state: "open" } : null),
      comment: async (repo: string, n: number, text: string) => void writes.push(`comment ${repo}#${n} ${text}`),
    } as unknown as GitHub;
    const store = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "TA" }] }, db, github: gh, topics: {}, now: () => clock.t });
    stores.push(store);
    return store;
  }

  it("lists the open items; any member answers, on the issue; the answer hides once the item leaves Open", async () => {
    const b = { v: body };
    const writes: string[] = [];
    const store = make(b, writes);
    const seen: string[] = [];
    store.onOwnerAnswer((a) => seen.push(`${a.login} ${a.label} ${a.answer}`));
    await store.refreshGitHub("a", true);
    const dec = store.state("a")!.decisions!;
    expect(dec).toMatchObject({ issue: 1, url: "u1" });
    expect(dec.decided).toEqual([{ label: "Old Q", text: "settled.", rule: "contradiction" }]);
    expect(dec.items.map((i) => [i.label, i.answered])).toEqual([["#154 H1", null], ["Hold Q", null]]);

    await expect(store.answerDecision("tk", "a", "gone", "yes")).rejects.toMatchObject({ status: 404 });
    await expect(store.answerDecision("mallory", "a", "#154 H1", "no")).rejects.toMatchObject({ status: 403 });
    expect(writes).toHaveLength(0);
    await store.answerDecision("sam", "a", "#154 H1", "Yes, 24600. SSN 123-45-6789");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/^comment o\/a#1 \*\*#154 H1\*\*: Yes, 24600\./);
    expect(writes[0]).not.toContain("123-45-6789");
    expect(writes[0]).toMatch(/answered in the hive hub by @sam$/);
    expect(seen).toHaveLength(1);
    expect(store.state("a")!.decisions!.items[0].answered).toMatchObject({ by: "sam" });

    // the triagemaster moves it to Decided: the hub forgets its answer
    b.v = "## Open\n- [ ] **Hold Q** pick one\n## Decided\n- [x] **#154 H1** 24600\n";
    await store.refreshGitHub("a", true);
    expect(store.state("a")!.decisions!.items.map((i) => [i.label, i.answered])).toEqual([["Hold Q", null]]);
  });

  it("another member overrides within 24h (announced); after 24h the first answer is final", async () => {
    const clock = { t: 1_000_000 };
    const writes: string[] = [];
    const store = make({ v: body }, writes, clock);
    const seen: string[] = [];
    store.onOwnerAnswer((a) => seen.push(`${a.login} ${a.answer} ${a.overrides ? `over ${a.overrides.by}` : "first"}`));
    await store.refreshGitHub("a", true);
    await store.answerDecision("sam", "a", "Hold Q", "yes");
    clock.t += 23 * 3600;
    await store.answerDecision("pat", "a", "Hold Q", "no");
    expect(seen).toEqual(["sam yes first", "pat no over sam"]);
    expect(writes[1]).toContain("overrides @sam");
    expect(store.state("a")!.decisions!.items[1].answered).toMatchObject({ by: "pat", answer: "no", firstAt: 1_000_000 });
    // the window runs from the first answer, not the override
    clock.t += 2 * 3600;
    await expect(store.answerDecision("sam", "a", "Hold Q", "yes again")).rejects.toMatchObject({ status: 409 });
    expect(seen).toHaveLength(2);
    expect(store.state("a")!.decisions!.items[1].answered).toMatchObject({ by: "pat", answer: "no" });
  });

  it("pings every member once when a decision has waited 24h unanswered", async () => {
    const clock = { t: 1_000_000 };
    const b = { v: body };
    const store = make(b, [], clock);
    const pings: string[] = [];
    store.onDecisionOverdue((o) => pings.push(`${o.label} ${[...o.members].sort().join(",")}`));
    await store.refreshGitHub("a", true);
    clock.t += 24 * 3600 - 1;
    await store.refreshGitHub("a", true);
    expect(pings).toEqual([]);
    await store.answerDecision("sam", "a", "Hold Q", "yes"); // answered: never pinged
    clock.t += 1;
    await store.refreshGitHub("a", true);
    expect(pings).toEqual(["#154 H1 Pat,sam,tk"]);
    clock.t += 5 * 3600;
    await store.refreshGitHub("a", true);
    store.checkDecisionPings("a");
    expect(pings).toHaveLength(1);
  });

  it("keeps the answer after the TM moves the item to Decided; an override within 24h is accepted and says it replaces", async () => {
    const clock = { t: 1_000_000 };
    const b = { v: body };
    const store = make(b, [], clock);
    const seen: string[] = [];
    store.onOwnerAnswer((a) => seen.push(`${a.login} ${a.label} ${a.overrides ? `replaces ${a.overrides.by}:${a.overrides.answer}` : a.revises ? `revises ${a.revises.answer}` : "first"}`));
    await store.refreshGitHub("a", true);
    await store.answerDecision("sam", "a", "Hold Q", "yes");
    b.v = "## Open\n- [ ] **#154 H1** Server default port 24600?\n## Decided\n- [x] **Hold Q** yes\n";
    clock.t += 3600;
    await store.refreshGitHub("a", true);
    await store.answerDecision("pat", "a", "Hold Q", "no");
    await store.answerDecision("pat", "a", "Hold Q", "no, really");
    expect(seen).toEqual(["sam Hold Q first", "Pat Hold Q replaces sam:yes".replace("Pat", "pat"), "pat Hold Q revises no"]);
    // an item never answered and not open is still 404
    await expect(store.answerDecision("sam", "a", "ghost", "x")).rejects.toMatchObject({ status: 404 });
    // after the window the row is cleaned up and the item stays gone
    clock.t += 24 * 3600;
    await store.refreshGitHub("a", true);
    await expect(store.answerDecision("sam", "a", "Hold Q", "again")).rejects.toMatchObject({ status: 404 });
  });

  it("two answers in a row: the second is an override (decided before any await)", async () => {
    const store = make({ v: body }, []);
    const seen: string[] = [];
    store.onOwnerAnswer((a) => seen.push(a.overrides ? "override" : "first"));
    await store.refreshGitHub("a", true);
    await Promise.all([store.answerDecision("sam", "a", "Hold Q", "yes"), store.answerDecision("pat", "a", "Hold Q", "no")]);
    expect(seen.sort()).toEqual(["first", "override"]);
  });

  it("the window is exactly 24h: the last second overrides, the next refuses; a legacy first_at=0 row counts from 'at'", async () => {
    const clock = { t: 1_000_000 };
    const db = new HubDb(":memory:");
    const store = make({ v: body }, [], clock, db);
    await store.refreshGitHub("a", true);
    await store.answerDecision("sam", "a", "Hold Q", "yes");
    db.raw.prepare("UPDATE owner_answers SET first_at = 0").run(); // as a row written before the column existed
    clock.t += 24 * 3600 - 1;
    await store.answerDecision("pat", "a", "Hold Q", "no");
    expect(store.state("a")!.decisions!.items[1].answered).toMatchObject({ final: false, firstAt: 1_000_000, windowEndsAt: 1_000_000 + 24 * 3600 });
    clock.t += 1;
    expect(store.state("a")!.decisions!.items[1].answered).toMatchObject({ final: true });
    await expect(store.answerDecision("sam", "a", "Hold Q", "x")).rejects.toMatchObject({ status: 409 });
  });

  it("pings: pinged_at survives a reopen, a failed post is retried, reserve accounts are not pinged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hubdec-"));
    const file = join(dir, "hub.db");
    const clock = { t: 1_000_000 };
    const extra: Account[] = [{ handle: "rsv", displayName: "R", rank: 9, reserve: true }];
    let store = make({ v: body }, [], clock, new HubDb(file), extra);
    const pings: string[] = [];
    let fail = true;
    store.onDecisionOverdue((o) => {
      if (fail) throw new Error("post failed");
      pings.push(o.members.sort().join(","));
    });
    await store.refreshGitHub("a", true);
    clock.t += 24 * 3600;
    await store.refreshGitHub("a", true);
    expect(pings).toEqual([]);
    fail = false;
    await store.refreshGitHub("a", true); // retried; both open items
    expect(pings).toEqual(["Pat,sam,tk", "Pat,sam,tk"]);
    store.stop();
    store = make({ v: body }, [], clock, new HubDb(file), extra);
    store.onDecisionOverdue((o) => pings.push("again " + o.label));
    await store.refreshGitHub("a", true);
    expect(pings).toHaveLength(2);
  });

  it("health light: red for silent machines, one owner ping per episode that survives a restart, failed post retried", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hubhealth-"));
    const file = join(dir, "hub.db");
    const clock = { t: Math.floor(Date.now() / 1000) };
    let store = make({ v: body }, [], clock, new HubDb(file));
    await store.refreshGitHub("a", true);
    const h = store.healthFor("a")!;
    expect(h.level).toBe("red");
    expect(h.reasons.map((r) => r.key)).toContain("machine-down:tk");
    expect(store.healthFor("studio")!.level).toBe("red");
    expect(store.healthFor("nope")).toBeNull();
    const pings: string[] = [];
    let fail = true;
    store.onHealthRed((x) => {
      if (fail) throw new Error("post failed");
      pings.push(x.level);
    });
    store.checkHealthPing();
    clock.t += 29 * 60;
    store.checkHealthPing();
    expect(pings).toEqual([]);
    clock.t += 60;
    store.checkHealthPing(); // threshold reached, but the post fails
    expect(pings).toEqual([]);
    fail = false;
    store.checkHealthPing(); // retried
    store.checkHealthPing();
    clock.t += 3600;
    store.checkHealthPing();
    expect(pings).toEqual(["red"]);
    store.stop();
    store = make({ v: body }, [], clock, new HubDb(file));
    store.onHealthRed((x) => pings.push("again " + x.level));
    await store.refreshGitHub("a", true);
    store.checkHealthPing();
    expect(pings).toEqual(["red"]);
  });
});

describe("HubStore.codeFacts (hive code version)", () => {
  const NOW = Date.parse("2026-12-01T12:00:00Z") / 1000;
  const usage = (hive: string, at = "2026-12-01T11:55:00Z") => parseUsage(`10% 20% 2026-12-03T14:00:00Z r5=2026-12-01T15:00:00Z agents=0 at=${at}${hive ? ` ${hive}` : ""}`);
  const m = (handle: string, hive: string, at?: string) => ({ handle, lastSeen: NOW - 300, usage: usage(hive, at) });
  const games = [
    { id: "d", name: "Derelict", repo: "o/derelict", main: "f172dce" },
    { id: "m", name: "Match3", repo: "o/match3", main: "fc758c8" },
  ];
  const store = () => {
    const s = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "pf", name: "Pickfight", repo: "o/pf", topicEnv: "T" }] }, db: new HubDb(":memory:"), github: fakeGitHub, topics: {}, fetchImpl: ntfyFetch([JSON.stringify({ event: "open" })], []) });
    stores.push(s);
    return s;
  };
  it("compares a checkout with its own game's main (short or long sha), never another game's", () => {
    const ms = [m("a", "hive=f172dce checkout=o/derelict"), m("b", "hive=f172dce0123 checkout=o/Derelict"), m("c", "hive=fc758c8 checkout=o/derelict"), m("d", "hive=fc758c8 checkout=o/match3")];
    expect(store().codeFacts(ms, games, NOW)).toEqual([{ handle: "c", game: "Derelict", gameId: "d", state: "old", version: "fc758c8", since: NOW }]);
  });
  it("with no checkout= (older beacon or unknown game) a checkout matching any game's main is current", () => {
    expect(store().codeFacts([m("a", "hive=fc758c8"), m("b", "hive=fc758c8 checkout=o/unknown"), m("c", "hive=abc1234")], games, NOW)).toEqual([{ handle: "c", state: "old", version: "abc1234", since: NOW }]);
  });
  it("flags modified, no-MANIFEST and (once someone reports) unreported machines, and keeps when it started", () => {
    const s = store();
    const ms = [m("a", "hive=f172dce checkout=o/derelict"), m("b", "hive=abc1234 checkout=o/derelict"), m("c", "hive=f172dce-modified checkout=o/derelict"), m("d", ""), m("e", "hive=none checkout=o/derelict")];
    expect(s.codeFacts(ms, games, NOW).map((c) => [c.handle, c.state])).toEqual([["b", "old"], ["c", "modified"], ["d", "unreported"], ["e", "nomanifest"]]);
    expect(s.codeFacts(ms, games, NOW + 60).map((c) => c.since)).toEqual([NOW, NOW, NOW, NOW]);
    expect(s.codeFacts([m("b", "hive=f172dce checkout=o/derelict")], games, NOW + 120)).toEqual([]);
    expect(s.codeFacts([m("b", "hive=abc1234 checkout=o/derelict")], games, NOW + 180)[0].since).toBe(NOW + 180);
  });
  it("judges nothing without a MANIFEST, no unreported machine before anyone reports, and no stale beacon", () => {
    expect(store().codeFacts([m("b", "hive=abc1234")], games.map((g) => ({ ...g, main: null })), NOW)).toEqual([]);
    expect(store().codeFacts([m("b", "hive=abc1234 checkout=o/derelict")], [{ ...games[0], main: null }, games[1]], NOW)).toEqual([]);
    expect(store().codeFacts([m("d", "")], games, NOW)).toEqual([]);
    expect(store().codeFacts([{ handle: "b", lastSeen: NOW - 9 * 3600, usage: usage("hive=abc1234", "2026-12-01T03:00:00Z") }], games, NOW)).toEqual([]);
  });
  it("reads the MANIFEST version on each game's main", async () => {
    const gh = { ...fakeGitHub, file: async (_r: string, path: string) => (path === "tools/agents/MANIFEST" ? { text: "# Installed by claude-hive's install.sh.\n# claude-hive f172dce\n", sha: "m" } : { text: "# Roadmap", sha: "1" }) } as unknown as GitHub;
    const s = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "pf", name: "Pickfight", repo: "o/pf", topicEnv: "T" }] }, db: new HubDb(":memory:"), github: gh, topics: {}, fetchImpl: ntfyFetch([JSON.stringify({ event: "open" })], []) });
    stores.push(s);
    await s.refreshGitHub("pf", true);
    expect(s.games()).toEqual([{ id: "pf", name: "Pickfight", repo: "o/pf", main: "f172dce" }]);
    expect(s.healthFor("pf")).not.toBeNull();
  });
});
