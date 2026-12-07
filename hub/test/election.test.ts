import { describe, expect, it } from "vitest";
import { DEFAULT_ACCOUNT } from "../src/server/hives/decisions.js";
import { HANDBACK_MS, SKIP_MS, elect, newElectionMemory, type LiveAccount } from "../src/server/hives/election.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { HubDb } from "../src/server/db.js";

const NOW = 1_000_000_000_000;
const accounts = { a: { succession: 1, paused: false, maxWorkers: null, limits: {} }, b: { succession: 2, paused: false, maxWorkers: null, limits: {} } };
const acct = (login: string, extra: Partial<LiveAccount> = {}): LiveAccount => ({ login, machineId: `m-${login}`, usage: null, a04Fail: null, ...extra });
const use = (fiveHour: number | null, weekly: number | null, at = NOW) => ({ at, fiveHour, weekly });
const run = (live: LiveAccount[], current: ReturnType<typeof elect>, now: number, memory = newElectionMemory(), acc: Record<string, typeof accounts.a> = accounts) =>
  elect(live, acc, current, now, DEFAULT_ACCOUNT, memory);

describe("election skips", () => {
  const H = 3600_000;
  const acc80 = { ...accounts, a: { ...accounts.a, limits: { weeklyStop: 80 } } };
  it("does not skip weekly use over the stop when the reset is inside the resetSpendHours grace", () => {
    const u = { ...use(0, 85), weeklyResetsAt: NOW + 10 * H };
    expect(run([acct("a", { usage: u }), acct("b")], null, NOW, newElectionMemory(), acc80)).toMatchObject({ login: "a", why: "succession" });
  });
  it("skips weekly use over the stop when the reset is beyond the grace", () => {
    const u = { ...use(0, 85), weeklyResetsAt: NOW + 30 * H };
    expect(run([acct("a", { usage: u }), acct("b")], null, NOW, newElectionMemory(), acc80)?.login).toBe("b");
  });
  it("does not skip a 5-hour window whose reset has passed", () => {
    const u = { ...use(95, 0), fiveHourResetsAt: NOW - 1000 };
    expect(run([acct("a", { usage: u }), acct("b")], null, NOW)).toMatchObject({ login: "a", why: "succession" });
  });
  it("skips when the 5-hour reset is still ahead, and treats absent or null resets as unknown", () => {
    expect(run([acct("a", { usage: { ...use(95, 0), fiveHourResetsAt: NOW + H } }), acct("b")], null, NOW)?.login).toBe("b");
    expect(run([acct("a", { usage: { ...use(95, 0), fiveHourResetsAt: null } }), acct("b")], null, NOW)?.login).toBe("b");
    expect(run([acct("a", { usage: use(0, 85) }), acct("b")], null, NOW, newElectionMemory(), acc80)?.login).toBe("b");
  });
  it("skips an account at its 5-hour stop", () => {
    const tm = run([acct("a", { usage: use(95, 0) }), acct("b")], null, NOW);
    expect(tm).toEqual({ login: "b", machineId: "m-b", since: NOW, why: "a at its 5-hour stop (95% >= 90%)" });
  });
  it("skips an account at its weekly stop, using its own limit", () => {
    const acc = { ...accounts, a: { ...accounts.a, limits: { weeklyStop: 80 } } };
    const tm = run([acct("a", { usage: use(0, 85) }), acct("b")], null, NOW, newElectionMemory(), acc);
    expect(tm?.login).toBe("b");
    expect(tm?.why).toBe("a at its weekly stop (85% >= 80%)");
  });
  it("skips an account whose A04 FAILs", () => {
    const tm = run([acct("a", { a04Fail: "no login" }), acct("b")], null, NOW);
    expect(tm?.why).toBe("a's session FAILs A04: no login");
    expect(tm?.login).toBe("b");
  });
  it("ignores stale usage", () => {
    expect(run([acct("a", { usage: use(99, 99, NOW - 30 * 60_000) }), acct("b")], null, NOW)).toMatchObject({ login: "a", why: "succession" });
  });
  it("still skips a paused account", () => {
    const acc = { ...accounts, a: { ...accounts.a, paused: true } };
    expect(run([acct("a"), acct("b")], null, NOW, newElectionMemory(), acc)?.login).toBe("b");
  });
  it("falls back to succession when every live account is at a stop", () => {
    const tm = run([acct("a", { usage: use(95, 0) }), acct("b", { a04Fail: "x" })], null, NOW);
    expect(tm).toMatchObject({ login: "a", why: "succession; every live account is at a stop or failing" });
  });
});

describe("election hysteresis", () => {
  const holder = { login: "b", machineId: "m-b", since: 1 };
  it("keeps a sitting TM until it has been ineligible for two ticks, however many elections run meanwhile", () => {
    const mem = newElectionMemory();
    const cur = { login: "a", machineId: "m-a", since: 1 };
    const live = [acct("a", { usage: use(95, 0) }), acct("b")];
    expect(run(live, cur, NOW, mem)).toBe(cur);
    expect(run(live, cur, NOW + 1000, mem)).toBe(cur);
    expect(run(live, cur, NOW + SKIP_MS - 1, mem)).toBe(cur);
    expect(run(live, cur, NOW + SKIP_MS, mem)).toEqual({ login: "b", machineId: "m-b", since: NOW + SKIP_MS, why: "a at its 5-hour stop (95% >= 90%)" });
  });
  it("restarts the grace when a sitting TM recovers in between", () => {
    const mem = newElectionMemory();
    const cur = { login: "a", machineId: "m-a", since: 1 };
    const bad = [acct("a", { a04Fail: "x" }), acct("b")];
    run(bad, cur, NOW, mem);
    expect(run([acct("a"), acct("b")], cur, NOW + 1000, mem)).toBe(cur);
    expect(run(bad, cur, NOW + SKIP_MS, mem)).toBe(cur);
    expect(run(bad, cur, NOW + 2 * SKIP_MS, mem)?.login).toBe("b");
  });
  it("keeps a sitting TM when nobody is eligible", () => {
    const cur = { login: "b", machineId: "m-b", since: 1 };
    const live = [acct("a", { usage: use(95, 0) }), acct("b", { a04Fail: "x" })];
    const mem = newElectionMemory();
    expect(run(live, cur, NOW, mem)).toBe(cur);
    expect(run(live, cur, NOW + 10 * SKIP_MS, mem)).toBe(cur);
  });
  it("hands back only after ten minutes of continuous eligibility, and the timer resets", () => {
    const mem = newElectionMemory();
    const bad = [acct("a", { a04Fail: "x" }), acct("b")];
    const good = [acct("a"), acct("b")];
    run(bad, holder, NOW, mem);
    expect(run(good, holder, NOW + 1000, mem)).toBe(holder);
    expect(run(good, holder, NOW + 1000 + HANDBACK_MS - 1, mem)).toBe(holder);
    // goes ineligible again: the clock starts over
    run(bad, holder, NOW + HANDBACK_MS, mem);
    expect(run(good, holder, NOW + HANDBACK_MS + 1000, mem)).toBe(holder);
    expect(run(good, holder, NOW + HANDBACK_MS + 1000 + HANDBACK_MS - 1, mem)).toBe(holder);
    expect(run(good, holder, NOW + HANDBACK_MS + 1000 + HANDBACK_MS, mem)).toMatchObject({ login: "a", why: "a recovered" });
  });
  it("replaces a holder that is no longer live at once", () => {
    expect(run([acct("a")], holder, NOW)).toMatchObject({ login: "a", why: "succession" });
  });
});

describe("TM why in the live store", () => {
  it("round-trips, and is absent when none was recorded", () => {
    const store = new LiveStore(new HubDb(":memory:").raw);
    store.setTm("h", { login: "a", machineId: "m", since: 5, why: "a recovered" });
    expect(store.tm("h")).toEqual({ login: "a", machineId: "m", since: 5, why: "a recovered" });
    store.setTm("h", { login: "a", machineId: "m", since: 6 });
    expect(store.tm("h")).toEqual({ login: "a", machineId: "m", since: 6 });
  });
});
