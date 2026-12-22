import { describe, expect, it } from "vitest";
import { autoUpgradeTick, compareRelease, cutRelease, LAST_WITHOUT_TRIAL, newestRelease, nextRelease, rolloutStep, type AutoUpgradeDeps, type ReleaseSource, type RolloutCheck, type RolloutMachine } from "../src/server/hives/autoupgrade.js";
import type { ReleaseTrial } from "../src/shared/core/config.js";

describe("auto-upgrade (#521)", () => {
  it("orders release tags by semver, prerelease parts numerically", () => {
    expect(compareRelease("v2.0.0-alpha.15", "v2.0.0-alpha.14")).toBeGreaterThan(0);
    expect(compareRelease("v2.0.0-alpha.9", "v2.0.0-alpha.10")).toBeLessThan(0);
    expect(compareRelease("v2.0.0", "v2.0.0-alpha.15")).toBeGreaterThan(0);
    expect(compareRelease("v2.0.1", "v2.0.0")).toBeGreaterThan(0);
    expect(compareRelease("v2.1.0-alpha.1", "v2.0.9")).toBeGreaterThan(0);
    expect(compareRelease("v2.0.0-beta.1", "v2.0.0-alpha.20")).toBeGreaterThan(0);
    expect(compareRelease("v2.0.0-alpha.14", "v2.0.0-alpha.14")).toBe(0);
  });

  it("picks the newest release tag and ignores other tags", () => {
    expect(newestRelease(["v2.0.0-alpha.9", "v2.0.0-alpha.15", "v2.0.0-alpha.14", "latest", "hub-2026-12-01", "v1.9.0"])).toBe("v2.0.0-alpha.15");
    expect(newestRelease(["latest"])).toBeNull();
  });

  it("names the next tag by its last number", () => {
    expect(nextRelease("v2.0.0-alpha.20")).toBe("v2.0.0-alpha.21");
    expect(nextRelease("v2.0.9")).toBe("v2.0.10");
  });
});

const MIN = 60_000;
const NOW = 1_800_000_000_000;
const OLD = "v2.0.0-alpha.21";
const NEW = "v2.0.0-alpha.22";
const mac = (machineId: string, o: Partial<RolloutMachine> = {}): RolloutMachine => ({ machineId, login: `login-${machineId}`, release: OLD, reportedAt: NOW, fresh: true, shared: false, ...o });
const check = (machineId: string, o: Partial<RolloutCheck> = {}): RolloutCheck => ({ machineId, id: "D06", scope: "machine", status: "FAIL", detail: "boom", since: NOW - 40 * MIN, ...o });
const trial = (o: Partial<ReleaseTrial> = {}): ReleaseTrial => ({ release: NEW, machineId: "b", since: NOW - 60 * MIN, runningSince: NOW - 31 * MIN, ...o });
const on = (t?: ReleaseTrial) => ({ release: OLD, autoUpgrade: true, ...(t ? { trial: t } : {}) });
const moved = [mac("a"), mac("b", { release: NEW })];

describe("one machine tries a release first (#593)", () => {
  it("names a reporting machine that is not the triagemaster's and serves no other hive; the pin stays", () => {
    const ms = [mac("a"), mac("asleep", { fresh: false }), mac("dev", { release: "dev@abc" }), mac("two", { shared: true }), mac("z")];
    expect(rolloutStep(on(), NEW, ms, [], "a", NOW)?.change).toEqual({ trial: { release: NEW, machineId: "z", since: NOW } });
    expect(rolloutStep(on(), NEW, [mac("a")], [], "a", NOW)?.change?.trial?.machineId).toBe("a");
    expect(rolloutStep(on(), NEW, [mac("a", { fresh: false })], [], null, NOW)).toBeNull();
  });

  it("does nothing with auto-upgrade off, or when the pin is the newest or newer", () => {
    expect(rolloutStep({ release: OLD, autoUpgrade: false }, NEW, moved, [], null, NOW)).toBeNull();
    expect(rolloutStep(on(), OLD, moved, [], null, NOW)).toBeNull();
    expect(rolloutStep(on(), "v2.0.0-alpha.9", moved, [], null, NOW)).toBeNull();
    expect(rolloutStep(on(), null, moved, [], null, NOW)).toBeNull();
  });

  it("moves the pin at once from a release that does not know a trial, or when every machine serves another hive", () => {
    expect(rolloutStep({ release: LAST_WITHOUT_TRIAL, autoUpgrade: true }, OLD, [mac("a")], [], null, NOW)?.change).toEqual({ release: OLD, trial: null });
    expect(rolloutStep(on(), NEW, [mac("a", { shared: true })], [], null, NOW)?.change).toEqual({ release: NEW, trial: null });
  });

  it("starts the healthy clock when the machine first reports the release, and moves the pin when it ends", () => {
    expect(rolloutStep(on(trial({ runningSince: undefined })), NEW, moved, [], null, NOW)?.change?.trial?.runningSince).toBe(NOW);
    expect(rolloutStep(on(trial({ runningSince: NOW - 29 * MIN })), NEW, moved, [], null, NOW)).toBeNull();
    expect(rolloutStep(on(trial()), NEW, moved, [], null, NOW)).toMatchObject({ change: { release: NEW, trial: null }, fire: null });
    expect(rolloutStep({ ...on(trial()), rollout: { healthyMinutes: 60 } }, NEW, moved, [], null, NOW)).toBeNull();
  });

  it("stops, with a FIRE, when a check keeps failing on that machine; the pin never moves", () => {
    const s = rolloutStep(on(trial()), NEW, moved, [check("b", { since: NOW - 31 * MIN })], null, NOW)!;
    expect(s.change).toEqual({ trial: { ...trial(), stopped: "D06 machine has failed there for 31 min: boom" } });
    expect(s.fire).toContain("The other machines stay on v2.0.0-alpha.21");
  });

  it("a check that just broke, or is UNKNOWN, holds the pin back without stopping until the limit", () => {
    expect(rolloutStep(on(trial()), NEW, moved, [check("b", { since: NOW - 5 * MIN })], null, NOW)).toBeNull();
    const unknown = [check("b", { status: "UNKNOWN" })];
    expect(rolloutStep(on(trial()), NEW, moved, unknown, null, NOW)).toBeNull();
    expect(rolloutStep(on(trial({ since: NOW - 240 * MIN })), NEW, moved, unknown, null, NOW)?.change?.trial?.stopped).toContain("UNKNOWN");
  });

  it("ignores what is not the release's doing: broken before, broken elsewhere too, a busy machine, a passing check", () => {
    const cs = [
      check("b", { id: "A07", since: NOW - 500 * MIN }),
      check("b", { id: "P01", scope: "project:x" }), check("a", { id: "P01", scope: "project:x" }),
      check("b", { id: "M07" }),
      check("b", { id: "M02", status: "PASS" }),
      check("a", { id: "M04" }),
    ];
    expect(rolloutStep(on(trial()), NEW, moved, cs, null, NOW)?.change).toEqual({ release: NEW, trial: null });
  });

  it("stops when the machine never gets there, and waits before the limit", () => {
    const t = trial({ runningSince: undefined });
    expect(rolloutStep(on(t), NEW, [mac("a"), mac("b")], [], null, NOW)).toBeNull();
    expect(rolloutStep(on({ ...t, since: NOW - 240 * MIN }), NEW, [mac("a"), mac("b")], [], null, NOW)?.change?.trial?.stopped).toBe("login-b's machine still runs v2.0.0-alpha.21 after 4 h");
  });

  it("a silent machine is a FIRE once, moves nobody, and starts over when it is back", () => {
    const late = trial({ since: NOW - 240 * MIN });
    const gone = [mac("a"), mac("b", { release: NEW, fresh: false })];
    expect(rolloutStep(on(trial()), NEW, gone, [], null, NOW)).toBeNull();
    const s = rolloutStep(on(late), NEW, gone, [], null, NOW)!;
    expect(s.change).toEqual({ trial: { ...late, silent: true } });
    expect(s.fire).toContain("has not been heard from");
    expect(rolloutStep(on({ ...late, silent: true }), NEW, gone, [], null, NOW)).toBeNull();
    expect(rolloutStep(on({ ...late, silent: true }), NEW, moved, [], null, NOW)).toMatchObject({ change: { trial: { release: NEW, machineId: "b", since: NOW } }, fire: null });
  });

  it("a stopped release is not tried again; the next one is, and clears the FIRE", () => {
    const t = trial({ stopped: "why" });
    expect(rolloutStep(on(t), NEW, moved, [], null, NOW)).toBeNull();
    expect(rolloutStep(on(t), "v2.0.0-alpha.23", moved, [], null, NOW)).toMatchObject({ change: { trial: { release: "v2.0.0-alpha.23" } }, fire: null });
  });

  it("a report from before the healthy time ended does not move the pin: the release may have killed the machine", () => {
    const t = trial({ runningSince: NOW - 200 * MIN });
    expect(rolloutStep(on(t), NEW, [mac("b", { release: NEW, reportedAt: t.runningSince! + 2 * MIN })], [], null, NOW)).toBeNull();
  });

  it("a trial that starts over still counts what the release broke the first time", () => {
    const first = trial({ since: NOW - 300 * MIN, runningSince: NOW - 290 * MIN, silent: true });
    const again = rolloutStep(on(first), NEW, moved, [], null, NOW - 40 * MIN)!.change!.trial!;
    expect(again).toMatchObject({ since: NOW - 40 * MIN, baseline: first.since });
    const cs = [check("b", { since: NOW - 280 * MIN })];
    expect(rolloutStep(on({ ...again, runningSince: NOW - 35 * MIN }), NEW, moved, cs, null, NOW)?.change?.trial?.stopped).toContain("D06");
  });

  it("a machine that stopped reporting excuses nothing", () => {
    const cs = [check("b", { since: NOW - 31 * MIN }), check("a", { since: NOW - 9000 * MIN })];
    expect(rolloutStep(on(trial()), NEW, [mac("a", { fresh: false }), moved[1]!], cs, null, NOW)?.change?.trial?.stopped).toContain("D06");
    expect(rolloutStep(on(trial()), NEW, moved, cs, null, NOW)?.change).toEqual({ release: NEW, trial: null });
  });

  it("prefers a machine on the pin, then not the one the last release stopped on, then not the triagemaster's", () => {
    const next = "v2.0.0-alpha.23";
    const pick = (ms: RolloutMachine[], tm: string | null, last = "b") => rolloutStep(on(trial({ machineId: last, stopped: "why" })), next, ms, [], tm, NOW)!.change!.trial!;
    expect(pick([mac("a", { release: "v2.0.0-alpha.9" }), mac("b"), mac("c")], "c").machineId).toBe("c");
    expect(pick([mac("a", { release: "v2.0.0-alpha.9" }), mac("b")], null).machineId).toBe("b");
    // still on the release that broke it: its failing check stays counted
    expect(pick([mac("b", { release: NEW })], null)).toMatchObject({ machineId: "b", baseline: NOW - 60 * MIN });
  });

  it("a check that only just recovered holds the pin back", () => {
    expect(rolloutStep(on(trial()), NEW, moved, [check("b", { status: "PASS", since: NOW - 4 * MIN })], null, NOW)).toBeNull();
  });

  it("switching auto-upgrade off ends the trial", () => {
    expect(rolloutStep({ ...on(trial()), autoUpgrade: false }, NEW, moved, [], null, NOW)).toMatchObject({ change: { trial: null }, fire: null });
  });

  it("finishes a running trial before a newer release, and drops it once the pin has reached it", () => {
    expect(rolloutStep(on(trial()), "v2.0.0-alpha.23", moved, [], null, NOW)?.change).toEqual({ release: NEW, trial: null });
    expect(rolloutStep({ ...on(trial()), release: NEW }, NEW, moved, [], null, NOW)?.change).toEqual({ trial: null });
  });
});

const source = (o: Partial<ReleaseSource> = {}) => {
  const tagged: string[][] = [];
  const gh: ReleaseSource = {
    canPush: async () => ({ ok: true, value: true }),
    tagDate: async () => ({ ok: true, value: NOW - 200 * MIN }),
    greenHead: async () => ({ ok: true, value: "abc" }),
    compare: async () => ({ ok: true, value: { ahead: true, files: ["core/src/daemon.ts"], merged: ["fix: x (#7)"] } }),
    createTag: async (...a) => (tagged.push(a), { ok: true, value: null }),
    ...o,
  };
  return { gh, tagged };
};

describe("the hub cuts releases (#593)", () => {
  it("tags the newest green main with what it holds", async () => {
    const { gh, tagged } = source();
    expect(await cutRelease(gh, OLD, 3, NOW)).toEqual({ ok: true, value: NEW });
    expect(tagged).toEqual([["sql-monkey-studios/claude-hive", NEW, "abc", `${NEW}: released by the hub\n\n- fix: x (#7)`]]);
  });

  const diff = (ahead: boolean, files: string[]) => ({ compare: async () => ({ ok: true as const, value: { ahead, files, merged: [] } }) });
  it.each<[string, Partial<ReleaseSource>]>([
    ["it cannot push to claude-hive", { canPush: async () => ({ ok: true, value: false }) }],
    ["the last release is too recent", { tagDate: async () => ({ ok: true, value: NOW - 179 * MIN }) }],
    ["no commit is green", { greenHead: async () => ({ ok: true, value: null }) }],
    ["the green commit is not ahead of the release", diff(false, ["core/src/a.ts"])],
    ["only the hub, docs or tests changed", diff(true, ["hub/src/a.ts", "docs/a.md", "core/test/a.test.ts"])],
  ])("cuts nothing when %s", async (_why, o) => {
    const { gh, tagged } = source(o);
    expect(await cutRelease(gh, OLD, 3, NOW)).toEqual({ ok: true, value: null });
    expect(tagged).toEqual([]);
  });

  it("assumes machine code when GitHub cut the file list short", async () => {
    expect(await cutRelease(source(diff(true, Array(300).fill("docs/a.md"))).gh, OLD, 3, NOW)).toEqual({ ok: true, value: NEW });
  });
});

describe("the auto-upgrade run", () => {
  const deps = (o: Partial<AutoUpgradeDeps> & { settings?: object }) => {
    const writes: unknown[] = [];
    const logs: string[] = [];
    const fires: [string, string | null][] = [];
    const d: AutoUpgradeDeps = {
      hive: "acme/acme-hive",
      settingsText: async () => ({ ok: true, value: JSON.stringify({ name: "Acme", hubUrl: "https://hub.example", ...(o.settings ?? { release: OLD, autoUpgrade: true }) }) }),
      tags: async () => ({ ok: true, value: [OLD] }),
      releases: source().gh,
      live: () => ({ machines: [mac("a")], checks: [], tmMachine: null }),
      hubLogin: async () => ({ ok: true, value: "hub-bot" }),
      write: async (login, change) => (writes.push([login, change]), { ok: true }),
      fire: async (what, text) => void fires.push([what, text]),
      now: () => NOW,
      log: (l) => logs.push(l),
      ...o,
    };
    return { d, writes, logs, fires };
  };

  it("cuts a release and gives it to one machine in the same run", async () => {
    const { d, writes, fires } = deps({});
    await autoUpgradeTick(d);
    expect(writes).toEqual([["hub-bot", { trial: { release: NEW, machineId: "a", since: NOW } }]]);
    expect(fires).toEqual([["cut", null], ["rollout", null]]);
  });

  it("raises a FIRE when it may not tag, and only logs a failed read", async () => {
    const a = deps({ releases: source({ createTag: async () => ({ ok: false, error: "GitHub answered 403" }) }).gh });
    await autoUpgradeTick(a.d);
    expect(a.fires).toEqual([["cut", expect.stringContaining("GitHub answered 403")]]);
    expect(a.writes).toEqual([]);
    const b = deps({ releases: source({ greenHead: async () => ({ ok: false, error: "HTTP 502" }) }).gh });
    await autoUpgradeTick(b.d);
    expect(b.fires).toEqual([]);
    expect(b.logs[0]).toContain("HTTP 502");
    const c = deps({ releases: source({ greenHead: async () => ({ ok: false, error: "GitHub answered 403 reading CI runs" }) }).gh });
    await autoUpgradeTick(c.d);
    expect(c.fires[0]).toEqual(["cut", expect.stringContaining("403")]);
  });

  it("reads no tags and writes nothing with auto-upgrade off", async () => {
    let read = false;
    const { d, writes } = deps({ settings: { release: OLD, autoUpgrade: false }, tags: async () => ((read = true), { ok: true, value: [] }) });
    expect(await autoUpgradeTick(d)).toBeNull();
    expect(read).toBe(false);
    expect(writes).toEqual([]);
  });

  it("logs a failed read or write; an unsaved step raises no FIRE", async () => {
    const a = deps({ tags: async () => ({ ok: false, error: "HTTP 502" }) });
    expect(await autoUpgradeTick(a.d)).toBeNull();
    expect(a.logs[0]).toContain("HTTP 502");
    const b = deps({ settings: { release: OLD, autoUpgrade: true, trial: trial() }, tags: async () => ({ ok: true, value: [NEW] }), releases: source({ canPush: async () => ({ ok: true, value: false }) }).gh, live: () => ({ machines: moved, checks: [check("b", { since: NOW - 31 * MIN })], tmMachine: null }), write: async () => ({ ok: false, error: "conflict" }) });
    expect(await autoUpgradeTick(b.d)).toBeNull();
    expect(b.logs[0]).toContain("not saved: conflict");
    expect(b.fires).toEqual([["cut", null]]);
    const c = deps({ settingsText: async () => ({ ok: true, value: null }) });
    expect(await autoUpgradeTick(c.d)).toBeNull();
  });
});
