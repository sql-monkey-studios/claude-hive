import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { sanitizeTm, TmStore } from "../src/server/tmstate.js";
import { BEACON_STALE_SEC, TM_STATE_STALE_SEC, type AccountState } from "../src/shared/types.js";

const NOW = 1_800_000_000;
const record = (over: Record<string, unknown> = {}) => ({
  v: 1, repo: "o/pf", holder: "tom", tickAt: NOW - 120, ticketMaker: "full", nudgeMinutes: 30,
  lastAction: { text: "assigned #1 to bob: no taker", at: NOW - 300 },
  activity: { text: "reviewing PR 8", at: NOW - 200 },
  unassigned: [{ number: 3, title: "Three", reason: "no account has headroom", offeredTo: "carol", offeredAt: NOW - 1800, firstSeenAt: NOW - 3600 }],
  reviewQueue: [{ pr: 7, title: "Fix", state: "review blocked", holder: "bob", ageSec: 7200, author: "bob" }],
  asks: [{ from: "bob", text: "[q1] can I merge?", ageSec: 600 }],
  decisions: [{ at: NOW - 300, ticket: 1, to: "bob", reason: "headroom" }],
  workers: [{ handle: "bob", atStop: false, assigned: 2, ready: 1, reason: null }, { handle: "carol", atStop: null, assigned: 0, ready: 0, reason: "session down?" }],
  ...over,
});
const acct = (handle: string, at: number | null, over: Partial<AccountState> = {}): AccountState => ({
  handle, displayName: handle, role: "dev", lastSeen: at, online: true, active: true,
  usage: at === null ? null : { fiveHour: 10, fiveHourReset: null, weekly: 40, weeklyReset: null, agents: 2, at, mode: null, pace: null, paceWhy: null, lastWindow: null, ticketMaker: null },
  ...over,
});

describe("sanitizeTm", () => {
  it("accepts a TM record and turns ages into absolute times", () => {
    const r = sanitizeTm(record(), NOW)!;
    expect(r.holder).toBe("tom");
    expect(r.reviewQueue[0].since).toBe(NOW - 120 - 7200);
    expect(r.asks[0].since).toBe(NOW - 120 - 600);
    expect(r.unassigned[0]).toMatchObject({ number: 3, offeredTo: "carol" });
  });

  it("rejects junk and a missing holder or tick", () => {
    expect(sanitizeTm(null, NOW)).toBeNull();
    expect(sanitizeTm("x", NOW)).toBeNull();
    expect(sanitizeTm(record({ holder: "bad handle!" }), NOW)).toBeNull();
    expect(sanitizeTm(record({ tickAt: "now" }), NOW)).toBeNull();
  });

  it("caps rows, trims text, scrubs numbers and clamps a tick from the future", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ number: i, title: "t", reason: "r" }));
    const r = sanitizeTm(record({ unassigned: many, tickAt: NOW + 9999, lastAction: { text: `ssn 123-45-6789 ${"x".repeat(500)}`, at: 1 } }), NOW)!;
    expect(r.unassigned).toHaveLength(20);
    expect(r.tickAt).toBe(NOW);
    expect(r.lastAction!.text).not.toContain("123-45-6789");
    expect(r.lastAction!.text.length).toBeLessThanOrEqual(220);
  });

  it("drops a ticket-maker value that is not a mode", () => {
    expect(sanitizeTm(record({ ticketMaker: "on" }), NOW)!.ticketMaker).toBeNull();
  });
});

describe("TmStore", () => {
  const make = (now = { t: NOW }) => {
    const db = new Database(":memory:");
    return { db, now, store: new TmStore(db, () => now.t) };
  };

  it("has no context only when the game has no TM; before the TM reports, the hub's own view is served (issue #250)", () => {
    const { store } = make();
    expect(store.context("pf", [], null)).toBeNull();
    const c = store.context("pf", [acct("tom", NOW - 60, { role: "triagemaster" }), acct("bob", NOW - 60)], "tom")!;
    expect(c).toMatchObject({ holder: "tom", reported: false, tickAt: null, tickAgeSec: null, stale: true, unassigned: [], otherReporter: null });
    expect(c.workers.map((w) => w.handle)).toEqual(["tom", "bob"]);
  });

  it("builds context.tm: ages move with the clock and workers carry the hub's own beacon reading", () => {
    const { store, now } = make();
    expect(store.put("pf", record())).toBe(true);
    now.t = NOW + 60;
    const accounts = [acct("tom", NOW - 60, { role: "triagemaster" }), acct("bob", NOW - 600), acct("carol", NOW - BEACON_STALE_SEC - 5), acct("dave", null)];
    const c = store.context("pf", accounts, "tom")!;
    expect(c).toMatchObject({ holder: "tom", tickAgeSec: 180, stale: false, ticketMaker: "full", nudgeMinutes: 30 });
    expect(c.lastAction).toEqual({ text: "assigned #1 to bob: no taker", at: NOW - 300, ageSec: 360 });
    expect(c.activity!.text).toBe("reviewing PR 8");
    expect(c.unassigned[0]).toMatchObject({ number: 3, reason: "no account has headroom", offeredTo: "carol", offeredAt: NOW - 1800 });
    expect(c.reviewQueue[0]).toMatchObject({ pr: 7, holder: "bob", state: "review blocked", ageSec: 7200 + 120 + 60 });
    expect(c.asks[0]).toMatchObject({ from: "bob", ageSec: 600 + 120 + 60 });
    expect(c.decisions[0]).toMatchObject({ ticket: 1, to: "bob" });
    const w = Object.fromEntries(c.workers.map((x) => [x.handle, x]));
    expect(w.bob).toMatchObject({ beaconAgeSec: 660, beaconStale: false, assigned: 2, ready: 1, weeklyUsed: 40 });
    expect(w.carol).toMatchObject({ beaconStale: true, reason: "session down?" });
    expect(w.dave).toMatchObject({ beaconAgeSec: null, beaconStale: true });
    expect(w.tom.role).toBe("triagemaster");
  });

  it("flags a record whose tick is old as stale", () => {
    const { store, now } = make();
    store.put("pf", record());
    now.t = NOW + TM_STATE_STALE_SEC + 200;
    expect(store.context("pf", [], "tom")!.stale).toBe(true);
  });

  it("serves a report only while its holder is still the game's triagemaster", () => {
    const { store } = make();
    store.put("pf", record());
    expect(store.context("pf", [], "tom")).not.toBeNull();
    expect(store.context("pf", [], "TOM")).not.toBeNull();
    // the role moved: tom's record is not passed off as bob's; bob gets the hub's own view and the context says who did report
    expect(store.context("pf", [], "bob")).toMatchObject({ holder: "bob", reported: false, otherReporter: "tom", unassigned: [] });
    expect(store.context("pf", [], null)).toBeNull();
  });

  it("passes the idle-with-work flag through, and does not call the ticking TM's own hourly beacon stale", () => {
    const { store, now } = make();
    store.put("pf", record({ workers: [{ handle: "bob", idleWithWork: true, assigned: 3, ready: 3 }] }));
    const c = store.context("pf", [acct("tom", NOW - 3000), acct("bob", NOW - 100)], "tom")!;
    expect(c.workers.find((w) => w.handle === "bob")!.idleWithWork).toBe(true);
    expect(c.workers.find((w) => w.handle === "tom")!.idleWithWork).toBe(false);
    now.t = NOW + 10;
    const old = store.context("pf", [acct("tom", NOW - BEACON_STALE_SEC - 100)], "tom")!;
    expect(old.workers[0].beaconStale).toBe(false); // fresh tick: it is alive
    now.t = NOW + TM_STATE_STALE_SEC + 500;
    expect(store.context("pf", [acct("tom", NOW - BEACON_STALE_SEC - 100)], "tom")!.workers[0].beaconStale).toBe(true);
  });

  it("keeps a report from an account the hub does not call the TM, per holder, so a role flip never loses it (issue #250)", () => {
    const { store, db } = make();
    store.put("pf", record({ holder: "bob", tickAt: NOW - 30 }));
    store.put("pf", record({ holder: "tom", tickAt: NOW - 100 }));
    expect(store.context("pf", [], "tom")).toMatchObject({ holder: "tom", reported: true, tickAt: NOW - 100 });
    expect(store.context("pf", [], "bob")).toMatchObject({ holder: "bob", reported: true, tickAt: NOW - 30 });
    expect(new TmStore(db, () => NOW).context("pf", [], "bob")!.reported).toBe(true);
  });

  it("carries over a row of the old one-row-per-project table", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE tm_state (project TEXT PRIMARY KEY, json TEXT NOT NULL, received INTEGER NOT NULL)");
    db.prepare("INSERT INTO tm_state VALUES (?, ?, ?)").run("pf", JSON.stringify(sanitizeTm(record(), NOW)), NOW);
    expect(new TmStore(db, () => NOW).context("pf", [], "tom")).toMatchObject({ reported: true, holder: "tom" });
  });

  it("stalls come from the current TM's report only", () => {
    const { store } = make();
    store.put("pf", record({ workers: [{ handle: "bob", idleWithWork: true, reason: "x" }] }));
    expect(store.stalls("pf", "tom")).toEqual([{ handle: "bob", reason: "x" }]);
    expect(store.stalls("pf", "bob")).toEqual([]);
  });

  it("keeps the newest tick from a holder and replaces on a new holder", () => {
    const { store } = make();
    expect(store.put("pf", record({ tickAt: NOW - 10 }))).toBe(true);
    expect(store.put("pf", record({ tickAt: NOW - 500 }))).toBe(false);
    expect(store.context("pf", [], "tom")!.tickAt).toBe(NOW - 10);
    expect(store.put("pf", record({ holder: "bob", tickAt: NOW - 500 }))).toBe(true);
    expect(store.context("pf", [], "bob")).toMatchObject({ holder: "bob", reported: true });
    expect(store.put("pf", { nonsense: true })).toBe(false);
  });

  it("survives a restart", () => {
    const { db, store } = make();
    store.put("pf", record());
    const again = new TmStore(db, () => NOW);
    expect(again.context("pf", [], "tom")!.holder).toBe("tom");
  });
});
