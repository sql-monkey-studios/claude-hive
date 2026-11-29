import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import type { GhIssue, GhMergedPull } from "../src/server/github.js";
import { LONG_TTL_MS, SHORT_TTL_MS, SUMMARY_RETRY_MS, WhatsNew, classify, anthropicSummarizer } from "../src/server/whatsnew.js";
import { RANGES, closedNumbers, inRange, sortNews, type RangeKey } from "../src/shared/whatsnew.js";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const nowS = NOW / 1000;
const daysAgo = (d: number) => new Date(NOW - d * 86400_000).toISOString();
const pull = (number: number, d: number, extra: Partial<GhMergedPull> = {}): GhMergedPull => ({ number, title: `PR ${number}`, html_url: `u${number}`, body: null, user: { login: "tk" }, merged_at: daysAgo(d), ...extra });
const issue = (number: number, labels: string[], d = 1): GhIssue => ({ number, title: `Epic: Thing ${number}`, html_url: `i${number}`, body: null, labels: labels.map((name) => ({ name })), assignees: [], user: null, state: "closed", closed_at: daysAgo(d) });

describe("range filter", () => {
  // one merge at 0.5, 2, 5, 10, 20, 60 and 200 days: each range ends exactly one merge later
  const ages = [0.5, 2, 5, 10, 20, 60, 200];
  const items = ages.map((d, i) => ({ number: i + 1, mergedAt: nowS - d * 86400 }));
  const want: Record<RangeKey, number[]> = {
    day: [1],
    "3days": [1, 2],
    week: [1, 2, 3],
    "2weeks": [1, 2, 3, 4],
    month: [1, 2, 3, 4, 5],
    quarter: [1, 2, 3, 4, 5, 6],
    year: [1, 2, 3, 4, 5, 6, 7],
  };
  it("has the seven ranges, week the default pick", () => {
    expect(RANGES.map((r) => r.key)).toEqual(["day", "3days", "week", "2weeks", "month", "quarter", "year"]);
  });
  for (const r of RANGES) {
    it(`${r.key} shows the right merges`, () => {
      expect(inRange(items, r.key, nowS).map((i) => i.number)).toEqual(want[r.key]);
    });
  }
  it("includes a merge exactly on the boundary and drops one a second older", () => {
    expect(inRange([{ mergedAt: nowS - 86400 }, { mergedAt: nowS - 86401 }], "day", nowS)).toHaveLength(1);
  });
});

describe("monumental", () => {
  it("parses closing keywords", () => {
    expect(closedNumbers("Closes #178\nfixes #3, resolved o/r#9 and mentions #5")).toEqual([178, 3, 9]);
  });
  it("flags closed epics, closed p1 and critical (old and new names), and grill or hive-rule changes", () => {
    const closed = [issue(10, ["epic"]), issue(11, ["p1"]), issue(12, ["critical"]), issue(13, ["p2"])];
    const { items } = classify(
      [
        pull(1, 1),
        pull(2, 2, { body: "Closes #10" }),
        pull(3, 3, { body: "Fixes #11" }),
        pull(4, 4, { body: "Closes #12" }),
        pull(5, 5, { body: "Closes #13" }),
        pull(6, 6, { title: "docs: grill decisions round 12" }),
        pull(7, 7, { body: "Changes the hive rules in hive.md" }),
      ],
      closed,
    );
    expect(items.map((i) => !!i.monumental)).toEqual([false, true, true, true, false, true, true]);
    expect(items[1]!.monumental).toBe("closed epic #10");
  });
  it("sorts monumental above routine, each newest first", () => {
    const sorted = sortNews([
      { n: 1, mergedAt: 100, monumental: null },
      { n: 2, mergedAt: 50, monumental: "closed epic #1" },
      { n: 3, mergedAt: 90, monumental: null },
      { n: 4, mergedAt: 60, monumental: "closed critical #2" },
    ]);
    expect(sorted.map((i) => i.n)).toEqual([4, 2, 1, 3]);
  });
});

function setup(opts: { summarize?: (() => Promise<string[]>) | null; pulls?: GhMergedPull[]; closed?: GhIssue[] } = {}) {
  let t = NOW;
  const calls = { pulls: [] as number[], summaries: 0 };
  const pulls = opts.pulls ?? [pull(1, 0.5), pull(2, 2, { body: "Closes #10" }), pull(3, 40), pull(4, 100)];
  const wn = new WhatsNew({
    github: {
      mergedPulls: async (_r, days) => (calls.pulls.push(days), pulls),
      closedIssues: async () => opts.closed ?? [issue(10, ["epic"])],
    },
    projects: () => [{ id: "pf", name: "Pickfight", repo: "o/pf" }],
    summarize: opts.summarize === undefined ? async () => (calls.summaries++, ["Big thing landed"]) : opts.summarize && (async () => (calls.summaries++, opts.summarize!())),
    now: () => t,
  });
  return { wn, calls, pulls, advance: (ms: number) => (t += ms) };
}

describe("WhatsNew service", () => {
  it("returns the range's merges with monumental first and the closed epic", async () => {
    const { wn } = setup();
    const r = (await wn.project("pf", "week"))!;
    expect(r.items.map((i) => i.number)).toEqual([2, 1]);
    expect(r.items[0]!.monumental).toBe("closed epic #10");
    expect(r.epics.map((e) => e.number)).toEqual([10]);
    expect(r.summary).toEqual(["Big thing landed"]);
    expect(await wn.project("nope", "week")).toBeNull();
  });
  it("reads 30 days for day..month and fetches quarter and year only when picked, then caches 24h", async () => {
    const { wn, calls, advance } = setup();
    for (const r of ["day", "3days", "week", "2weeks", "month"] as const) await wn.project("pf", r);
    expect(calls.pulls).toEqual([30]);
    const q = (await wn.project("pf", "quarter"))!;
    expect(calls.pulls).toEqual([30, 91]);
    expect(q.items.map((i) => i.number)).toEqual([2, 1, 3]);
    await wn.project("pf", "quarter");
    advance(LONG_TTL_MS - 1000);
    await wn.project("pf", "quarter");
    expect(calls.pulls).toEqual([30, 91]);
    advance(2000);
    await wn.project("pf", "quarter");
    expect(calls.pulls).toEqual([30, 91, 91]);
    expect((await wn.project("pf", "year"))!.items.map((i) => i.number)).toEqual([2, 1, 3, 4]);
    expect(calls.pulls).toEqual([30, 91, 91, 365]);
  });
  it("does not re-call the model on repeated polls, only when the merge set changes", async () => {
    const { wn, calls, pulls, advance } = setup();
    await wn.project("pf", "week");
    await wn.project("pf", "week");
    advance(SHORT_TTL_MS + 1000); // list re-read, same merges
    await wn.project("pf", "week");
    expect(calls.summaries).toBe(1);
    await wn.project("pf", "month"); // another range is its own cache entry
    expect(calls.summaries).toBe(2);
    pulls.unshift(pull(5, 0.1));
    advance(SHORT_TTL_MS + 1000);
    await wn.project("pf", "week");
    expect(calls.summaries).toBe(3);
  });
  it("shows no summary, and keeps the list, with no model or when the call fails", async () => {
    const none = await setup({ summarize: null }).wn.project("pf", "week");
    expect(none!.summary).toBeNull();
    expect(none!.items).toHaveLength(2);
    const bad = setup({ summarize: async () => { throw new Error("boom"); } });
    const r = await bad.wn.project("pf", "week");
    expect(r!.summary).toBeNull();
    expect(r!.items).toHaveLength(2);
    // a failure is not hammered on every poll, then it is retried
    await bad.wn.project("pf", "week");
    bad.advance(SUMMARY_RETRY_MS + 1);
    await bad.wn.project("pf", "week");
  });
  it("lists merges even when the closed-issue read fails", async () => {
    const wn = new WhatsNew({
      github: { mergedPulls: async () => [pull(1, 1)], closedIssues: async () => { throw new Error("403"); } },
      projects: () => [{ id: "pf", name: "P", repo: "o/pf" }],
      now: () => NOW,
    });
    expect((await wn.project("pf", "week"))!.items).toHaveLength(1);
  });
  it("groups the studio tab by project and isolates one project's failure", async () => {
    const wn = new WhatsNew({
      github: { mergedPulls: async (repo) => { if (repo === "o/bad") throw new Error("down"); return [pull(1, 1)]; }, closedIssues: async () => [] },
      projects: () => [{ id: "a", name: "A", repo: "o/a" }, { id: "b", name: "B", repo: "o/bad" }],
      now: () => NOW,
    });
    const s = await wn.studio("week");
    expect(s.projects.map((p) => [p.id, p.result?.items.length ?? null, p.error])).toEqual([["a", 1, null], ["b", null, "down"]]);
  });
});

describe("anthropicSummarizer", () => {
  it("turns bullets into lines and throws on an error status", async () => {
    let sent: { headers: Record<string, string>; body: string } | null = null;
    const ok = (async (_u: unknown, init: { headers: Record<string, string>; body: string }) => {
      sent = init;
      return new Response(JSON.stringify({ content: [{ type: "text", text: "- Map is playable\n- Chat is faster\n" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await anthropicSummarizer("k", "m", ok)({ project: "P", range: "week", items: [{ title: "t", body: "b" }], epics: [] });
    expect(out).toEqual(["Map is playable", "Chat is faster"]);
    expect(sent!.headers["x-api-key"]).toBe("k");
    const fail = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(anthropicSummarizer("k", "m", fail)({ project: "P", range: "week", items: [], epics: [] })).rejects.toThrow("401");
  });
});

describe("routes", () => {
  const { wn } = setup();
  const env = { port: 0, baseUrl: "http://x", dbPath: ":memory:", githubToken: "", githubClientId: "", githubClientSecret: "", sessionSecret: "s", devUser: "tk", production: false, voiceToken: null };
  const store = { allowedHandles: () => new Set(["tk"]) } as never;
  const app = createApp({ config: { hiveName: "h", studioName: "s", projects: [] }, env, store, voice: {} as never, whatsnew: wn });
  it("serves a project's and the studio's panel and rejects an unknown range or project", async () => {
    const r = await app.request("/api/projects/pf/whatsnew?range=week");
    expect(r.status).toBe(200);
    expect(((await r.json()) as { items: unknown[] }).items).toHaveLength(2);
    expect((await app.request("/api/projects/pf/whatsnew?range=decade")).status).toBe(400);
    expect((await app.request("/api/projects/zz/whatsnew")).status).toBe(404);
    const s = (await (await app.request("/api/studio/whatsnew?range=day")).json()) as { projects: { id: string }[] };
    expect(s.projects.map((p) => p.id)).toEqual(["pf"]);
  });
  it("is 404 when the hub has no What's new service", async () => {
    const bare = createApp({ config: { hiveName: "h", studioName: "s", projects: [] }, env, store, voice: {} as never });
    expect((await bare.request("/api/projects/pf/whatsnew")).status).toBe(404);
  });
});
