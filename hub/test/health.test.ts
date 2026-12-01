import { describe, expect, it } from "vitest";
import { parseUsage } from "../src/server/parse.js";
import { BACKOFF_AMBER_SEC, CODE_RED_SEC, BACKOFF_RED_SEC, MERGE_STUCK_SEC, NO_EPISODE, RED_CLEAR_SEC, RED_PING_AFTER_SEC, nextEpisode, rollup, type HealthFacts, type HealthProject } from "../src/shared/health.js";

const NOW = Date.parse("2026-11-29T20:00:00Z") / 1000;
const iso = (e: number) => new Date(e * 1000).toISOString().replace(/\.\d+Z$/, "Z");
const beacon = (extra = "", ageSec = 60, used = "10% 20%") =>
  parseUsage(`${used} 2026-12-03T14:00:00Z r5=${iso(NOW + 7200)} agents=1 at=${iso(NOW - ageSec)} pace=ON_PACE ${extra}`);
const machine = (handle: string, extra = "", ageSec = 60, used?: string) => ({ handle, lastSeen: NOW - ageSec, usage: beacon(extra, ageSec, used) });
const project = (over: Partial<HealthProject> = {}): HealthProject => ({
  id: "g", name: "Game", tm: { holder: "ann", reason: "leased" }, fires: [], prs: [], stalls: [], ...over,
});
const facts = (over: Partial<HealthFacts> = {}): HealthFacts => ({ now: NOW, machines: [machine("ann"), machine("bob")], projects: [project()], ...over });
const keys = (f: HealthFacts) => rollup(f).reasons.map((r) => r.key);

describe("rollup: green", () => {
  it("is green and silent when everything is fine", () => {
    expect(rollup(facts())).toEqual({ level: "green", line: null, reasons: [] });
  });
  it("ignores an old FIRE and a recently passed PR", () => {
    const p = project({
      fires: [{ id: "f", time: NOW - 7 * 3600, from: "ann", text: "old" }],
      prs: [{ number: 1, title: "t", state: "review passed", draft: false, updatedAt: NOW - 3600 }],
    });
    expect(rollup(facts({ projects: [p] })).level).toBe("green");
  });
});

describe("rollup: red", () => {
  it("a TM that is not alive is red; one that is merely quiet is amber", () => {
    for (const reason of ["soonest-free", "queue-head", "none"] as const) {
      expect(keys(facts({ projects: [project({ tm: { holder: null, reason } })] }))).toEqual(["tm-down:g"]);
    }
    const quiet = rollup(facts({ projects: [project({ tm: { holder: "ann", reason: "eligible" } })] }));
    expect([quiet.level, quiet.reasons[0].key]).toEqual(["amber", "tm-quiet:g"]);
    expect(rollup(facts({ projects: [project({ tm: { holder: "bob", reason: "takeover" } })] })).level).toBe("green");
  });
  it("a machine whose beacon is stale, or never heard, is red with the time it went quiet (ET)", () => {
    const r = rollup(facts({ machines: [machine("ann"), machine("bob", "", 80 * 60)] }));
    expect(r.level).toBe("red");
    expect(r.reasons[0]).toMatchObject({ key: "machine-down:bob" });
    expect(r.reasons[0].text).toMatch(/offline \(silent since 1:40 PM ET\)/);
    expect(keys(facts({ machines: [{ handle: "cy", lastSeen: null, usage: null }] }))).toEqual(["machine-down:cy"]);
  });
  it("the beacon's own hourly gap does not read as down: 70 minutes old is fine, 80 is not", () => {
    expect(rollup(facts({ machines: [machine("bob", "", 70 * 60)] })).level).toBe("green");
  });
  it("the live TM's old beacon is not called stale (it ticks before it beacons)", () => {
    expect(rollup(facts({ machines: [machine("ann", "", 3 * 3600)] })).level).toBe("green");
  });
  it("a FIRE in the last 6 hours is red", () => {
    const f = { id: "f1", time: NOW - 3600, from: "bob", text: "x".repeat(300) };
    const r = rollup(facts({ projects: [project({ fires: [f] })] }));
    expect(r.level).toBe("red");
    expect(r.reasons[0].text.length).toBeLessThan(130);
  });
  it("a review-passed, non-draft PR unmerged for 2h is red; a draft or a blocked one is not", () => {
    const pr = (state: string, draft: boolean, age: number) => ({ number: 7, title: "t", state, draft, updatedAt: NOW - age });
    const red = (p: ReturnType<typeof pr>) => keys(facts({ projects: [project({ prs: [p] })] }));
    expect(red(pr("review passed", false, MERGE_STUCK_SEC))).toEqual(["merge-stuck:g:7"]);
    expect(red(pr("review passed", false, MERGE_STUCK_SEC - 60))).toEqual([]);
    expect(red(pr("review passed", true, 9 * 3600))).toEqual([]);
    expect(red(pr("review blocked", false, 9 * 3600))).toEqual([]);
    expect(red({ ...pr("review passed", false, 0), updatedAt: null as unknown as number })).toEqual([]);
  });
  it("a crash-looping headless session (tmcrash=, issue #215) is amber, named", () => {
    const r = rollup(facts({ machines: [machine("ann", "tmcrash=3"), machine("bob")] }));
    expect([r.level, r.reasons.map((x) => x.key)]).toEqual(["amber", ["tm-crash:ann"]]);
    expect(keys(facts({ machines: [machine("ann"), machine("bob")] }))).toEqual([]);
  });
  it("a failed drill (hook for #181) is red", () => {
    const r = rollup(facts({ drills: [{ key: "2026-w48", text: "daemon did not come back" }] }));
    expect([r.level, r.reasons[0].text]).toEqual(["red", "recovery drill failed: daemon did not come back"]);
  });
});

describe("rollup: amber", () => {
  it("a throttled machine is amber and names thr_why, not the pace reason", () => {
    const r = rollup(facts({ machines: [machine("ann", "pace=UNKNOWN why=missing thr=1 thr_why=load=9/8cpu,heat=88C")] }));
    expect(r.level).toBe("amber");
    expect(r.reasons[0].text).toBe("ann's machine is throttled (load=9/8cpu, heat=88C)");
  });
  it("pace UNKNOWN is amber with its reason", () => {
    const u = parseUsage(`10% 20% 2026-12-03T14:00:00Z r5=${iso(NOW + 7200)} agents=1 at=${iso(NOW - 60)} pace=UNKNOWN why=no-data`);
    const r = rollup(facts({ machines: [{ handle: "bob", lastSeen: NOW - 60, usage: u }] }));
    expect([r.level, r.reasons[0].text]).toEqual(["amber", "bob: pace unknown (usage snapshot has no rate-limit data)"]);
  });
  it("quota at 90% or more before its reset is amber; after the reset it is not", () => {
    expect(keys(facts({ machines: [machine("bob", "", 60, "10% 93%")] }))).toEqual(["quota:bob:weekly"]);
    expect(keys(facts({ machines: [machine("bob", "", 60, "91% 20%")] }))).toEqual(["quota:bob:5h"]);
    expect(keys(facts({ machines: [machine("bob", "", 60, "89% 89%")] }))).toEqual([]);
    const spent = parseUsage(`99% 20% 2026-12-03T14:00:00Z r5=${iso(NOW - 60)} agents=1 at=${iso(NOW - 30)}`);
    expect(rollup(facts({ machines: [{ handle: "bob", lastSeen: NOW - 30, usage: spent }] })).level).toBe("green");
  });
  it("a stall the TM reported is amber, a daemon in backoff is amber", () => {
    expect(keys(facts({ projects: [project({ stalls: [{ handle: "bob", reason: "no tickets match" }] })] }))).toEqual(["stall:g:bob"]);
    expect(keys(facts({ backoff: [{ handle: "bob", daemon: "voice" }] }))).toEqual(["backoff:bob:voice"]);
  });
});

describe("rollup: worst wins, one line", () => {
  it("red beats amber; the line is the worst reason plus a count", () => {
    const r = rollup(facts({ machines: [machine("ann", "thr=1 thr_why=heat=90C"), machine("bob", "", 5 * 3600)] }));
    expect(r.level).toBe("red");
    expect(r.reasons.map((x) => x.level)).toEqual(["red", "amber"]);
    expect(r.line).toMatch(/^bob's machine is offline .* \(\+1 more\)$/);
  });
  it("scopes project reasons by name only when the light covers several projects", () => {
    const down = (id: string, name: string) => project({ id, name, tm: { holder: null, reason: "none" } });
    expect(rollup(facts({ projects: [down("a", "Alpha")] })).line).toBe("no triagemaster is alive");
    const r = rollup(facts({ projects: [down("a", "Alpha"), project({ id: "b", name: "Beta" })] }));
    expect(r.line).toBe("Alpha: no triagemaster is alive");
  });
});

describe("nextEpisode: one ping per red episode", () => {
  const run = (steps: [number, "green" | "amber" | "red"][]) => {
    let e = NO_EPISODE;
    const pings: number[] = [];
    for (const [t, level] of steps) {
      const n = nextEpisode(e, level, t);
      e = n.episode;
      if (n.ping) pings.push(t);
    }
    return pings;
  };
  const S = RED_PING_AFTER_SEC;
  it("never pings for amber or green", () => {
    expect(run([[0, "amber"], [S * 3, "amber"], [S * 4, "green"]])).toEqual([]);
  });
  it("does not ping a red the TM clears before the threshold", () => {
    expect(run([[0, "red"], [S - 60, "red"], [S, "green"], [S * 2, "green"]])).toEqual([]);
  });
  it("pings once when red lasts, then stays quiet however long it lasts", () => {
    expect(run([[0, "red"], [60, "red"], [S, "red"], [S + 60, "red"], [S * 5, "red"]])).toEqual([S]);
  });
  it("a flap through amber is the same episode: no second ping", () => {
    expect(run([[0, "red"], [S, "red"], [S + 60, "amber"], [S + 120, "red"], [S * 2, "red"]])).toEqual([S]);
  });
  it("a new red after the old one cleared for good is a new episode and pings again", () => {
    const t = S + 60;
    expect(run([[0, "red"], [S, "red"], [t, "green"], [t + RED_CLEAR_SEC, "green"], [t + RED_CLEAR_SEC + 100, "red"], [t + RED_CLEAR_SEC + 100 + S, "red"]])).toEqual([S, t + RED_CLEAR_SEC + 100 + S]);
  });
});

describe("rollup: crash-loop backoff (issue #219)", () => {
  const bo = (_h: string, ageSec: number) => `bo=automerge@${NOW - ageSec}`;
  it("a beacon carrying bo= for 3 min is amber 'backoff:<handle>:automerge'", () => {
    const f = facts({ machines: [machine("ann"), machine("bob", bo("bob", BACKOFF_AMBER_SEC))] });
    f.backoff = f.machines.flatMap((m) => (m.usage?.backoff ?? []).map((b) => ({ handle: m.handle, ...b })));
    const r = rollup(f);
    expect([r.level, r.reasons.map((x) => x.key)]).toEqual(["amber", ["backoff:bob:automerge"]]);
    expect(r.line).toContain("bob's automerge keeps crashing");
  });
  it("under the amber age it shows nothing; no age given is amber", () => {
    expect(rollup(facts({ backoff: [{ handle: "bob", daemon: "voice", since: NOW - (BACKOFF_AMBER_SEC - 1) }] })).level).toBe("green");
    expect(rollup(facts({ backoff: [{ handle: "bob", daemon: "voice" }] })).level).toBe("amber");
  });
  it("past the red threshold the one light is red", () => {
    const r = rollup(facts({ backoff: [{ handle: "bob", daemon: "voice", since: NOW - BACKOFF_RED_SEC }] }));
    expect([r.level, r.reasons[0].key]).toEqual(["red", "backoff:bob:voice"]);
  });
  it("an offline machine's old backoff is not reported on top of machine-down", () => {
    const f = facts({ machines: [machine("ann"), machine("bob", "", 7 * 3600)], backoff: [{ handle: "bob", daemon: "voice", since: NOW - 9000 }] });
    expect(keys(f)).toEqual(["machine-down:bob"]);
  });
});

describe("rollup: hive code version", () => {
  it("hand-edited hive files are red at once", () => {
    const r = rollup(facts({ code: [{ handle: "bob", state: "modified", version: "f172dce", since: NOW }] }));
    expect(r.level).toBe("red");
    expect(r.reasons[0].key).toBe("old-code:bob");
    expect(rollup(facts({ code: [{ handle: "bob", game: "Derelict", state: "modified", version: "f172dce", since: NOW }] })).reasons[0].text).toContain("bob's Derelict checkout");
    expect(r.reasons[0].text).toContain("hand-edited");
  });
  it("old or unreported code is amber while it is fresh, red once it lasts", () => {
    expect(rollup(facts({ code: [{ handle: "bob", state: "old", version: "abc1234", since: NOW - 60 }] })).level).toBe("amber");
    const red = rollup(facts({ code: [{ handle: "bob", state: "old", version: "abc1234", since: NOW - CODE_RED_SEC }] }));
    expect(red.level).toBe("red");
    expect(red.reasons[0].text).toContain("abc1234");
    expect(rollup(facts({ code: [{ handle: "bob", state: "unreported", version: null, since: NOW - CODE_RED_SEC }] })).reasons[0].text).toContain("too old to report");
    expect(rollup(facts({ code: [{ handle: "bob", state: "nomanifest", version: null, since: NOW - CODE_RED_SEC }] })).reasons[0].text).toContain("install.sh");
  });
  it("an offline machine is reported once, as down", () => {
    const f = facts({ machines: [machine("ann"), machine("bob", "", 7 * 3600)], code: [{ handle: "bob", game: "Game", state: "old", version: "abc1234", since: NOW - CODE_RED_SEC }] });
    expect(keys(f)).toEqual(["machine-down:bob"]);
  });
});

