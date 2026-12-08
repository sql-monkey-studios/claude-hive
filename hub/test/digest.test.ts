// The daily digest (issue #384): what is waiting on people, from the hub's view, posted once a day at the digest hour (ET)
// into the site's chat.
import { describe, expect, it } from "vitest";
import { DIGEST_LIST, DailyDigest, buildDigest, digestProject, etDayHour, type DigestHive, type DigestProject } from "../src/server/digest.js";
import { parseSettings } from "../src/server/parse.js";
import type { DecisionItem, Merge, PullRequest } from "../src/shared/types.js";

// 2026-12-07 09:00 EST (New York is UTC-5 in December): the digest hour
const NINE_ET = Date.UTC(2026, 11, 7, 14, 0, 0) / 1000;
const QUIET_HIVE: DigestHive = { fires: [], failing: [], silent: [], noTriagemaster: false, configError: null };
const EMPTY: DigestProject = { name: "ttt", questions: [], suggestions: [], blocked: [], merged: [] };

describe("etDayHour", () => {
  it("reads the New York day and hour, through EST and EDT", () => {
    expect(etDayHour(NINE_ET)).toEqual({ day: "2026-12-07", hour: 9 });
    // July is EDT (UTC-4): 13:30Z is 9:30 ET
    expect(etDayHour(Date.UTC(2026, 6, 1, 13, 30) / 1000)).toEqual({ day: "2026-07-01", hour: 9 });
  });

  it("rolls the day at New York midnight, not UTC midnight", () => {
    // 04:59:59Z on Dec 8 is 23:59:59 ET on Dec 7; 05:00Z is 00:00 ET on Dec 8
    expect(etDayHour(Date.UTC(2026, 11, 8, 4, 59, 59) / 1000)).toEqual({ day: "2026-12-07", hour: 23 });
    expect(etDayHour(Date.UTC(2026, 11, 8, 5, 0, 0) / 1000)).toEqual({ day: "2026-12-08", hour: 0 });
  });
});

describe("digestProject", () => {
  const now = NINE_ET;
  const pr = (number: number, state: PullRequest["state"]): PullRequest => ({ number, title: `PR ${number}`, url: "", author: null, state, draft: false, issues: [] });
  const merge = (number: number, mergedAt: number): Merge => ({ number, title: `merged ${number}`, url: "", author: null, mergedAt });
  const item = (kind: DecisionItem["kind"], number: number, title: string): DecisionItem => ({
    kind,
    number,
    title,
    url: "",
    author: null,
    channel: kind === "suggestion" ? "bugs" : null,
    quote: "",
    discordId: null,
    labels: [],
  });

  it("takes the questions and suggestions, blocked PRs and the last day's merges", () => {
    const out = digestProject(
      {
        name: "ttt",
        decisions: [item("question", 30, "Needs a human"), item("suggestion", 40, "Crash on load")],
        prs: [pr(11, "review blocked"), pr(12, "awaiting review"), pr(13, "review passed")],
        merges: [merge(20, now - 3600), merge(21, now - 2 * 86400)],
      },
      now,
    );
    expect(out).toEqual({
      name: "ttt",
      questions: [{ ref: "#30", title: "Needs a human" }],
      suggestions: [{ ref: "#40", title: "Crash on load" }],
      blocked: [{ ref: "#11", title: "PR 11" }],
      merged: [{ ref: "#20", title: "merged 20" }],
    });
  });

  it("counts nothing when nothing waits", () => {
    expect(digestProject({ name: "ttt", decisions: [], prs: [], merges: [] }, now)).toEqual(EMPTY);
  });
});

describe("buildDigest", () => {
  it("says so when nothing waits, and still lists what merged", () => {
    const text = buildDigest(NINE_ET, [{ ...EMPTY, merged: [{ ref: "#20", title: "Fix the map" }] }], QUIET_HIVE);
    expect(text).toBe(["Daily digest, 9:00 AM ET: what is waiting on people.", "Nothing is waiting on people.", "Merged in the last 24 hours (1):", "- ttt #20: Fix the map"].join("\n"));
  });

  it("lists every waiting section with its count, project and reference", () => {
    const projects: DigestProject[] = [
      { ...EMPTY, name: "ttt", suggestions: [{ ref: "#40", title: "Crash on load" }], blocked: [{ ref: "#11", title: "PR 11" }] },
      { ...EMPTY, name: "bbq", questions: [{ ref: "#7", title: "Rotate the key" }] },
    ];
    const hive: DigestHive = {
      fires: [{ from: "tk", text: "disk full" }],
      failing: [{ machine: "tk-mac", check: "tests main", status: "red", detail: "3 failing" }],
      silent: [{ machine: "sam-win", signedIn: "sam" }],
      noTriagemaster: true,
      configError: "404 hive/projects.json",
    };
    expect(buildDigest(NINE_ET, projects, hive).split("\n")).toEqual([
      "Daily digest, 9:00 AM ET: what is waiting on people.",
      "ready-for-human issues (1):",
      "- bbq #7: Rotate the key",
      "Suggestions waiting for a yes or no (1):",
      "- ttt #40: Crash on load",
      "PRs blocked in review (1):",
      "- ttt #11: PR 11",
      "FIREs open (1):",
      "- tk: disk full",
      "Failing checks (1):",
      "- tk-mac tests main is red: 3 failing",
      "Silent machines (1):",
      "- sam-win (sam) is silent",
      "Triagemaster (1):",
      "- no triagemaster is alive",
      "Config repo (1):",
      "- cannot be read: 404 hive/projects.json",
    ]);
  });

  it("lists at most DIGEST_LIST items a section and counts the rest", () => {
    const blocked = Array.from({ length: DIGEST_LIST + 2 }, (_, i) => ({ ref: `#${i + 1}`, title: `PR ${i + 1}` }));
    const lines = buildDigest(NINE_ET, [{ ...EMPTY, blocked }], QUIET_HIVE).split("\n");
    expect(lines[1]).toBe(`PRs blocked in review (${DIGEST_LIST + 2}):`);
    expect(lines.filter((l) => l.startsWith("- ttt #"))).toHaveLength(DIGEST_LIST);
    expect(lines.at(-1)).toBe("- and 2 more");
  });

  it("keeps each item to one line", () => {
    const long = `${"word ".repeat(60)}\nand a second line`;
    const text = buildDigest(NINE_ET, [{ ...EMPTY, suggestions: [{ ref: "#1", title: long }] }], QUIET_HIVE);
    const line = text.split("\n").find((l) => l.startsWith("- ttt #1"))!;
    expect(line.length).toBeLessThanOrEqual(180);
    expect(line.endsWith("…")).toBe(true);
  });
});

describe("DailyDigest", () => {
  const input = { projects: [{ ...EMPTY, questions: [{ ref: "#7", title: "Rotate the key" }] }], hive: QUIET_HIVE };
  const make = (over: { now?: number; hour?: number; has?: (id: string) => boolean; input?: () => typeof input | null }) => {
    const posted: { id: string; text: string }[] = [];
    const d = new DailyDigest({
      hour: () => over.hour ?? 9,
      input: () => (over.input ? over.input() : input),
      has: over.has ?? (() => false),
      post: (m) => posted.push(m),
      now: () => (over.now ?? NINE_ET) * 1000,
    });
    return { d, posted };
  };

  it("posts nothing before the digest hour", () => {
    const { d, posted } = make({ now: NINE_ET - 60 });
    expect(d.check()).toBeNull();
    expect(posted).toEqual([]);
  });

  it("posts the day's digest once the hour is reached, with the day as its id", () => {
    const { d, posted } = make({});
    expect(d.check()).toBe("digest-2026-12-07");
    expect(posted).toHaveLength(1);
    expect(posted[0]!.id).toBe("digest-2026-12-07");
    expect(posted[0]!.text).toContain("ready-for-human issues (1):");
  });

  it("does not post a day's digest twice", () => {
    const { d, posted } = make({ has: (id) => id === "digest-2026-12-07" });
    expect(d.check()).toBeNull();
    expect(posted).toEqual([]);
  });

  it("waits while the site's hive is not read, and posts at the next check", () => {
    let ready = false;
    const { d, posted } = make({ input: () => (ready ? input : null) });
    expect(d.check()).toBeNull();
    ready = true;
    expect(d.check()).toBe("digest-2026-12-07");
    expect(posted).toHaveLength(1);
  });

  it("honours a later digest hour the owner sets", () => {
    const { d, posted } = make({ hour: 15 });
    expect(d.check()).toBeNull();
    expect(posted).toEqual([]);
  });
});

describe("digest_hour setting", () => {
  it("reads a whole hour from 0 to 23 and refuses anything outside it", () => {
    expect(parseSettings("digest_hour=7")).toEqual({ digestHour: 7 });
    expect(parseSettings("digest_hour=24")).toEqual({});
  });
});
