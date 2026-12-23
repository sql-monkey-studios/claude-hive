import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubDb } from "../src/server/db.js";
import { GitHubError, type Account, type GhIssue, type GitHub } from "../src/server/github.js";
import { HubStore } from "../src/server/store.js";
import { parseUsage } from "../src/server/parse.js";
import { DECISION_BUSY, DECISION_CHANGED, DECISION_NOT_WAITING } from "../src/shared/core/decisions.js";

const accounts: Account[] = [{ handle: "tk", displayName: "TK", rank: 1 }];
const issues: GhIssue[] = [
  { number: 7, title: "Save bug", html_url: "u7", body: null, labels: [{ name: "ready-for-agent" }], assignees: [], user: null },
];
const fakeGitHub = {
  roster: async () => accounts,
  openIssues: async () => issues,
  epics: async () => [{ number: 5, title: "Epic: Saves", html_url: "u5", body: null, labels: [{ name: "epic" }], assignees: [], user: null, state: "open", sub_issues_summary: { total: 4, completed: 1, percent_completed: 25 } }],
  recentMerges: async () => [{ number: 9, title: "m", html_url: "u9", user: { login: "tk" }, merged_at: "2026-11-20T00:00:00Z" }],
  file: async () => ({ text: "# Roadmap", sha: "1" }),
  issueComments: async () => [],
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
    const two: Account[] = [{ handle: "tk", displayName: "TK", rank: 1 }, { handle: "sam", displayName: "Sam", rank: 2 }];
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
      { handle: "tk", displayName: "TK", rank: 1 },
      { handle: "sam", displayName: "Sam", rank: 2 },
    ];
    const gh = {
      ...fakeGitHub,
      roster: async (repo: string, dir?: string) => {
        if (repo === "o/claude-hive" && dir === undefined) throw new GitHubError(404, "no accounts dir");
        return roster;
      },
      file: async () => null,
    } as unknown as GitHub;
    const store = new HubStore({
      config: {
        hiveName: "h",
        studioName: "s",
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

  it("lists what waits on a human and answers it on GitHub as the member", async () => {
    const db = new HubDb(":memory:");
    const body = "Make the hook stronger please\n\nSource: owner in #suggestions, 2026-11-15, Discord message: 1571555231433752707";
    const labelled = (n: number, labels: string[], b: string | null = body): GhIssue => ({ number: n, title: `S${n}`, html_url: `u${n}`, body: b, labels: labels.map((name) => ({ name })), assignees: [], user: { login: "bot" }, state: "open" });
    const live = new Map<number, GhIssue>([
      [20, labelled(20, ["needs-triage"])],
      [21, labelled(21, ["needs-triage"])],
      [22, labelled(22, ["ready-for-human", "p1"], "Which port should it use?\n\nOptions: a or b")],
      [23, labelled(23, ["ready-for-agent"])],
      [24, labelled(24, ["needs-triage"], "Found it myself, no Discord")],
      [25, labelled(25, ["needs-triage", "approved"])],
      // an epic waiting on a human is a decision too (#427)
      [26, labelled(26, ["ready-for-human", "epic"], "an epic")],
    ]);
    const writes: string[] = [];
    const gh = {
      ...fakeGitHub,
      openIssues: async () => [...issues, ...live.values()],
      issue: async (_r: string, n: number) => live.get(n) ?? null,
      setLabels: async (repo: string, n: number, labels: string[]) => void writes.push(`labels ${repo}#${n} ${labels.join(",")}`),
      comment: async (repo: string, n: number, text: string) => void writes.push(`comment ${repo}#${n} ${text}`),
      closeNotPlanned: async (repo: string, n: number) => void writes.push(`close ${repo}#${n}`),
    } as unknown as GitHub;
    const store = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "TA" }] }, db, github: gh, topics: {} });
    stores.push(store);
    await store.refreshGitHub("a", true);
    const seen: string[] = [];
    store.onDecision((d) => seen.push(`${d.verdict} ${d.item.kind} ${d.item.number} ${d.reason ?? "-"}`));
    expect(store.state("a")?.decisions.map((s) => [s.number, s.kind])).toEqual([[20, "suggestion"], [21, "suggestion"], [22, "question"], [26, "question"]]);

    // a question needs words; a non-member, a closed or unlabelled issue and a PR-free number that is not waiting are refused
    await expect(store.decide("tk", "a", 22, "approve", "  ")).rejects.toMatchObject({ status: 400 });
    await expect(store.decide("stranger", "a", 22, "approve", "a")).rejects.toMatchObject({ status: 403 });
    await expect(store.decide("tk", "a", 23, "approve", null)).rejects.toMatchObject({ status: 404 });
    await expect(store.decide("tk", "a", 24, "approve", null)).rejects.toMatchObject({ status: 404 });
    await expect(store.decide("tk", "a", 25, "approve", null)).rejects.toMatchObject({ status: 404 });
    await expect(store.decide("tk", "a", 99, "approve", null)).rejects.toMatchObject({ status: 404 });
    await expect(store.decide("tk", "nope", 22, "approve", "a")).rejects.toMatchObject({ status: 404 });
    live.set(21, { ...live.get(21)!, state: "closed" });
    await expect(store.decide("tk", "a", 21, "deny", null)).rejects.toMatchObject({ status: 404 });
    live.set(21, labelled(21, ["needs-triage"]));
    expect(writes).toEqual([]);

    // two members answering at once: the second is refused, not duplicated
    const first = store.decide("tk", "a", 22, "approve", "Use port b.\nIt is free.");
    await expect(store.decide("tk", "a", 22, "approve", "other")).rejects.toMatchObject({ status: 409 });
    await first;
    expect(writes).toEqual([
      "comment o/a#22 Decision (via site, tk):\n\n> Use port b.\n> It is free.",
      "labels o/a#22 p1,ready-for-agent",
    ]);
    writes.length = 0;
    await store.decide("tk", "a", 20, "approve", null);
    expect(writes).toEqual([
      "comment o/a#20 **Approved** by @tk.\n\n_via the hive hub, as signed in by @tk_",
      "labels o/a#20 ready-for-agent",
    ]);
    writes.length = 0;
    // an epic waiting on a human is answered like any question, and keeps its epic label (#427)
    await store.decide("tk", "a", 26, "approve", "Plan it.");
    expect(writes).toEqual(["comment o/a#26 Decision (via site, tk): Plan it.", "labels o/a#26 epic,ready-for-agent"]);
    writes.length = 0;
    await store.decide("tk", "a", 21, "deny", "not our game");
    expect(writes).toEqual(["comment o/a#21 **Declined** by @tk.\n\n> not our game\n\n_via the hive hub, as signed in by @tk_", "close o/a#21"]);
    expect(seen).toEqual(["approve question 22 Use port b.\nIt is free.", "approve suggestion 20 -", "approve question 26 Plan it.", "deny suggestion 21 not our game"]);
    expect(store.state("a")?.decisions).toEqual([]);

    // an answer given in a member's session without a prompt says so on the ticket (#642), and changes nothing else
    writes.length = 0;
    await store.decide("tk", "a", 22, "approve", "Use port b.\nIt is free.", null, null, true);
    await store.decide("tk", "a", 26, "approve", "Plan it.", null, null, true);
    const note = "_Given in a member's own session without a permission prompt._";
    expect(writes.filter((w) => w.startsWith("comment"))).toEqual([
      `comment o/a#22 Decision (via site, tk):\n\n> Use port b.\n> It is free.\n\n${note}`,
      // quoted even when it is one line, so HTML in the words (an unclosed <details>) ends with the quote and cannot fold the note
      `comment o/a#26 Decision (via site, tk):\n\n> Plan it.\n\n${note}`,
    ]);
  });

  it("does not relabel when the comment fails, and keeps the item listed", async () => {
    const db = new HubDb(":memory:");
    const q: GhIssue = { number: 30, title: "Q", html_url: "u30", body: "Pick one", labels: [{ name: "ready-for-human" }], assignees: [], user: null, state: "open" };
    const writes: string[] = [];
    const gh = {
      ...fakeGitHub,
      openIssues: async () => [q],
      issue: async () => q,
      setLabels: async () => void writes.push("labels"),
      comment: async () => { throw new GitHubError(403, "no"); },
    } as unknown as GitHub;
    const store = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "TA" }] }, db, github: gh, topics: {} });
    stores.push(store);
    await store.refreshGitHub("a", true);
    await expect(store.decide("tk", "a", 30, "approve", "yes")).rejects.toBeInstanceOf(GitHubError);
    expect(writes).toEqual([]);
    expect(store.state("a")?.decisions.map((d) => d.number)).toEqual([30]);
  });

  it("shows a question's newest decision block from a member, and answers Yes, an option or the member's words from it", async () => {
    const db = new HubDb(":memory:");
    const block = [
      "<!-- hive-decision -->",
      "**Question:** Which port should the dev server use?",
      "**Context:**",
      "Port 8080 is taken on the CI box.",
      "**Options:**",
      "- Keep 8080 and move the CI service",
      "- Move the dev server to 3000",
      "**Recommended:** Move the dev server to 3000: it is a one-line change.",
    ].join("\n");
    const at = "2026-12-01T10:00:00Z";
    const question = (n: number, labels: string[], body: string | null): GhIssue => ({
      number: n, title: `Q${n}`, html_url: `u${n}`, body, labels: labels.map((name) => ({ name })), assignees: [], user: { login: "tk" }, state: "open", created_at: at, updated_at: at,
    });
    const live = new Map<number, GhIssue>([
      [40, question(40, ["ready-for-human", "p1"], "Which port?")],
      [41, question(41, ["ready-for-human"], block)],
      [42, question(42, ["ready-for-human"], "Which port?")],
      [43, question(43, ["ready-for-human"], block)],
    ]);
    const comments = new Map<number, { body: string; user: { login: string }; created_at: string }[]>([
      [40, [{ body: block, user: { login: "tk" }, created_at: at }]],
      [42, [{ body: block, user: { login: "stranger" }, created_at: at }]],
      [43, [{ body: "<!-- hive-decision -->\n**Question:** Which port?", user: { login: "tk" }, created_at: at }]],
    ]);
    const writes: string[] = [];
    let reads = 0;
    const gh = {
      ...fakeGitHub,
      openIssues: async () => [...live.values()],
      issue: async (_r: string, n: number) => live.get(n) ?? null,
      issueComments: async (_r: string, n: number) => (reads++, comments.get(n) ?? []),
      setLabels: async (repo: string, n: number, labels: string[]) => void writes.push(`labels ${repo}#${n} ${labels.join(",")}`),
      comment: async (repo: string, n: number, text: string) => void writes.push(`comment ${repo}#${n} ${text}`),
    } as unknown as GitHub;
    const store = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "TA" }] }, db, github: gh, topics: {} });
    stores.push(store);
    await store.refreshGitHub("a", true);

    // the newest block from a member shows; a stranger's block does not; an incomplete newest marker means "being rewritten"
    const shown = store.state("a")!.decisions;
    expect(shown.map((d) => [d.number, d.block?.question ?? null, d.block?.options ?? null, d.waitingSince])).toEqual([
      [40, "Which port should the dev server use?", ["Keep 8080 and move the CI service", "Move the dev server to 3000"], Date.parse(at) / 1000],
      [41, "Which port should the dev server use?", ["Keep 8080 and move the CI service", "Move the dev server to 3000"], Date.parse(at) / 1000],
      [42, null, null, Date.parse(at) / 1000],
      [43, null, null, Date.parse(at) / 1000],
    ]);
    // a quiet ticket's comments are not read again
    const before = reads;
    await store.refreshGitHub("a", true);
    expect(reads).toBe(before);

    // Yes accepts the recommendation; an option posts its text; the member's own words post as they are
    await store.decide("tk", "a", 40, "approve", null);
    await store.decide("tk", "a", 41, "approve", null, 0);
    expect(writes).toEqual([
      "comment o/a#40 Decision (via site, tk): yes, go with the recommendation: Move the dev server to 3000: it is a one-line change.",
      "labels o/a#40 p1,ready-for-agent",
      "comment o/a#41 Decision (via site, tk): Keep 8080 and move the CI service",
      "labels o/a#41 ready-for-agent",
    ]);
    // the refused answers post nothing: an option off the list, an option with words, a block the hive has not written, a stranger's block
    writes.length = 0;
    await expect(store.decide("tk", "a", 41, "approve", null, 5)).rejects.toMatchObject({ status: 400 });
    await expect(store.decide("tk", "a", 41, "approve", "more", 0)).rejects.toMatchObject({ status: 400 });
    await expect(store.decide("tk", "a", 42, "approve", null)).rejects.toMatchObject({ status: 400 });
    await expect(store.decide("tk", "a", 43, "approve", null)).rejects.toMatchObject({ status: 400 });
    await expect(store.decide("tk", "a", 42, "approve", "  ")).rejects.toMatchObject({ status: 400 });
    expect(writes).toEqual([]);
    // Something else posts the words, as the member's own answer
    await store.decide("tk", "a", 42, "approve", "Use the proxy port.");
    expect(writes).toEqual(["comment o/a#42 Decision (via site, tk): Use the proxy port.", "labels o/a#42 ready-for-agent"]);
  });
});

describe("HubStore decision blocks: stale answers and the member set", () => {
  const at = "2026-12-01T10:00:00Z";
  const blockOf = (opts: string[], rec: string) => ["<!-- hive-decision -->", "**Question:** Which?", "**Options:**", ...opts.map((o) => `- ${o}`), `**Recommended:** ${rec}`].join("\n");
  const setup = (comments: () => { body: string; user: { login: string }; created_at: string }[], roster: () => Account[]) => {
    const writes: string[] = [];
    let reads = 0;
    const issue: GhIssue = { number: 50, title: "Q", html_url: "u", body: "Which?", labels: [{ name: "ready-for-human" }], assignees: [], user: { login: "tk" }, state: "open", created_at: at, updated_at: at };
    const gh = {
      ...fakeGitHub,
      roster: async () => roster(),
      openIssues: async () => [issue],
      issue: async () => issue,
      issueComments: async () => (reads++, comments()),
      setLabels: async () => {},
      comment: async (_r: string, n: number, text: string) => void writes.push(`#${n} ${text}`),
    } as unknown as GitHub;
    const store = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "TA" }] }, db: new HubDb(":memory:"), github: gh, topics: {} });
    stores.push(store);
    return { store, writes, reads: () => reads };
  };

  it("refuses an option or Yes with 409 when the block changed after the panel showed it", async () => {
    let current = blockOf(["A", "B"], "A");
    const { store, writes } = setup(() => [{ body: current, user: { login: "tk" }, created_at: at }], () => accounts);
    await store.refreshGitHub("a", true);
    // a newer block reordered the options and moved the recommendation
    current = blockOf(["B", "A"], "B");
    await expect(store.decide("tk", "a", 50, "approve", null, 0, "A")).rejects.toMatchObject({ status: 409 });
    await expect(store.decide("tk", "a", 50, "approve", null, null, "A")).rejects.toMatchObject({ status: 409 });
    expect(writes).toEqual([]);
    // what the fresh block still says goes through
    await store.decide("tk", "a", 50, "approve", null, 1, "A");
    expect(writes).toEqual(["#50 Decision (via site, tk): A"]);
  });

  it("quotes a multi-line free-text answer", async () => {
    const { store, writes } = setup(() => [], () => accounts);
    await store.refreshGitHub("a", true);
    await store.decide("tk", "a", 50, "approve", "line one\nline two");
    expect(writes).toEqual(["#50 Decision (via site, tk):\n\n> line one\n> line two"]);
  });

  it("reads a quiet ticket's block again once the member set fills in", async () => {
    let known: Account[] = [];
    const { store, reads } = setup(() => [{ body: blockOf(["A"], "A"), user: { login: "tk" }, created_at: at }], () => known);
    await store.refreshGitHub("a", true);
    expect(store.state("a")!.decisions[0]!.block).toBeNull();
    known = accounts;
    await store.refreshGitHub("a", true);
    expect(store.state("a")!.decisions[0]!.block?.question).toBe("Which?");
    // and with the member set unchanged a quiet ticket is not read again
    const before = reads();
    await store.refreshGitHub("a", true);
    expect(reads()).toBe(before);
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

describe("call decisions (#537)", () => {
  const callBody = [
    "Call notes: o/notes#100",
    "Source: tommy in #dev-call, https://github.com/o/notes/issues/100",
    "Weighted toward 1 hit.",
    "From the call:\n\n~~~text\n[01:05] tommy: We decided the stone joker rolls toughness at random.\n~~~",
    "A decision the triagemaster proposed from a recorded dev call. Answer it in the hive site's Decisions panel.",
    "<!-- hive-decision -->\n**Question:** Should the stone joker roll toughness at random?\n**Context:**\nThe call settled it.\n**Options:**\n- Yes, at random\n- No, keep it fixed\n**Recommended:** Yes, at random.",
  ].join("\n\n");

  async function run(verdict: "approve" | "deny", option: number | null, expect_: string | null) {
    const db = new HubDb(":memory:");
    const issue: GhIssue = { number: 30, title: "Decision: stone joker", html_url: "u30", body: callBody, labels: [{ name: "needs-triage" }], assignees: [], user: { login: "hub-bot" }, state: "open" };
    const writes: string[] = [];
    const gh = {
      ...fakeGitHub,
      openIssues: async () => [issue],
      issue: async () => issue,
      setLabels: async (_r: string, n: number, labels: string[]) => void writes.push(`labels #${n} ${labels.join(",")}`),
      comment: async (_r: string, n: number, text: string) => void writes.push(`comment #${n} ${text}`),
      closeNotPlanned: async (_r: string, n: number) => void writes.push(`close #${n}`),
    } as unknown as GitHub;
    const store = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "TA" }] }, db, github: gh, topics: {} });
    stores.push(store);
    await store.refreshGitHub("a", true);
    const [item] = store.state("a")!.decisions;
    await store.decide("tk", "a", 30, verdict, null, option, expect_);
    return { item, writes };
  }

  it("answers a call decision with Yes, an option, or a decline, as for any other decision", async () => {
    const yes = await run("approve", null, "Yes, at random.");
    expect(yes.item).toMatchObject({ kind: "question", call: { notesUrl: "https://github.com/o/notes/issues/100" } });
    expect(yes.writes).toEqual(["comment #30 Decision (via site, tk): yes, go with the recommendation: Yes, at random.", "labels #30 ready-for-agent"]);
    const pick = await run("approve", 1, "No, keep it fixed");
    expect(pick.writes[0]).toBe("comment #30 Decision (via site, tk): No, keep it fixed");
    await expect(run("approve", 1, "Yes, at random")).rejects.toMatchObject({ status: 409 });
    const no = await run("deny", null, null);
    expect(no.writes[0]).toContain("**Declined** by @tk");
  });
});

describe("HubStore decisions for the terminal (#564)", () => {
  const at = "2026-12-01T10:00:00Z";
  const blockOf = (opts: string[], rec: string) => ["<!-- hive-decision -->", "**Question:** Which?", "**Options:**", ...opts.map((o) => `- ${o}`), `**Recommended:** ${rec}`].join("\n");
  const HIVE = "acme/acme-hive";
  const snapshot = { hive: HIVE, at: 0, view: { hive: HIVE, name: null, release: null, tm: null, machines: [], accounts: [], failing: [], passing: 0, fires: [], error: null }, decisions: null, error: null };
  const issueOf = (n: number, labels: string[], state = "open"): GhIssue => ({ number: n, title: `Q${n}`, html_url: `u${n}`, body: "Which?", labels: labels.map((name) => ({ name })), assignees: [], user: { login: "tk" }, state, created_at: at, updated_at: at });

  const setup = (opts: { comments?: () => { body: string; user: { login: string }; created_at: string }[]; fresh?: () => GhIssue | null; withSite?: boolean } = {}) => {
    const listed = [issueOf(50, ["ready-for-human"]), issueOf(51, ["ready-for-human"])];
    const gh = {
      ...fakeGitHub,
      openIssues: async () => listed,
      issue: async (_r: string, n: number) => (n === 50 ? (opts.fresh ? opts.fresh() : listed[0]) : n === 51 ? listed[1] : null),
      issueComments: async (_r: string, n: number) => (n === 50 ? (opts.comments ?? (() => []))() : []),
    } as unknown as GitHub;
    const store = new HubStore({
      config: { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "Acme/Alpha", topicEnv: "TA" }] },
      db: new HubDb(":memory:"),
      github: gh,
      topics: {},
      ...(opts.withSite === false ? {} : { site: { snapshot: () => snapshot, events: () => [], fires: () => [] } }),
    });
    stores.push(store);
    return store;
  };

  it("lists a project's panel items as the tab shows them, matching the repo in any case", async () => {
    const store = setup({ comments: () => [{ body: blockOf(["A", "B"], "A"), user: { login: "tk" }, created_at: at }] });
    await store.refreshGitHub("a", true);
    const r = store.decisions("acme/ALPHA")!;
    expect(r).toMatchObject({ hive: HIVE, id: "a", repo: "Acme/Alpha", unread: false });
    expect(r.decisions).toEqual(store.state("a")!.decisions);
    expect(r.decisions.map((d) => d.number)).toEqual([50, 51]);
    expect(store.decisions("acme/other")).toBeNull();
  });

  it("lists nothing for a hub whose site shows no hive", async () => {
    const store = setup({ withSite: false });
    await store.refreshGitHub("a", true);
    expect(store.decisions("acme/alpha")).toBeNull();
  });

  it("reads the item fresh from GitHub: the block now, not the one the 60 s read cached", async () => {
    let current = blockOf(["A", "B"], "A");
    const store = setup({ comments: () => [{ body: current, user: { login: "tk" }, created_at: at }] });
    await store.refreshGitHub("a", true);
    expect(store.state("a")!.decisions[0]!.block?.recommended).toBe("A");
    current = blockOf(["B", "A"], "B");
    // the panel's cache still holds block A ...
    expect(store.decisions("acme/alpha")!.decisions[0]!.block?.recommended).toBe("A");
    // ... the fresh read says B
    const item = await store.decisionNow("acme/alpha", 50);
    expect(item).toMatchObject({ number: 50, kind: "question" });
    expect(item!.block).toMatchObject({ options: ["B", "A"], recommended: "B" });
  });

  it("answers null for an item that is closed, relabelled or never was, and for an unknown project", async () => {
    let fresh: GhIssue | null = issueOf(50, ["ready-for-human"]);
    const store = setup({ fresh: () => fresh });
    await store.refreshGitHub("a", true);
    expect(await store.decisionNow("acme/alpha", 50)).not.toBeNull();
    fresh = issueOf(50, ["ready-for-human"], "closed");
    expect(await store.decisionNow("acme/alpha", 50)).toBeNull();
    fresh = issueOf(50, ["ready-for-agent"]);
    expect(await store.decisionNow("acme/alpha", 50)).toBeNull();
    fresh = null;
    expect(await store.decisionNow("acme/alpha", 50)).toBeNull();
    expect(await store.decisionNow("acme/alpha", 99)).toBeNull();
    expect(await store.decisionNow("acme/other", 50)).toBeNull();
  });

  it("answers 502 when GitHub cannot be read for the item", async () => {
    const store = setup({ fresh: () => { throw new Error("down"); } });
    await expect(store.decisionNow("acme/alpha", 50)).rejects.toMatchObject({ status: 502 });
  });

  it("builds the refusals the terminal tells apart from the shared phrases, and keeps their whole text", async () => {
    let current = blockOf(["A", "B"], "A");
    const store = setup({ comments: () => [{ body: current, user: { login: "tk" }, created_at: at }] });
    (store as unknown as { deps: { siteWriter: () => unknown } }).deps.siteWriter = () => ({});
    await store.refreshGitHub("a", true);
    current = blockOf(["B", "A"], "B");
    const refusal = async (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);
    const option = await refusal(store.decide("tk", "a", 50, "approve", null, 0, "A"));
    const yes = await refusal(store.decide("tk", "a", 50, "approve", null, null, "A"));
    const gone = await refusal(store.decide("tk", "a", 99, "approve", null));
    const first = store.decide("tk", "a", 51, "approve", "words");
    const busy = await refusal(store.decide("tk", "a", 51, "approve", "other"));
    await first.catch(() => {});
    // the whole messages stay byte for byte (quietclock.ts and the tab read them) ...
    expect(option).toBe("the decision changed since you opened it: reload and pick again");
    expect(yes).toBe("the recommendation changed since you opened it: reload and answer again");
    expect(gone).toBe("#99 is not waiting for a decision");
    expect(busy).toBe("#51 is being answered by someone else");
    // ... and carry the phrases core/src/shared/decisions.ts exports, which the CLI finds them by
    expect(option).toContain(DECISION_CHANGED);
    expect(yes).toContain(DECISION_CHANGED);
    expect(gone).toContain(DECISION_NOT_WAITING);
    expect(busy).toContain(DECISION_BUSY);
    expect([DECISION_CHANGED, DECISION_NOT_WAITING, DECISION_BUSY]).toEqual(["changed since you opened it", "is not waiting for a decision", "is being answered by someone else"]);
  });
});

describe("HubStore decision blocks: a question a member already answered (#573)", () => {
  const block = ["<!-- hive-decision -->", "**Question:** Is 24600 the default port?", "**Options:**", "- Yes", "- No", "**Recommended:** Yes."].join("\n");

  it("is not asked again when the ticket goes back to ready-for-human without a new block", async () => {
    let at = 0;
    const stamp = () => `2026-12-01T10:${String(at).padStart(2, "0")}:00Z`;
    const comments: { body: string; user: { login: string }; created_at: string }[] = [];
    const say = (login: string, body: string) => (at++, comments.push({ body, user: { login }, created_at: stamp() }));
    let labels = ["ready-for-human"];
    const issue = (): GhIssue => ({ number: 1, title: "Owner decisions", html_url: "u1", body: "A standing log.", labels: labels.map((name) => ({ name })), assignees: [], user: { login: "tk" }, state: "open", created_at: stamp(), updated_at: stamp() });
    say("tk", block);
    const gh = {
      ...fakeGitHub,
      openIssues: async () => [issue()],
      issue: async () => issue(),
      issueComments: async () => [...comments],
      setLabels: async (_r: string, _n: number, next: string[]) => void (labels = next),
      comment: async (_r: string, _n: number, text: string) => void say("hub-bot", text),
    } as unknown as GitHub;
    const store = new HubStore({
      config: { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "TA" }] },
      db: new HubDb(":memory:"), github: gh, topics: {}, hubLogin: async () => ({ ok: true, value: "hub-bot" }),
    });
    stores.push(store);
    await store.refreshGitHub("a", true);
    expect(store.state("a")!.decisions.map((d) => d.number)).toEqual([1]);
    await store.decide("tk", "a", 1, "approve", null);
    expect(labels).toEqual(["ready-for-agent"]);

    // a session hands the ticket back with no new block
    at++;
    labels = ["ready-for-human"];
    await store.refreshGitHub("a", true);
    expect(store.state("a")!.decisions).toEqual([]);
    expect(await store.decisionNow("o/a", 1)).toBeNull();
    // a tab that still shows the old card cannot answer it a second time
    await expect(store.decide("tk", "a", 1, "approve", "Yes again")).rejects.toMatchObject({ status: 404 });

    // a follow-up question is a new block, and shows
    say("tk", block.replace("the default port", "the default port for the demo too"));
    await store.refreshGitHub("a", true);
    expect(store.state("a")!.decisions.map((d) => d.block?.question)).toEqual(["Is 24600 the default port for the demo too?"]);
    expect((await store.decisionNow("o/a", 1))?.block?.question).toBe("Is 24600 the default port for the demo too?");
  });

  it("keeps the card when the answer was posted but the relabel failed, so it can be tried again", async () => {
    const at = "2026-12-01T10:00:00Z";
    const comments = [{ body: block, user: { login: "tk" }, created_at: at }];
    let labels = ["ready-for-human"];
    let updated = 0;
    let fail = true;
    const issue = (): GhIssue => ({ number: 1, title: "Q", html_url: "u1", body: "Which?", labels: labels.map((name) => ({ name })), assignees: [], user: { login: "tk" }, state: "open", created_at: at, updated_at: `${at}#${updated}` });
    const gh = {
      ...fakeGitHub,
      openIssues: async () => [issue()],
      issue: async () => issue(),
      issueComments: async () => [...comments],
      comment: async (_r: string, _n: number, text: string) => void (updated++, comments.push({ body: text, user: { login: "hub-bot" }, created_at: at })),
      setLabels: async (_r: string, _n: number, next: string[]) => {
        // the 60 s read may land between the answer and its failed relabel
        if (fail) await store.refreshGitHub("a", true);
        if (fail) throw new Error("GitHub is down");
        labels = next;
      },
    } as unknown as GitHub;
    const store = new HubStore({
      config: { hiveName: "h", studioName: "s", projects: [{ id: "a", name: "A", repo: "o/a", topicEnv: "TA" }] },
      db: new HubDb(":memory:"), github: gh, topics: {}, hubLogin: async () => ({ ok: true, value: "hub-bot" }),
    });
    stores.push(store);
    await store.refreshGitHub("a", true);
    await expect(store.decide("tk", "a", 1, "approve", null)).rejects.toThrow("GitHub is down");
    await store.refreshGitHub("a", true);
    expect(store.state("a")!.decisions.map((d) => d.block?.question)).toEqual(["Is 24600 the default port?"]);
    expect((await store.decisionNow("o/a", 1))?.block?.question).toBe("Is 24600 the default port?");

    fail = false;
    await store.decide("tk", "a", 1, "approve", null);
    expect(labels).toEqual(["ready-for-agent"]);
    // once it went through, handing the ticket back does not ask again
    await store.refreshGitHub("a", true);
    updated++;
    labels = ["ready-for-human"];
    await store.refreshGitHub("a", true);
    expect(store.state("a")!.decisions).toEqual([]);
  });
});
