import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import type { GhIssue, GhMergedPull } from "../src/server/github.js";
import { LONG_TTL_MS, SHORT_TTL_MS, SUMMARY_RETRY_MS, WhatsNew, classify, anthropicSummarizer, cleanTitle, fallbackSummary, summaryPrompt, voiceSummarizer, type Summarizer } from "../src/server/whatsnew.js";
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

function setup(opts: { voice?: Summarizer | null; summarize?: (() => Promise<string[]>) | null; pulls?: GhMergedPull[]; closed?: GhIssue[] } = {}) {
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
    voice: opts.voice,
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
  it("never leaves the headline empty: with no model or voice, or when the call fails, it is built from the titles", async () => {
    const none = await setup({ summarize: null }).wn.project("pf", "week");
    expect(none!.summary).toEqual(["Thing 10", "PR 2", "PR 1"]);
    expect(none!.items).toHaveLength(2);
    const bad = setup({ summarize: async () => { throw new Error("boom"); } });
    const r = await bad.wn.project("pf", "week");
    expect(r!.summary).toEqual(["Thing 10", "PR 2", "PR 1"]);
    expect(r!.items).toHaveLength(2);
  });
  it("retries a failed model after 10 minutes, and keeps a model answer until the set changes", async () => {
    let n = 0;
    const flaky = setup({ summarize: async () => { if (++n === 1) throw new Error("boom"); return ["Real headline"]; } });
    expect((await flaky.wn.project("pf", "week"))!.summary).toEqual(["Thing 10", "PR 2", "PR 1"]);
    await flaky.wn.project("pf", "week");
    expect(n).toBe(1);
    flaky.advance(SUMMARY_RETRY_MS + 1);
    expect((await flaky.wn.project("pf", "week"))!.summary).toEqual(["Real headline"]);
    flaky.advance(SUMMARY_RETRY_MS + 1);
    await flaky.wn.project("pf", "week");
    expect(n).toBe(2);
  });
  it("two concurrent first requests share one model call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const { wn } = setup({ summarize: async () => { calls++; await gate; return ["One call"]; } });
    const both = Promise.all([wn.project("pf", "week"), wn.project("pf", "week")]);
    await new Promise((r) => setTimeout(r, 20));
    release();
    const [a, b] = await both;
    expect(calls).toBe(1);
    expect(a!.summary).toEqual(["One call"]);
    expect(b!.summary).toEqual(["One call"]);
  });
  it("asks a voice host when there is no key, and the key's call wins when there is one", async () => {
    const asked: string[] = [];
    const voice = voiceSummarizer({ summarize: async (tab, prompt, ms) => { asked.push(`${tab}:${ms}:${prompt.includes("PR 2")}`); return "- From the TM\n- Second"; } });
    const viaVoice = await setup({ summarize: null, voice }).wn.project("pf", "week");
    expect(viaVoice!.summary).toEqual(["From the TM", "Second"]);
    expect(asked).toEqual(["pf:60000:true"]);
    const withKey = await setup({ voice }).wn.project("pf", "week");
    expect(withKey!.summary).toEqual(["Big thing landed"]);
    expect(asked).toHaveLength(1);
  });
  it("falls through to the fallback when no voice host is connected, then asks again after the retry wait", async () => {
    let connected = false;
    const voice = voiceSummarizer({ summarize: async () => { if (!connected) throw new Error("no voice host connected"); return "- Host is back"; } });
    const s = setup({ summarize: null, voice });
    expect((await s.wn.project("pf", "week"))!.summary).toEqual(["Thing 10", "PR 2", "PR 1"]);
    connected = true;
    expect((await s.wn.project("pf", "week"))!.summary).toEqual(["Thing 10", "PR 2", "PR 1"]);
    s.advance(SUMMARY_RETRY_MS + 1);
    expect((await s.wn.project("pf", "week"))!.summary).toEqual(["Host is back"]);
  });
  it("lists merges even when the closed-issue read fails", async () => {
    const wn = new WhatsNew({
      github: { mergedPulls: async () => [pull(1, 1)], closedIssues: async () => { throw new Error("403"); } },
      projects: () => [{ id: "pf", name: "P", repo: "o/pf" }],
      now: () => NOW,
    });
    expect((await wn.project("pf", "week"))!.items).toHaveLength(1);
  });
  describe("studio recap", () => {
    function studioSetup(opts: { summarize?: Summarizer | null; bad?: boolean } = {}) {
      const asked: Parameters<Summarizer>[0][] = [];
      let extra = false;
      let t = NOW;
      const wn = new WhatsNew({
        github: {
          mergedPulls: async (repo) => {
            if (repo === "o/bad") throw new Error("down");
            if (repo === "o/a") return [pull(1, 1, { title: "feat: Alpha thing (#1)" }), ...(extra ? [pull(9, 0.1)] : [])];
            return [pull(2, 1, { title: "Beta thing" }), pull(3, 2, { body: "Closes #10" })];
          },
          closedIssues: async (repo) => (repo === "o/b" ? [issue(10, ["epic"])] : []),
        },
        projects: () => [{ id: "a", name: "A", repo: "o/a" }, { id: "b", name: "B", repo: "o/b" }, ...(opts.bad ? [{ id: "x", name: "X", repo: "o/bad" }] : [])],
        summarize: opts.summarize === undefined ? async (i) => (asked.push(i), ["One recap"]) : opts.summarize,
        now: () => t,
      });
      return { wn, asked, addMerge: () => ((extra = true), (t += SHORT_TTL_MS + 1000)) };
    }
    it("returns one combined recap and no per-merge lists, asking the model once with project names", async () => {
      const { wn, asked } = studioSetup();
      const s = await wn.studio("week");
      expect(s.summary).toEqual(["One recap"]);
      expect(s.merged).toBe(3);
      expect(s.projects).toEqual([{ id: "a", name: "A", merged: 1, error: null }, { id: "b", name: "B", merged: 2, error: null }]);
      expect(JSON.stringify(s)).not.toContain("Alpha thing");
      expect(asked).toHaveLength(1);
      expect(asked[0]!.studio).toBe(true);
      expect(asked[0]!.items.map((i) => i.title).sort()).toEqual(["[A] feat: Alpha thing (#1)", "[B] Beta thing", "[B] PR 3"].sort());
      expect(asked[0]!.epics).toEqual(["[B] Thing 10"]);
      expect(summaryPrompt(asked[0]!)).toContain("every project");
    });
    it("re-asks the model only when the combined merge set changes, and a project's own summary is a separate cache entry", async () => {
      const { wn, asked, addMerge } = studioSetup();
      await wn.studio("week");
      await wn.studio("week");
      expect(asked).toHaveLength(1);
      await wn.studio("month");
      expect(asked).toHaveLength(2);
      await wn.project("a", "week"); // does not touch the studio entry
      expect(asked).toHaveLength(3);
      await wn.studio("week");
      expect(asked).toHaveLength(3);
      addMerge(); // a new merge in A, after the 5-minute read cache expired
      expect((await wn.studio("week")).merged).toBe(4);
      expect(asked).toHaveLength(4);
    });
    it("falls back to one short line per project with its top change when no model answers", async () => {
      const s = await studioSetup({ summarize: null }).wn.studio("week");
      expect(s.summary).toEqual(["A: Alpha thing", "B: Thing 10 (and 2 more)"]);
    });
    it("isolates one project's failure: it is listed with its error and left out of the recap", async () => {
      const s = await studioSetup({ bad: true }).wn.studio("week");
      expect(s.projects.map((p) => [p.id, p.merged, p.error])).toEqual([["a", 1, null], ["b", 2, null], ["x", 0, "down"]]);
      expect(s.summary).toEqual(["One recap"]);
    });
    it("has no recap when nothing merged anywhere", async () => {
      const wn = new WhatsNew({ github: { mergedPulls: async () => [], closedIssues: async () => [] }, projects: () => [{ id: "a", name: "A", repo: "o/a" }], summarize: async () => ["x"], now: () => NOW });
      expect(await wn.studio("week")).toEqual({ range: "week", summary: null, merged: 0, projects: [{ id: "a", name: "A", merged: 0, error: null }] });
    });
  });
});

describe("fallback headline", () => {
  it("cleans conventional-commit prefixes and trailing PR numbers", () => {
    expect(cleanTitle("feat(hub): What's new panel with ranges (#178)")).toBe("What's new panel with ranges");
    expect(cleanTitle("fix!: save no longer corrupts (#3) (#4)")).toBe("Save no longer corrupts");
    expect(cleanTitle("Plain title")).toBe("Plain title");
    expect(cleanTitle("feat:")).toBe("feat:");
  });
  it("lists epics, then monumental merges, then the newest routine ones, at most 5, no duplicates", () => {
    const items = [
      { title: "chore: old routine", mergedAt: 1, monumental: null },
      { title: "feat(game): Overworld map (#9)", mergedAt: 2, monumental: "closed epic #1" },
      { title: "fix: newest routine", mergedAt: 90, monumental: null },
      { title: "docs: grill decisions r12", mergedAt: 3, monumental: "hive rules or grill decisions" },
      { title: "feat: second routine", mergedAt: 80, monumental: null },
      { title: "feat: third routine", mergedAt: 70, monumental: null },
    ];
    expect(fallbackSummary(items, [{ title: "Overworld map" }])).toEqual(["Overworld map", "Grill decisions r12", "Newest routine", "Second routine", "Third routine"]);
    expect(fallbackSummary([], [])).toEqual([]);
  });
});

describe("anthropicSummarizer", () => {
  it("turns bullets into lines and throws on an error status", async () => {
    let sent: { headers: Record<string, string>; body: string } | null = null;
    const ok = (async (_u: unknown, init: { headers: Record<string, string>; body: string }) => {
      sent = init;
      return new Response(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "- Map is playable\n- Chat is faster\n" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await anthropicSummarizer("k", "m", ok)({ projectId: "p", project: "P", range: "week", items: [{ title: "t", body: "b" }], epics: [] });
    expect(out).toEqual(["Map is playable", "Chat is faster"]);
    expect(sent!.headers["x-api-key"]).toBe("k");
    const fail = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(anthropicSummarizer("k", "m", fail)({ projectId: "p", project: "P", range: "week", items: [], epics: [] })).rejects.toThrow("401");
  });
  it("throws on a reply cut off at max_tokens or declined, so a chopped bullet is never cached", async () => {
    for (const stop of ["max_tokens", "refusal"]) {
      const cut = (async () => new Response(JSON.stringify({ stop_reason: stop, content: [{ type: "text", text: "- Map is pla" }] }), { status: 200 })) as unknown as typeof fetch;
      await expect(anthropicSummarizer("k", "m", cut)({ projectId: "p", project: "P", range: "week", items: [], epics: [] })).rejects.toThrow(stop);
    }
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
    const s = (await (await app.request("/api/studio/whatsnew?range=day")).json()) as { projects: { id: string }[]; summary: string[] | null };
    expect(s.projects.map((p) => p.id)).toEqual(["pf"]);
    expect(s.summary).toEqual(["Big thing landed"]);
  });
  it("is 404 when the hub has no What's new service", async () => {
    const bare = createApp({ config: { hiveName: "h", studioName: "s", projects: [] }, env, store, voice: {} as never });
    expect((await bare.request("/api/projects/pf/whatsnew")).status).toBe(404);
  });
});
