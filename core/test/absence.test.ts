// Absent accounts (#458): who counts as absent, what the triagemaster's wake gate and the prompt say about them.
import { describe, expect, it } from "vitest";
import { absenceOf, absences, absenceWords, HANDOVER_GRACE_MS, REPORT_FRESH_MS, takeable } from "../src/absence.js";
import type { Live } from "../src/resolve.js";
import { absentHoursOf, DEFAULT_ABSENT_HOURS, overloadHoursOf, parseHiveSettings, type HiveConfig } from "../src/shared/config.js";
import { ok } from "../src/result.js";
import type { Issue, ProjectSnapshot, TrackerSnapshot } from "../src/tracker.js";
import { workFor } from "../src/wake.js";
import { buildPrompt } from "../src/session.js";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const H = 3600_000;
const REPO = "acme/game";
const iso = (ms: number) => new Date(ms).toISOString();
const acct = (paused = false) => ({ succession: 1, paused, maxWorkers: null, limits: {} });
const mk = (accounts: HiveConfig["accounts"], absentHours?: number): HiveConfig => ({
  id: "acme/acme-hive",
  settings: { name: "Acme", hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null, ...(absentHours === undefined ? {} : { absentHours }) },
  projects: [{ repo: REPO, paused: false, ticketMaker: "suggestions", mergeMethod: "merge", rules: {} }],
  accounts,
});
const liveAt = (at: Record<string, number>): Live => ({
  tm: { login: "tom", machineId: "m", since: 0 },
  receivedAt: NOW,
  usage: Object.fromEntries(Object.entries(at).map(([k, v]) => [k, { at: v, fiveHour: 1, weekly: 1 }])),
});

describe("absenceOf", () => {
  const hive = mk({ amy: acct(), bo: acct(true), cy: acct() });

  it("is silent after the default 16 h with no machine report, and not a minute before", () => {
    expect(DEFAULT_ABSENT_HOURS).toBe(16);
    expect(absenceOf(hive, liveAt({ amy: NOW - 16 * H + 60_000 }), "amy", NOW)).toBeNull();
    expect(absenceOf(hive, liveAt({ amy: NOW - 16 * H }), "amy", NOW)).toEqual({ kind: "silent", hours: 16 });
  });

  it("follows the hive's absentHours setting", () => {
    const h = mk({ amy: acct() }, 4);
    expect(absentHoursOf(h.settings)).toBe(4);
    expect(absenceOf(h, liveAt({ amy: NOW - 3 * H }), "amy", NOW)).toBeNull();
    expect(absenceOf(h, liveAt({ amy: NOW - 4 * H }), "amy", NOW)).toEqual({ kind: "silent", hours: 4 });
  });

  it("an account the hub has never had a report from is unknown, not absent", () => {
    expect(absenceOf(hive, liveAt({}), "amy", NOW)).toBeNull();
    expect(absenceOf(hive, null, "amy", NOW)).toBeNull();
  });

  it("a paused account is absent: reporting (it hands over itself) or not (nobody can)", () => {
    expect(absenceOf(hive, liveAt({ bo: NOW - 60_000 }), "bo", NOW)).toEqual({ kind: "paused", reporting: true });
    expect(absenceOf(hive, liveAt({ bo: NOW - REPORT_FRESH_MS }), "bo", NOW)).toEqual({ kind: "paused", reporting: false });
    expect(absenceOf(hive, liveAt({}), "bo", NOW)).toEqual({ kind: "paused", reporting: false });
  });

  it("absences lists only the absent accounts", () => {
    expect(Object.keys(absences(hive, liveAt({ amy: NOW - 1000, bo: NOW - 1000, cy: NOW - 30 * H }), NOW)).sort()).toEqual(["bo", "cy"]);
  });

  it("the triagemaster takes a reporting paused account's ticket only after the hand-over pass is over", () => {
    const a = { kind: "paused", reporting: true } as const;
    expect(takeable(a, iso(NOW - HANDOVER_GRACE_MS + 60_000), NOW)).toBe(false);
    expect(takeable(a, iso(NOW - HANDOVER_GRACE_MS), NOW)).toBe(true);
    expect(takeable({ kind: "paused", reporting: false }, iso(NOW), NOW)).toBe(true);
    expect(takeable({ kind: "silent", hours: 20 }, iso(NOW), NOW)).toBe(true);
  });
});

describe("hive.json absentHours", () => {
  const base = { name: "A", hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false };
  it("round-trips, and is left out when the file has none", () => {
    expect(parseHiveSettings({ ...base, absentHours: 8 })).toMatchObject({ ok: true, value: { absentHours: 8 } });
    const r = parseHiveSettings(base);
    expect(r.ok && "absentHours" in r.value).toBe(false);
  });
  it("refuses anything but a number of hours from 1 to 168", () => {
    for (const bad of [0, -1, 169, "16", null, NaN]) expect(parseHiveSettings({ ...base, absentHours: bad }).ok).toBe(false);
  });
});

describe("the triagemaster's wake gate", () => {
  const issue = (o: Partial<Issue> & { number: number }): Issue => ({ title: "t", labels: ["ready-for-agent"], assignees: [], createdAt: iso(NOW - 48 * H), updatedAt: iso(NOW - 24 * H), ...o });
  const snap = (issues: Issue[]): TrackerSnapshot => ({
    hive: "acme/acme-hive",
    fetchedAt: NOW - 30_000,
    projects: { [REPO]: ok<ProjectSnapshot>({ repo: REPO, defaultBranch: "main", mainState: "SUCCESS", mainSha: "x", prs: [], issues }) },
  });
  const hive = mk({ tom: acct(), amy: acct(), bo: acct(true) });
  const run = (issues: Issue[], lastKeys: string[] | null = []) =>
    workFor({ login: "tom", role: "triagemaster", hive, tracker: snap(issues), pace: null, last: { endedAt: NOW - 60_000, clean: true, keys: lastKeys }, now: NOW, absence: absences(hive, liveAt({ tom: NOW - 1000, amy: NOW - 20 * H, bo: NOW - 1000 }), NOW) });

  it("wakes to take a ticket held by an account absent for the threshold, started or not", () => {
    const w = run([issue({ number: 5, assignees: ["amy"], updatedAt: iso(NOW - 60_000) })]);
    expect(w).toMatchObject({ work: true, keys: [`absent:${REPO}#5:amy`] });
    expect(w.why).toContain("absent");
  });

  it("leaves an account that is not absent alone", () => {
    const w = run([issue({ number: 5, assignees: ["tom"] })]);
    expect(w.keys).not.toContain(`absent:${REPO}#5:tom`);
  });

  it("waits out a reporting paused account's hand-over pass, then takes what it left", () => {
    expect(run([issue({ number: 6, assignees: ["bo"], updatedAt: iso(NOW - 30 * 60_000) })]).keys).toEqual([]);
    expect(run([issue({ number: 6, assignees: ["bo"], updatedAt: iso(NOW - 3 * H) })]).keys).toEqual([`absent:${REPO}#6:bo`]);
  });

  it("an epic or a human decision held by anyone is to be unassigned", () => {
    const w = run([issue({ number: 7, labels: ["epic"], assignees: ["amy"] }), issue({ number: 8, labels: ["ready-for-human"], assignees: ["tom"] })]);
    expect(w.keys.sort()).toEqual([`unassign:${REPO}#7`, `unassign:${REPO}#8`]);
    expect(w.work).toBe(true);
  });

  it("a developer is not woken by another account's absence", () => {
    const w = workFor({ login: "amy2", role: "developer", hive, tracker: snap([issue({ number: 5, assignees: ["amy"] })]), pace: null, last: null, now: NOW, absence: { amy: { kind: "silent", hours: 20 } } });
    expect(w.keys).toEqual([]);
  });
});

describe("the prompt's account list", () => {
  const hive = mk({ tom: acct(), amy: acct(), bo: acct(true) });
  const live = liveAt({ tom: NOW - 1000, amy: NOW - 20 * H, bo: NOW - 1000 });
  const text = (over = {}) => buildPrompt({ login: "tom", hive, live, doneCmd: "d", rules: "# R", now: NOW, ...over });

  it("says who is absent and what the triagemaster does about it", () => {
    const p = text();
    expect(p).toContain("- amy: absent (no machine report for 20 h: the triagemaster takes its tickets; assign it nothing)");
    expect(p).toContain("- bo: paused (assign nothing; it hands over its own tickets first");
    expect(p).toContain("- tom: max workers");
  });

  it("the fingerprint form carries no hour count, so the hours moving never ends a pass", () => {
    const a = text({ forFingerprint: true });
    const b = buildPrompt({ login: "tom", hive, live: liveAt({ tom: NOW - 1000, amy: NOW - 21 * H, bo: NOW - 1000 }), doneCmd: "d", rules: "# R", now: NOW, forFingerprint: true });
    expect(a).toEqual(b);
    expect(absenceWords({ kind: "silent", hours: 20 }, hive, true)).toContain("16+ h");
  });

  it("a hand-over pass says so and tells the account to unassign and release each ticket", () => {
    const p = buildPrompt({ login: "bo", hive, live, doneCmd: "d", msgCmd: "hive msg", rules: "# R", now: NOW, handover: true });
    expect(p).toContain("Your role this pass: hand-over");
    expect(p).toContain("HAND-OVER");
    expect(p).toContain("--remove-assignee bo");
    expect(p).toContain('send RELEASE "#<n>"');
    expect(p).toContain("where it got to");
  });
});

describe("hive.json overloadHours (#605)", () => {
  const base = { name: "Acme", hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false };
  it("is optional, whole hours from 1 to 48", () => {
    expect(overloadHoursOf({})).toBe(4);
    expect(parseHiveSettings({ ...base, overloadHours: 8 })).toMatchObject({ ok: true, value: { overloadHours: 8 } });
    for (const bad of [0, 49, 1.5, "4", null]) expect(parseHiveSettings({ ...base, overloadHours: bad }).ok).toBe(false);
  });
});
