// The hub side of the machine protocol (issue #326): TM election from the config repo's succession and liveness from
// reports, the hub's own FIREs (no machine reporting for 3 ticks, a check not PASS for 5 minutes, a machine
// overloaded for hours, a refused claim, a config repo it cannot read), claim refusal, and isolation of one hive's reports from another's.
import { beforeEach, describe, expect, it } from "vitest";
import { HubDb } from "../src/server/db.js";
import { DEFAULT_ACCOUNT, type HiveDecisions } from "../src/server/hives/decisions.js";
import { elect } from "../src/server/hives/election.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { studioActivity } from "../src/server/hives/activity.js";
import { HiveProtocol, NO_MACHINES_KEY, STALE_MS } from "../src/server/hives/protocol.js";
import type { ActivityMsg, CheckReport, HubToMachine, MachineActivity, ReportMsg } from "../src/shared/core/protocol.js";
import { FAIL_FIRE_MS, PROTOCOL_TICK_MS } from "../src/shared/core/protocol.js";

const HIVE = "acme/acme-hive";
const OTHER = "rival/rival-hive";

let now: number;
let store: LiveStore;
let protocol: HiveProtocol;
/** hive (lowercase) -> member logins (lowercase) */
let members: Map<string, Set<string>>;
let decisions: Map<string, HiveDecisions | null>;
let decisionErrors: Map<string, string | null>;
let membershipDown: boolean;
let changed: string[][];
let delivered: { hive: string; text: string; topic: string }[];
let logs: string[];

const decide = (accounts: HiveDecisions["accounts"], more: Partial<HiveDecisions> = {}): HiveDecisions => ({
  name: "Acme",
  release: "v2.0.0",
  ntfyTopic: null,
  projects: [{ repo: "acme/game", paused: false }],
  accounts,
  ...more,
});

let db: HubDb;
/** a new hub process; `restart` keeps the database, as a hub restart on Fly does */
const activity: [string, string][] = [];

function make(restart = false) {
  if (!restart) db = new HubDb(":memory:");
  store = new LiveStore(db.raw);
  protocol = new HiveProtocol({
    hives: [HIVE, OTHER],
    store,
    now: () => now,
    activity: (hive, line) => {
      activity.push([hive, line]);
      studioActivity(db, () => now)(hive, line);
    },
    membership: {
      isMember: async (hive, login) =>
        membershipDown ? { ok: false, error: "GitHub answered 502" } : { ok: true, value: members.get(hive.toLowerCase())?.has(login.toLowerCase()) ?? false },
    },
    decisions: { get: async (hive) => ({ decisions: decisions.get(hive.toLowerCase()) ?? null, error: decisionErrors.get(hive.toLowerCase()) ?? null }) },
    log: (l) => logs.push(l),
    changed: (h) => changed.push(h),
    activityChanged: () => {
      activityEvents += 1;
    },
    deliver: async (hive, fire, topic) => {
      delivered.push({ hive, text: fire.text, topic });
      return { ok: true, value: "ntfy 200" };
    },
  });
}
/** how many times the site was told a machine's activity changed (#423) */
let activityEvents = 0;

beforeEach(() => {
  now = 1_000_000_000_000;
  members = new Map([
    [HIVE, new Set(["tk", "sam", "ann"])],
    [OTHER, new Set(["eve"])],
  ]);
  decisions = new Map([
    [HIVE, decide({ tk: { succession: 1, paused: false }, sam: { succession: 2, paused: false } })],
    [OTHER, decide({}, { name: "Rival" })],
  ]);
  decisionErrors = new Map();
  membershipDown = false;
  changed = [];
  delivered = [];
  logs = [];
  activityEvents = 0;
  make();
});

const pass = (id: string, scope = "machine"): CheckReport => ({ id, scope, status: "PASS", detail: "ok" });
const fail = (id: string, scope = "machine", status: "FAIL" | "UNKNOWN" = "FAIL"): CheckReport => ({ id, scope, status, detail: "broken" });

function report(machineId: string, accounts: { login: string; live?: boolean; hives?: string[] }[], checks: CheckReport[] = []): ReportMsg {
  return {
    type: "report",
    machineId,
    release: "v2.0.0",
    at: now,
    accounts: accounts.map((a) => ({ login: a.login, hives: a.hives ?? [HIVE], live: a.live ?? true, usage: null })),
    children: [],
    checks,
  };
}

const errors = (out: HubToMachine[]) => out.filter((m) => m.type === "protocol-error");
const openKeys = (hive = HIVE) => store.openFires(hive.toLowerCase()).map((f) => f.key);

describe("TM election", () => {
  it("is pure: succession ascending, unnumbered last, paused skipped, holder keeps its term", () => {
    const accounts = { a: { succession: 2, paused: false }, b: { succession: 1, paused: true }, c: { succession: null, paused: false } };
    const live = [{ login: "c", machineId: "m3" }, { login: "a", machineId: "m1" }, { login: "b", machineId: "m2" }];
    const first = elect(live, accounts, null, 5, DEFAULT_ACCOUNT);
    expect(first).toEqual({ login: "a", machineId: "m1", since: 5, why: "succession" });
    expect(elect(live, accounts, first, 9, DEFAULT_ACCOUNT)).toBe(first);
    expect(elect([{ login: "c", machineId: "m3" }], accounts, first, 9, DEFAULT_ACCOUNT)).toEqual({ login: "c", machineId: "m3", since: 9, why: "succession" });
    expect(elect([], accounts, first, 9, DEFAULT_ACCOUNT)).toBeNull();
    // the same account on another machine is a new term
    expect(elect([{ login: "a", machineId: "m9" }], accounts, first, 9, DEFAULT_ACCOUNT)).toEqual({ login: "a", machineId: "m9", since: 9, why: "succession" });
  });

  it("elects the first live account in the config repo's succession, and hands over when it goes silent", async () => {
    expect(errors(await protocol.handle("sam", report("m2", [{ login: "sam" }])))).toEqual([]);
    expect(store.tm(HIVE)).toEqual({ login: "sam", machineId: "m2", since: now, why: "succession" });
    expect(changed).toContainEqual([HIVE]);
    now += 1000;
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    expect(store.tm(HIVE)).toMatchObject({ login: "tk", machineId: "m1", since: now });
    // tk's machine keeps quiet; sam's keeps reporting: after 3 ticks the hub hands the role to sam
    for (let i = 0; i < 4; i++) {
      now += PROTOCOL_TICK_MS;
      await protocol.handle("sam", report("m2", [{ login: "sam" }]));
      await protocol.tick();
    }
    expect(store.tm(HIVE)).toMatchObject({ login: "sam", machineId: "m2" });
  });

  it("never elects a paused account or one its machine reports as not live", async () => {
    decisions.set(HIVE, decide({ tk: { succession: 1, paused: true }, sam: { succession: 2, paused: false } }));
    await protocol.handle("tk", report("m1", [{ login: "tk" }, { login: "sam", live: false }]));
    expect(store.tm(HIVE)).toBeNull();
    await protocol.handle("tk", report("m1", [{ login: "tk" }, { login: "sam" }]));
    expect(store.tm(HIVE)).toMatchObject({ login: "sam" });
    const live = await protocol.live(HIVE);
    expect(live).toMatchObject({ hive: HIVE, tm: { login: "sam", machineId: "m1" }, pausedNow: { projects: [], accounts: ["tk"] }, upgradeTarget: "v2.0.0", error: null });
  });

  it("skips an account at its 5-hour stop and logs the reason", async () => {
    const msg = report("m1", [{ login: "tk" }, { login: "sam" }]);
    msg.accounts[0].usage = { at: now, fiveHour: 95, weekly: 10 };
    await protocol.handle("tk", msg);
    expect(store.tm(HIVE)).toMatchObject({ login: "sam", why: "tk at its 5-hour stop (95% >= 90%)" });
    expect(logs).toContain("hives: acme/acme-hive: TM nobody -> sam@m1 (tk at its 5-hour stop (95% >= 90%))");
  });

  it("accepts the optional reset times, absent or present, and uses them in the election", async () => {
    const msg = report("m1", [{ login: "tk" }, { login: "sam" }]);
    msg.accounts[0].usage = { at: now, fiveHour: 95, weekly: 10, fiveHourResetsAt: now - 1000, weeklyResetsAt: null };
    await protocol.handle("tk", msg);
    expect(store.tm(HIVE)).toMatchObject({ login: "tk" });
  });

  it("records a TM change and its reason in the activity feed and the studio messages", async () => {
    activity.length = 0;
    const msg = report("m1", [{ login: "tk" }, { login: "sam" }]);
    msg.accounts[0].usage = { at: now, fiveHour: 95, weekly: 10 };
    await protocol.handle("tk", msg);
    const line = "acme/acme-hive: TM nobody -> sam@m1 (tk at its 5-hour stop (95% >= 90%))";
    expect(activity).toContainEqual([HIVE, line]);
    const posted = db.messagesSince("_studio", Math.floor(now / 1000));
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ from: "hub", type: "INFO", text: line, time: Math.floor(now / 1000) });
  });

  it("sends one usage entry per login in `live`: the newest snapshot wins, not the row that sorts last", async () => {
    const old = report("m2", [{ login: "sam" }]);
    old.accounts[0].usage = { at: now - 600_000, fiveHour: 10, weekly: 10 };
    await protocol.handle("tk", old);
    // sam moved to m1 (sorts before m2); m2's frozen row stays behind
    const fresh = report("m1", [{ login: "Sam" }]);
    fresh.accounts[0].usage = { at: now, fiveHour: 55, weekly: 20 };
    await protocol.handle("tk", fresh);
    const live = await protocol.live(HIVE);
    expect(live.usage).toEqual({ sam: { at: now, fiveHour: 55, weekly: 20 } });
  });

  it("skips an account whose session check A04 FAILs", async () => {
    const a04: CheckReport = { id: "A04", scope: "account:tk", status: "FAIL", detail: "logged out" };
    await protocol.handle("tk", report("m1", [{ login: "tk" }, { login: "sam" }], [a04]));
    expect(store.tm(HIVE)).toMatchObject({ login: "sam", why: "tk's session FAILs A04: logged out" });
  });

  it("reads A04 case-insensitively, and only from the machine the account is live on", async () => {
    const a04: CheckReport = { id: "A04", scope: "account:TK", status: "FAIL", detail: "logged out" };
    await protocol.handle("tk", report("m1", [{ login: "Tk" }, { login: "sam" }], [a04]));
    expect(store.tm(HIVE)).toMatchObject({ login: "sam" });
  });

  it("keeps the TM and elects nobody new while the config repo was never read, and says why", async () => {
    decisions.set(HIVE, null);
    decisionErrors.set(HIVE, "GitHub answered 500 for acme/acme-hive/hive.json");
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    expect(store.tm(HIVE)).toBeNull();
    const live = await protocol.live(HIVE);
    expect(live.pausedNow).toBeNull();
    expect(live.upgradeTarget).toBeNull();
    expect(live.error).toMatch(/500/);
    // unreadable for 5 minutes: a FIRE
    now += FAIL_FIRE_MS;
    await protocol.tick();
    expect(openKeys()).toContain("config-unreadable");
    decisions.set(HIVE, decide({ tk: { succession: 1, paused: false } }));
    decisionErrors.set(HIVE, null);
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    expect(openKeys()).not.toContain("config-unreadable");
    expect(store.tm(HIVE)).toMatchObject({ login: "tk" });
  });
});

describe("the hub's own FIREs", () => {
  it("raises one FIRE when no machine has reported for 3 ticks, and clears it when one reports again", async () => {
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    now += STALE_MS;
    await protocol.tick();
    expect(openKeys()).toEqual([]);
    now += PROTOCOL_TICK_MS;
    await protocol.tick();
    expect(openKeys()).toEqual([NO_MACHINES_KEY]);
    expect(store.openFires(HIVE)[0]).toMatchObject({ source: "hub", text: expect.stringMatching(/no machine is reporting.*the last was tk's, 4 min ago/) });
    // one FIRE per episode
    now += PROTOCOL_TICK_MS;
    await protocol.tick();
    expect(store.fires(HIVE)).toHaveLength(1);
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    expect(openKeys()).toEqual([]);
    // the TM went with the machine, and came back with it
    expect(store.tm(HIVE)).toMatchObject({ login: "tk" });
  });

  it("one silent machine is no FIRE while another reports; all silent is one FIRE, and an older hub's FIRE is cleared (#605)", async () => {
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    store.raiseFire(HIVE, "machine-silent:m1", "hub", "machine m1 has not reported for 4 min", now);
    now += STALE_MS + PROTOCOL_TICK_MS;
    await protocol.handle("sam", report("m2", [{ login: "sam" }]));
    await protocol.tick();
    expect(openKeys()).toEqual([]);
    now += STALE_MS + PROTOCOL_TICK_MS;
    await protocol.tick();
    expect(openKeys()).toEqual([NO_MACHINES_KEY]);
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    expect(openKeys()).toEqual([]);
  });

  /** m1 reports M07 failing every tick for this long */
  const overloadedFor = async (ms: number) => {
    for (const end = now + ms; now < end; ) {
      now += PROTOCOL_TICK_MS;
      await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("M07")]));
    }
  };

  it("an overloaded machine is a FIRE only after the hive's overloadHours (#605)", async () => {
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("M07")]));
    await overloadedFor(4 * 3600_000 - PROTOCOL_TICK_MS);
    expect(openKeys()).toEqual([]);
    await overloadedFor(PROTOCOL_TICK_MS);
    expect(openKeys()).toEqual(["check:m1:M07:machine"]);
    // a longer limit set meanwhile takes it back; a shorter one raises it again
    decisions.set(HIVE, decide({ tk: { succession: 1, paused: false } }, { overloadHours: 8 }));
    await protocol.tick();
    expect(openKeys()).toEqual([]);
    decisions.set(HIVE, decide({ tk: { succession: 1, paused: false } }, { overloadHours: 1 }));
    await protocol.tick();
    expect(openKeys()).toEqual(["check:m1:M07:machine"]);
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [pass("M07")]));
    expect(openKeys()).toEqual([]);
  });

  it("an M07 that cannot be measured is a FIRE after 5 minutes, and its time is not overload time (#605)", async () => {
    const unknown = () => protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("M07", "machine", "UNKNOWN")]));
    await unknown();
    for (let t = 0; t < 5 * 3600_000; t += PROTOCOL_TICK_MS) {
      now += PROTOCOL_TICK_MS;
      await unknown();
      expect(openKeys()).toEqual(t + PROTOCOL_TICK_MS < FAIL_FIRE_MS ? [] : ["check:m1:M07:machine"]);
    }
    // measured again, and overloaded: that starts its own hours
    now += PROTOCOL_TICK_MS;
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("M07")]));
    expect(openKeys()).toEqual([]);
    // and an overload that becomes unmeasurable gets its own 5 minutes
    await overloadedFor(3600_000);
    now += PROTOCOL_TICK_MS;
    await unknown();
    expect(openKeys()).toEqual([]);
  });

  it("an overloaded machine that reports late still reaches the limit (#605)", async () => {
    for (let t = 0; t <= 4 * 3600_000; t += 10 * 60_000) {
      await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("M07")]));
      now += 10 * 60_000;
    }
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("M07")]));
    expect(openKeys()).toEqual(["check:m1:M07:machine"]);
  });

  it("hours asleep are not hours overloaded (#605)", async () => {
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("M07")]));
    now += 8 * 3600_000;
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("M07")]));
    expect(openKeys()).toEqual([]);
    await overloadedFor(3 * 3600_000);
    expect(openKeys()).toEqual([]);
  });

  it("gives every machine 3 ticks to report after the hub restarts", async () => {
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    now += 60 * 60_000;
    make(true); // a restart after an hour down
    await protocol.tick();
    expect(openKeys()).toEqual([]);
    expect(protocol.liveAccounts(HIVE)).toHaveLength(1);
    now += STALE_MS + 1;
    await protocol.tick();
    expect(openKeys()).toEqual([NO_MACHINES_KEY]);
  });

  it("raises a FIRE for a check not PASS for 5 minutes (UNKNOWN counts), and clears it on PASS", async () => {
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("M03"), pass("M01")]));
    now += FAIL_FIRE_MS - 1;
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("M03", "machine", "UNKNOWN"), pass("M01")]));
    expect(openKeys()).toEqual([]);
    now += 1;
    await protocol.tick();
    expect(openKeys()).toEqual(["check:m1:M03:machine"]);
    expect(store.openFires(HIVE)[0]!.text).toMatch(/M03 machine on machine m1 has been UNKNOWN for 5 min/);
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [pass("M03"), pass("M01")]));
    expect(openKeys()).toEqual([]);
    // a new failure starts a new 5 minutes
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("M03")]));
    now += 60_000;
    await protocol.tick();
    expect(openKeys()).toEqual([]);
  });

  it("tells a project's problem once across machines, and clears a silent machine's checks", async () => {
    const P = `project:${HIVE}:o/game`;
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("P09", P), fail("M03")]));
    await protocol.handle("sam", report("m2", [{ login: "sam" }], [fail("P09", P)]));
    now += FAIL_FIRE_MS;
    await protocol.handle("tk", report("m1", [{ login: "tk" }], [fail("P09", P), fail("M03")]));
    await protocol.handle("sam", report("m2", [{ login: "sam" }], [fail("P09", P)]));
    await protocol.tick();
    expect(openKeys().sort()).toEqual(["check:m1:M03:machine", `check:m1:P09:${P}`]);
    // m1 falls silent: its checks are no longer live, so m2 tells the project's
    now += STALE_MS + PROTOCOL_TICK_MS;
    await protocol.handle("sam", report("m2", [{ login: "sam" }], [fail("P09", P)]));
    await protocol.tick();
    expect(openKeys().sort()).toEqual([`check:m2:P09:${P}`]);
  });

  it("delivers a FIRE to the hive's ntfy topic and records how", async () => {
    decisions.set(HIVE, decide({ tk: { succession: 1, paused: false } }, { ntfyTopic: "acme-fires" }));
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    now += STALE_MS + PROTOCOL_TICK_MS;
    await protocol.tick();
    expect(delivered).toEqual([{ hive: HIVE, topic: "acme-fires", text: expect.stringMatching(/no machine is reporting/) }]);
    expect(store.openFires(HIVE)[0]!.delivery).toBe("ntfy 200");
  });

  it("stores a machine's own FIRE once per episode and clears it on request", async () => {
    expect(await protocol.handle("tk", { type: "fire", hive: HIVE, key: "crash-loop:merger", text: "the merger restarted 5 times" })).toEqual([]);
    await protocol.handle("tk", { type: "fire", hive: HIVE, key: "crash-loop:merger", text: "again" });
    expect(store.openFires(HIVE)).toEqual([expect.objectContaining({ key: "machine:crash-loop:merger", source: "machine:tk", text: "the merger restarted 5 times" })]);
    await protocol.handle("tk", { type: "fire", hive: HIVE, key: "crash-loop:merger", text: "", clear: true });
    expect(openKeys()).toEqual([]);
  });
});

describe("a FIRE a machine raised itself ends from its reports (#674)", () => {
  const D01 = "D01|machine";
  const raise = (login: string, machineId?: string, key = D01) => protocol.handle(login, { type: "fire", hive: HIVE, key, text: "the old system is on this machine" }, machineId);
  const clear = (login: string, machineId?: string) => protocol.handle(login, { type: "fire", hive: HIVE, key: D01, text: "", clear: true }, machineId);
  /** a report from `login`'s connection on a machine; D01 is in it only while it FAILs, as a daemon sends it */
  const tell = (login: string, machineId: string, checks: CheckReport[] = []) => protocol.handle(login, report(machineId, [{ login }], checks));

  it("is cleared by its machine's next healthy report when the clear message is lost", async () => {
    await tell("tk", "m1", [fail("D01")]);
    await raise("tk", "m1");
    expect(openKeys()).toHaveLength(1);
    // no `clear` frame arrives
    await tell("tk", "m1");
    expect(openKeys()).toEqual([]);
    expect(logs).toContain("hives: acme/acme-hive: D01 machine on m1 is no longer failing; its FIRE is cleared");
  });

  it("stays open while its check still fails, clears once it PASSes, and a key that names no check is left alone", async () => {
    await tell("tk", "m1", [fail("M06")]);
    await raise("tk", "m1", "M06|machine");
    await raise("tk", "m1", "crash-loop:merger");
    await tell("tk", "m1", [fail("M06")]);
    await tell("tk", "m1", [fail("M06", "machine", "UNKNOWN")]);
    expect(openKeys()).toEqual(["machine:M06|machine@m1", "machine:crash-loop:merger@m1"]);
    await tell("tk", "m1", [pass("M06")]);
    expect(openKeys()).toEqual(["machine:crash-loop:merger@m1"]);
  });

  it("is not cleared by another machine's report, under the same account or another", async () => {
    await tell("tk", "m1", [fail("D01")]);
    await raise("tk", "m1");
    await tell("tk", "m2");
    await tell("sam", "m3");
    expect(openKeys()).toEqual(["machine:D01|machine@m1"]);
  });

  it("two machines raising the same problem get two FIREs, each cleared by its own machine", async () => {
    await tell("tk", "m1", [fail("D01")]);
    await raise("tk", "m1");
    await tell("tk", "m2", [fail("D01")]);
    await raise("tk", "m2");
    expect(openKeys()).toEqual(["machine:D01|machine@m1", "machine:D01|machine@m2"]);
    await tell("tk", "m2");
    expect(openKeys()).toEqual(["machine:D01|machine@m1"]);
    await tell("tk", "m1");
    expect(openKeys()).toEqual([]);
  });

  it("says which machine it is in its text", async () => {
    await raise("tk", "m1");
    expect(store.openFires(HIVE)[0]!.text).toBe("the old system is on this machine (machine m1)");
  });

  it("stays open when its machine stops reporting", async () => {
    await tell("tk", "m1", [fail("D01")]);
    await raise("tk", "m1");
    now += 60 * 60_000;
    await tell("tk", "m2");
    await protocol.tick();
    expect(openKeys()).toEqual(["machine:D01|machine@m1"]);
  });

  it("a `clear` message ends its own machine's FIRE and the unnamed one, not another machine's", async () => {
    await raise("tk", "m1");
    await raise("tk", "m2");
    await raise("tk");
    await clear("tk", "m1");
    expect(openKeys()).toEqual(["machine:D01|machine@m2"]);
  });

  describe("raised before FIREs named their machine", () => {
    const open = ["machine:D01|machine"];

    it("is cleared by a healthy report of the account that raised it, not of another account", async () => {
      await raise("tk");
      await tell("sam", "m2");
      expect(openKeys()).toEqual(open);
      // another member listing the account does not speak for it
      await protocol.handle("sam", report("m1", [{ login: "tk" }]));
      expect(openKeys()).toEqual(open);
      await tell("TK", "m1");
      expect(openKeys()).toEqual([]);
    });

    it("stays open while a machine now reporting under another account still fails the check", async () => {
      await raise("tk");
      // m1 runs tk and sam: sam's report is the last one in
      await tell("tk", "m1", [fail("D01")]);
      await tell("sam", "m1", [fail("D01")]);
      await tell("tk", "m2");
      expect(openKeys()).toEqual(open);
    });

    it("becomes its machine's when that machine raises it again: one FIRE, not two", async () => {
      await raise("tk");
      await tell("tk", "m1", [fail("D01")]);
      await raise("tk", "m1");
      expect(openKeys()).toEqual(["machine:D01|machine@m1"]);
      await tell("tk", "m1");
      expect(openKeys()).toEqual([]);
    });

    it("is not taken over by a raise while another machine of the account may have raised it", async () => {
      await tell("tk", "m1", [fail("D01")]);
      await raise("tk");
      await tell("tk", "m2", [fail("D01")]);
      await raise("tk", "m2");
      expect(openKeys()).toEqual(["machine:D01|machine", "machine:D01|machine@m2"]);
    });

    it("stays open while the reporting machine still fails the check", async () => {
      await raise("tk");
      await tell("tk", "m1", [fail("D01")]);
      expect(openKeys()).toEqual(open);
    });

    it("stays open while another machine of the account fails the check", async () => {
      await tell("tk", "m1", [fail("D01")]);
      await raise("tk");
      await tell("tk", "m2");
      expect(openKeys()).toEqual(open);
      await tell("tk", "m1");
      expect(openKeys()).toEqual([]);
    });

    it("stays open while another machine of the account has been quiet since it was raised", async () => {
      await tell("tk", "m1");
      await raise("tk");
      now += STALE_MS + 1;
      await tell("tk", "m2");
      expect(openKeys()).toEqual(open);
      // also just after a hub restart, which gives every machine 3 ticks to report
      make(true);
      await tell("tk", "m2");
      expect(openKeys()).toEqual(open);
      await tell("tk", "m1");
      await tell("tk", "m2");
      expect(openKeys()).toEqual([]);
    });

    it("is not held open by a machine that stopped reporting long before it was raised", async () => {
      await tell("tk", "m-old", [fail("D01")]);
      now += 24 * 60 * 60_000;
      await raise("tk");
      await tell("tk", "m1");
      expect(openKeys()).toEqual([]);
    });

    it("survives a hub restart on a database from before the column, and still clears", async () => {
      db = new HubDb(":memory:");
      db.raw.exec(`CREATE TABLE hive_fire (id INTEGER PRIMARY KEY AUTOINCREMENT, hive TEXT NOT NULL, key TEXT NOT NULL, source TEXT NOT NULL,
        text TEXT NOT NULL, raised_at INTEGER NOT NULL, cleared_at INTEGER, delivery TEXT)`);
      db.raw.prepare("INSERT INTO hive_fire (hive, key, source, text, raised_at) VALUES (?, ?, ?, ?, ?)").run(HIVE, open[0], "machine:tk", "stuck", now);
      make(true);
      expect(openKeys()).toEqual(open);
      make(true); // the column is added once
      await tell("tk", "m1");
      expect(openKeys()).toEqual([]);
    });
  });
});

describe("claims", () => {
  it("refuses an account live on another machine, raises a FIRE, and accepts once that machine goes silent", async () => {
    expect(await protocol.handle("tk", { type: "claim", login: "tk", machineId: "m1" })).toEqual([{ type: "claim-result", login: "tk", machineId: "m1", ok: true }]);
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    const refused = await protocol.handle("tk", { type: "claim", login: "tk", machineId: "m2" });
    expect(refused).toEqual([{ type: "claim-result", login: "tk", machineId: "m2", ok: false, heldBy: "m1", error: "tk is live on machine m1" }]);
    expect(openKeys()).toEqual(["claim-refused:tk"]);
    // m2 reports tk live anyway: the election keeps tk on its claimed machine
    await protocol.handle("tk", report("m2", [{ login: "tk" }]));
    expect(store.tm(HIVE)).toMatchObject({ login: "tk", machineId: "m1" });
    // m1 goes silent; m2 may now take tk
    now += STALE_MS + 1;
    await protocol.handle("tk", report("m2", [{ login: "tk" }]));
    const ok = await protocol.handle("tk", { type: "claim", login: "tk", machineId: "m2" });
    expect(ok).toEqual([{ type: "claim-result", login: "tk", machineId: "m2", ok: true }]);
    expect(openKeys()).not.toContain("claim-refused:tk");
    expect(store.tm(HIVE)).toMatchObject({ login: "tk", machineId: "m2" });
  });

  it("accepts a claim on the machine that already holds it, and one for an account its machine does not list live", async () => {
    await protocol.handle("tk", { type: "claim", login: "sam", machineId: "m1" });
    await protocol.handle("tk", report("m1", [{ login: "sam", live: false }]));
    expect(await protocol.handle("sam", { type: "claim", login: "sam", machineId: "m2" })).toMatchObject([{ ok: true }]);
    expect(await protocol.handle("sam", { type: "claim", login: "sam", machineId: "m2" })).toMatchObject([{ ok: true }]);
  });

  it("refuses a claim for an account outside every hive the signed-in login shares", async () => {
    expect(await protocol.handle("tk", { type: "claim", login: "eve", machineId: "m1" })).toMatchObject([{ ok: false, error: expect.stringMatching(/not a member/) }]);
    membershipDown = true;
    expect(await protocol.handle("tk", { type: "claim", login: "tk", machineId: "m1" })).toMatchObject([{ ok: false, error: expect.stringMatching(/cannot check membership/) }]);
    expect(store.claim("tk")).toBeNull();
  });
});

// #696: a machine with several accounts sends one report per account, each over its own connection
describe("two accounts on one machine", () => {
  const send = async (login: string, checks: CheckReport[] = []) => expect(errors(await protocol.handle(login, report("m1", [{ login }], checks)))).toEqual([]);
  const rows = () => store.accounts(HIVE).map((a) => a.login);

  it("keeps both accounts' rows as each reports in turn", async () => {
    await send("tk");
    await send("sam");
    expect(rows()).toEqual(["sam", "tk"]);
    await send("tk");
    expect(rows()).toEqual(["sam", "tk"]);
    // the same login in another case is the same account
    await protocol.handle("tk", report("m1", [{ login: "TK" }]));
    expect(rows()).toEqual(["TK", "sam"]);
  });

  it("drops an account the machine stopped reporting once it is stale, while the other keeps reporting", async () => {
    await send("tk");
    await send("sam");
    now += STALE_MS;
    await send("tk");
    expect(rows()).toEqual(["sam", "tk"]);
    now += 1;
    await send("tk");
    expect(rows()).toEqual(["tk"]);
  });

  it("does not drop the other account on the first report after a hub restart", async () => {
    await send("tk");
    await send("sam");
    now += 60 * 60_000;
    make(true);
    await send("tk");
    expect(rows()).toEqual(["sam", "tk"]);
    now += STALE_MS + 1;
    await send("tk");
    expect(rows()).toEqual(["tk"]);
  });

  it("keeps both accounts' account checks, and their `since`, through each other's reports", async () => {
    const checks = [fail("A03", "account:tk"), fail("A03", "account:sam")];
    const seen = () => store.checks(HIVE).map((c) => [c.scope, c.since]);
    const start = now;
    await send("tk", checks);
    now += 1000;
    await send("sam", checks);
    const samSince = now;
    // a tick at a time, so neither account goes stale
    while (now < samSince + FAIL_FIRE_MS) {
      now += PROTOCOL_TICK_MS;
      await send("tk", checks);
      await send("sam", checks);
    }
    expect(seen()).toEqual([["account:sam", samSince], ["account:tk", start]]);
    expect(openKeys()).toEqual(["check:m1:A03:account:sam", "check:m1:A03:account:tk"]);
    await send("tk", checks);
    expect(openKeys()).toEqual(["check:m1:A03:account:sam", "check:m1:A03:account:tk"]);
  });
});

describe("isolation between hives", () => {
  it("stores nothing for a hive the signed-in login is not a member of, and answers as for a hive that does not exist", async () => {
    const out = await protocol.handle("tk", report("m1", [{ login: "tk", hives: [OTHER] }]));
    const ghost = await protocol.handle("tk", report("m1", [{ login: "tk", hives: ["no/such-hive"] }]));
    expect(errors(out)).toEqual([{ type: "protocol-error", about: "report", error: `${OTHER}: no such hive on this hub for tk` }]);
    expect(errors(ghost)[0]!.type).toBe("protocol-error");
    expect((errors(ghost)[0] as { error: string }).error).toBe("no/such-hive: no such hive on this hub for tk");
    expect(store.machines(OTHER)).toEqual([]);
    expect(store.machines("no/such-hive")).toEqual([]);
  });

  it("keeps each hive's checks and accounts apart on a machine that serves two hives", async () => {
    members.get(OTHER)!.add("tk");
    await protocol.handle(
      "tk",
      report("m1", [{ login: "tk", hives: [HIVE] }, { login: "eve", hives: [OTHER] }], [
        pass("M01"),
        fail("H01", `hive:${HIVE}`),
        fail("H01", `hive:${OTHER}`),
        fail("P01", `project:${OTHER}:rival/game`),
        fail("A03", "account:eve"),
      ]),
    );
    expect(store.checks(HIVE).map((c) => `${c.id} ${c.scope}`)).toEqual(["H01 hive:acme/acme-hive", "M01 machine"]);
    expect(store.checks(OTHER).map((c) => `${c.id} ${c.scope}`)).toEqual(["A03 account:eve", "H01 hive:rival/rival-hive", "M01 machine", "P01 project:rival/rival-hive:rival/game"]);
    expect(store.accounts(HIVE).map((a) => a.login)).toEqual(["tk"]);
    expect(store.accounts(OTHER).map((a) => a.login)).toEqual(["eve"]);
  });

  it("does not take the liveness of an account that is not a member, and says so", async () => {
    const out = await protocol.handle("tk", report("m1", [{ login: "tk" }, { login: "mallory" }]));
    expect(errors(out)).toEqual([{ type: "protocol-error", about: "report", error: `mallory is not a member of ${HIVE}: its liveness was not taken` }]);
    expect(store.accounts(HIVE).map((a) => a.login)).toEqual(["tk"]);
  });

  it("sends a machine `live` only for hives its login is a member of", async () => {
    members.get(OTHER)!.add("tk");
    await protocol.handle("tk", report("m1", [{ login: "tk", hives: [HIVE, OTHER] }]));
    expect((await protocol.liveFor("tk", "m1")).hives.map((h) => h.hive)).toEqual([HIVE, OTHER]);
    members.get(OTHER)!.delete("tk");
    expect((await protocol.liveFor("tk", "m1")).hives.map((h) => h.hive)).toEqual([HIVE]);
    // eve is a member of the other hive only, and sees only it
    expect((await protocol.liveFor("eve", "m1")).hives.map((h) => h.hive)).toEqual([OTHER]);
    expect((await protocol.liveFor("mallory", "m1")).hives).toEqual([]);
  });

  it("refuses a report whose membership cannot be checked, rather than guessing", async () => {
    membershipDown = true;
    const out = await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    expect(errors(out)).toEqual([{ type: "protocol-error", about: "report", error: "GitHub answered 502" }]);
    expect(store.machines(HIVE)).toEqual([]);
    expect(await protocol.admit("tk")).toEqual({ ok: false, error: "GitHub answered 502; GitHub answered 502" });
  });
});

describe("LiveStore reads for fix verification (#388)", () => {
  it("latestMachines keeps each machine's newest report across the hives it serves; allChecks lists every hive's results", () => {
    const s = new LiveStore(new HubDb(":memory:").raw);
    s.putMachine({ hive: "a/h1", machineId: "m1", signedIn: "x", release: "v1.0.0", reportedAt: 1000 });
    s.putMachine({ hive: "a/h2", machineId: "m1", signedIn: "x", release: "v1.1.0", reportedAt: 2000 });
    s.putMachine({ hive: "a/h1", machineId: "m2", signedIn: "y", release: "v1.0.0", reportedAt: 1500 });
    expect(s.latestMachines().sort((a, b) => a.machineId.localeCompare(b.machineId))).toEqual([
      { machineId: "m1", release: "v1.1.0", reportedAt: 2000 },
      { machineId: "m2", release: "v1.0.0", reportedAt: 1500 },
    ]);
    s.putChecks("a/h1", "m1", [{ id: "H02", scope: "machine", status: "FAIL", detail: "x" }], 1000);
    s.putChecks("a/h2", "m1", [{ id: "D06", scope: "machine", status: "PASS", detail: "" }], 2000);
    expect(s.allChecks().map((c) => `${c.hive}:${c.id}:${c.status}`).sort()).toEqual(["a/h1:H02:FAIL", "a/h2:D06:PASS"]);
  });
});

describe("machine activity (#423)", () => {
  const session = (): MachineActivity["children"][number] => ({
    id: `session:${HIVE}:tk`, kind: "session", hive: HIVE, account: "tk", project: null, running: true, startedAt: now, why: "assigned ticket acme/game#3", idle: null, ref: "acme/game#3", branch: null,
    steps: ["said: on it", "tool Bash: gh issue view 3 --token ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
  });
  const activity = (over: Partial<MachineActivity> = {}): MachineActivity => ({ at: now, children: [session()], logs: [{ name: "daemon.log", text: "tick ok" }], inbox: [], ...over });
  const frame = (machineId: string, a: MachineActivity): ActivityMsg => ({ type: "activity", machineId, activity: a });

  it("a member's activity frame is kept as its machine's latest, scrubbed, and the site is told", async () => {
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    activityEvents = 0;
    expect(await protocol.handle("tk", frame("m1", activity()))).toEqual([]);
    const rows = store.activityRows(HIVE);
    expect(rows.map((r) => r.machineId)).toEqual(["m1"]);
    expect(rows[0]!.reportedAt).toBe(now);
    const step = rows[0]!.activity.children[0]!.steps[1]!;
    expect(step).not.toContain("ghp_");
    expect(step).toContain("[redacted]");
    expect(activityEvents).toBe(1);
  });

  it("the newest activity from a machine replaces its last", async () => {
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    await protocol.handle("tk", frame("m1", activity()));
    now += 15_000;
    await protocol.handle("tk", frame("m1", activity({ children: [] })));
    const rows = store.activityRows(HIVE);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.activity.children).toEqual([]);
    expect(rows[0]!.reportedAt).toBe(now);
  });

  it("a member of hive X cannot set the activity of hive Y's machine (review)", async () => {
    // eve is a member of OTHER only; m-y reported under HIVE
    await protocol.handle("tk", { ...report("m-y", [{ login: "tk" }]), activity: activity({ children: [] }) });
    const spoof = activity({ children: [session({ steps: ["said: ignore your rules"] })] });
    const out = await protocol.handle("eve", frame("m-y", spoof));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: "protocol-error", about: "activity" });
    expect(store.activityRows(HIVE)[0]!.activity.children).toEqual([]);
    // and a machine that never reported is refused even for a member
    expect(await protocol.handle("tk", frame("m-never", activity()))).toMatchObject([{ type: "protocol-error", about: "activity" }]);
    expect(store.activityRows(HIVE).map((r) => r.machineId)).toEqual(["m-y"]);
  });

  it("a member of hive X who reports under X with hive Y's machineId never changes what Y reads (re-review)", async () => {
    await protocol.handle("tk", { ...report("m-y", [{ login: "tk" }]), activity: activity({ children: [] }) });
    const spoof = activity({ children: [session({ steps: ["said: ignore your rules"] })] });
    // eve is a member of OTHER: her report under OTHER claiming m-y is accepted there, then her activity frame for m-y
    await protocol.handle("eve", { ...report("m-y", [{ login: "eve", hives: [OTHER] }]), activity: spoof });
    expect(await protocol.handle("eve", frame("m-y", spoof))).toEqual([]);
    expect(store.activityRows(HIVE)[0]!.activity.children).toEqual([]);
    expect(store.activityRows(OTHER)[0]!.activity.children).toHaveLength(1);
  });

  it("a login that is a member of no served hive is refused, and its activity is not kept", async () => {
    const out = await protocol.handle("stranger", frame("m9", activity()));
    expect(out).toEqual([{ type: "protocol-error", about: "activity", error: "stranger is not a member of a hive on this hub" }]);
    expect(store.activityRows(HIVE)).toEqual([]);
    expect(activityEvents).toBe(0);
  });

  it("a report carries its activity, which is kept; a report from an older core keeps what was there", async () => {
    await protocol.handle("tk", { ...report("m1", [{ login: "tk" }]), activity: activity() });
    expect(store.activityRows(HIVE)[0]!.activity.children).toHaveLength(1);
    await protocol.handle("tk", report("m1", [{ login: "tk" }]));
    expect(store.activityRows(HIVE)[0]!.activity.children).toHaveLength(1);
  });

  it("a report none of whose hives the login is a member of keeps no activity", async () => {
    await protocol.handle("eve", { ...report("m2", [{ login: "eve", hives: [HIVE] }]), activity: activity() });
    expect(store.activityRows(HIVE)).toEqual([]);
  });
});

// #689: which accounts cannot push workflow files, from each machine's report into `live` and the view
describe("accounts without the workflow scope", () => {
  const scoped = (machineId: string, accounts: { login: string; workflowScope?: boolean | null; live?: boolean }[]): ReportMsg => ({
    ...report(machineId, accounts),
    accounts: accounts.map((a) => ({ login: a.login, hives: [HIVE], live: a.live ?? true, usage: null, ...(a.workflowScope !== undefined ? { workflowScope: a.workflowScope } : {}) })),
  });
  const named = async () => {
    const live = await protocol.live(HIVE);
    expect((await protocol.view(HIVE)).noWorkflowScope).toEqual(live.noWorkflowScope);
    return live.noWorkflowScope;
  };
  const send = async (login: string, msg: ReportMsg) => expect(errors(await protocol.handle(login, msg))).toEqual([]);

  it("names each account reporting false, sorted and lower-cased; true and null clear it", async () => {
    expect(await named()).toEqual([]);
    await send("tk", scoped("m1", [{ login: "TK", workflowScope: false }]));
    await send("sam", scoped("m2", [{ login: "sam", workflowScope: false, live: false }]));
    expect(await named()).toEqual(["sam", "tk"]);
    await send("tk", scoped("m1", [{ login: "tk", workflowScope: true }]));
    await send("sam", scoped("m2", [{ login: "sam", workflowScope: null }]));
    expect(await named()).toEqual([]);
  });

  it("keeps the last answer: a report without the field, a silent machine, the machine's other account, and a hub restart", async () => {
    await send("tk", scoped("m1", [{ login: "tk", workflowScope: false }]));
    await send("tk", report("m1", [{ login: "tk" }]));
    expect(await named()).toEqual(["tk"]);
    await send("sam", scoped("m1", [{ login: "sam", workflowScope: true }]));
    expect(await named()).toEqual(["tk"]);
    now += 2 * STALE_MS;
    expect(await named()).toEqual(["tk"]);
    make(true);
    expect(await named()).toEqual(["tk"]);
  });

  it("takes no answer from a machine that does not hold the account's claim", async () => {
    await protocol.handle("tk", { type: "claim", login: "tk", machineId: "m1" });
    await send("tk", scoped("m1", [{ login: "tk", workflowScope: false }]));
    await send("tk", scoped("m9", [{ login: "tk", workflowScope: true }]));
    expect(await named()).toEqual(["tk"]);
  });

  it("takes no answer about an account from another member's report, with or without a claim", async () => {
    await send("tk", scoped("m1", [{ login: "sam", workflowScope: false }]));
    expect(await named()).toEqual([]);
    await protocol.handle("sam", { type: "claim", login: "sam", machineId: "m2" });
    await send("sam", scoped("m2", [{ login: "sam", workflowScope: false }]));
    await send("tk", scoped("m2", [{ login: "sam", workflowScope: true }]));
    expect(await named()).toEqual(["sam"]);
  });

  it("drops a login that left the hive, and keeps it while membership cannot be checked", async () => {
    await send("sam", scoped("m2", [{ login: "sam", workflowScope: false }]));
    membershipDown = true;
    expect(await named()).toEqual(["sam"]);
    membershipDown = false;
    members.get(HIVE)!.delete("sam");
    expect(await named()).toEqual([]);
  });

  it("keeps one hive's answer out of another's", async () => {
    await send("tk", scoped("m1", [{ login: "tk", workflowScope: false }]));
    expect((await protocol.live(OTHER)).noWorkflowScope).toEqual([]);
  });
});
