import { describe, expect, it } from "vitest";
import { runChecks } from "../src/checks/rules.js";
import { gatherFacts } from "../src/checks/gather.js";
import { loadMachine } from "../src/config/load.js";
import type { MachineAccount } from "../src/shared/config.js";
import { tick } from "../src/daemon.js";
import { out } from "../src/io/fake.js";
import type { HttpRequest } from "../src/io/types.js";
import { err, ok } from "../src/result.js";
import {
  accessToken,
  keychainServices,
  parseUsageBody,
  paceFor,
  promptUsages,
  readUsage,
  refreshUsage,
  USAGE_FUTURE_MS,
  USAGE_REFRESH_MS,
  USAGE_URL,
  usageCheck,
  usageFile,
  usageReport,
  writePeerUsage,
} from "../src/usage.js";
import { loadHive } from "../src/config/load.js";
import { HIVE, HOME, P, claudeCreds, hiveFiles, usageBody, world } from "./helpers.js";

const ALICE: MachineAccount = { login: "alice", claudeConfigDir: "~/.claude", hives: [HIVE] };
const MIN = 60_000;

/** record every request's headers; the fake Io otherwise only sees method and url */
function spyHttp(io: ReturnType<typeof world>) {
  const seen: HttpRequest[] = [];
  const inner = io.http;
  io.http = async (url, req) => {
    seen.push(req);
    return inner(url, req);
  };
  return seen;
}

describe("usage snapshot: the daemon's single producer", () => {
  it("reads the endpoint with the account's own login and writes cache/usage.<login>.json", async () => {
    const io = world();
    const r = await refreshUsage(io, P, ALICE);
    expect(r.ok).toBe(true);
    const u = readUsage(io, P, "alice");
    expect(u).toEqual({
      ok: true,
      error: null,
      snapshot: { at: io.now(), fiveHour: { usedPct: 42, resetsAt: Date.parse("2026-12-04T14:00:00.123Z") }, weekly: { usedPct: 30, resetsAt: Date.parse("2026-12-08T09:00:00.500Z") } },
    });
    expect(io.files.has(usageFile(P, "alice"))).toBe(true);
  });

  it("asks the endpoint at most every 5 minutes", async () => {
    const io = world();
    await refreshUsage(io, P, ALICE);
    io.setNow(io.now() + USAGE_REFRESH_MS - 1000);
    await refreshUsage(io, P, ALICE);
    expect(io.calls.filter((c) => c.startsWith("HTTP GET")).length).toBe(1);
    io.setNow(io.now() + 1000);
    await refreshUsage(io, P, ALICE);
    expect(io.calls.filter((c) => c.startsWith("HTTP GET")).length).toBe(2);
  });

  it("hive-usage.sh: the token is never on a command line or in the file, only in the Authorization header", async () => {
    const io = world();
    const seen = spyHttp(io);
    await refreshUsage(io, P, ALICE);
    expect(seen[0]?.headers).toMatchObject({ Authorization: "Bearer sk-ant-oat-SECRET", "anthropic-beta": "oauth-2025-04-20" });
    expect(io.calls.join("\n")).not.toContain("SECRET");
    for (const v of io.files.values()) expect(v).not.toContain("SECRET");
  });

  it("hive-usage.sh: an expired login is not refreshed (refresh tokens rotate and would log Claude Code out)", async () => {
    const io = world();
    await refreshUsage(io, P, ALICE);
    io.setNow(io.now() + 10 * MIN);
    io.on("security find-generic-password", out(claudeCreds({ expiresAt: io.now() - 1 })));
    const r = await refreshUsage(io, P, ALICE);
    expect(r.ok && r.value.error).toMatch(/expired at .*\(the hive never does: refresh tokens rotate/);
    // no request, no token endpoint, no write to the login; the last good numbers stay with their own time
    expect(io.calls.filter((c) => c.startsWith("HTTP")).length).toBe(1);
    expect(io.calls.some((c) => /add-generic-password|delete-generic-password/.test(c))).toBe(false);
    const u = readUsage(io, P, "alice");
    expect(u.ok && u.snapshot.at).toBe(io.now() - 10 * MIN);
  });

  it("a failed read keeps the last good numbers and says why; A03 FAILs once they are 30 min old", async () => {
    const io = world();
    await refreshUsage(io, P, ALICE);
    io.on(`HTTP GET ${USAGE_URL}`, out("", 429));
    io.setNow(io.now() + 31 * MIN);
    await refreshUsage(io, P, ALICE);
    const u = readUsage(io, P, "alice");
    expect(u.ok && u.error).toBe("usage endpoint answered HTTP 429");
    expect(usageCheck("alice", u, io.now())).toMatchObject({ status: "FAIL", detail: "usage snapshot is 31 min old; last refresh failed: usage endpoint answered HTTP 429" });
  });

  it("an endpoint that cannot be reached, or answers nonsense, is an error with the reason", async () => {
    const io = world();
    io.on(`HTTP GET ${USAGE_URL}`, { ok: false, error: "ETIMEDOUT" });
    expect((await refreshUsage(io, P, ALICE)).ok && readUsage(io, P, "alice")).toMatchObject({ ok: false, why: "missing", error: expect.stringContaining("ETIMEDOUT") });
    io.setNow(io.now() + USAGE_REFRESH_MS);
    io.on(`HTTP GET ${USAGE_URL}`, out("<html>"));
    await refreshUsage(io, P, ALICE);
    expect(readUsage(io, P, "alice")).toMatchObject({ ok: false, error: expect.stringContaining("not JSON") });
  });

  it("macOS: a missing keychain item falls through to <claudeConfigDir>/.credentials.json", async () => {
    const io = world({ [`${HOME}/.claude/.credentials.json`]: claudeCreds({ token: "from-file" }) });
    io.on("security find-generic-password", out("", 44, "security: The specified item could not be found in the keychain."));
    const seen = spyHttp(io);
    await refreshUsage(io, P, ALICE);
    expect(seen[0]?.headers?.Authorization).toBe("Bearer from-file");
  });

  it("macOS: a keychain that refuses is an error, not 'not signed in'", async () => {
    const io = world({ [`${HOME}/.claude/.credentials.json`]: claudeCreds() });
    io.on("security find-generic-password", out("", 51, "security: User interaction is not allowed."));
    await refreshUsage(io, P, ALICE);
    expect(readUsage(io, P, "alice")).toMatchObject({ ok: false, error: expect.stringContaining("exited 51: security: User interaction is not allowed.") });
    expect(io.calls.some((c) => c.startsWith("HTTP"))).toBe(false);
  });

  it("no login anywhere says where it looked and how to sign in", async () => {
    const io = world();
    io.on("security find-generic-password", out("", 44));
    await refreshUsage(io, P, { ...ALICE, claudeConfigDir: "~/.claude-alt" });
    const u = readUsage(io, P, "alice");
    expect(!u.ok && u.error).toMatch(/no Claude Code login for alice \(looked in keychain "Claude Code-credentials-[0-9a-f]{8}", \/home\/me\/\.claude-alt\/\.credentials\.json\): sign in with CLAUDE_CONFIG_DIR=~\/\.claude-alt claude/);
  });

  it("each account's own login: a non-default config dir has its own keychain item", () => {
    const io = world();
    expect(keychainServices(io, "~/.claude")).toEqual([expect.stringMatching(/^Claude Code-credentials-[0-9a-f]{8}$/), "Claude Code-credentials"]);
    const other = keychainServices(io, "~/.claude-bob");
    expect(other).toHaveLength(1);
    expect(other[0]).not.toBe(keychainServices(io, "~/.claude")[0]);
  });

  it("Linux and Windows read .credentials.json only", async () => {
    const io = world({ [`${HOME}/.claude/.credentials.json`]: claudeCreds() });
    io.platform = "linux";
    await refreshUsage(io, P, ALICE);
    expect(io.calls.some((c) => c.startsWith("security"))).toBe(false);
    expect(readUsage(io, P, "alice").ok).toBe(true);
  });

  it("credentials without a token are an error", () => {
    expect(accessToken("{}", 0)).toMatchObject({ ok: false, error: expect.stringContaining("no OAuth access token") });
    expect(accessToken("nope", 0)).toMatchObject({ ok: false, error: expect.stringContaining("not valid JSON") });
    expect(accessToken(claudeCreds({ expiresAt: 0 }), 5)).toEqual(ok("sk-ant-oat-SECRET"));
  });
});

describe("parsing the endpoint's answer", () => {
  it("hive-rate.sh: resets_at is an ISO string with fractions and an offset, not epoch seconds", () => {
    const s = parseUsageBody(usageBody({ r5: "2026-12-04T09:00:00.999+00:00", r7: "2026-12-08T04:00:00-05:00" }), 1);
    expect(s.ok && s.value.fiveHour.resetsAt).toBe(Date.parse("2026-12-04T09:00:00.999Z"));
    expect(s.ok && s.value.weekly.resetsAt).toBe(Date.parse("2026-12-08T09:00:00Z"));
  });
  it("epoch seconds are accepted too", () => {
    const s = parseUsageBody(JSON.stringify({ five_hour: { utilization: 3, resets_at: 1764849600 } }), 1);
    expect(s.ok && s.value.fiveHour.resetsAt).toBe(1764849600_000);
  });
  it("utilization is floored, like the old jq", () => {
    const s = parseUsageBody(usageBody({ five: 99.9, week: 0.2 }), 1);
    expect(s.ok && [s.value.fiveHour.usedPct, s.value.weekly.usedPct]).toEqual([99, 0]);
  });
  it("a reset at the epoch (1970) means no window has started", () => {
    const s = parseUsageBody(usageBody({ r5: "1970-01-01T00:00:00Z" }), 1);
    expect(s.ok && s.value.fiveHour.resetsAt).toBeNull();
  });
  it("a window that is null is no data, not zero", () => {
    const s = parseUsageBody(JSON.stringify({ five_hour: null, seven_day: { utilization: null, resets_at: null } }), 1);
    expect(s.ok && s.value).toEqual({ at: 1, fiveHour: { usedPct: null, resetsAt: null }, weekly: { usedPct: null, resetsAt: null } });
  });
  it("an answer of another shape is an error, never an empty snapshot", () => {
    expect(parseUsageBody("{}", 1).ok).toBe(false);
    expect(parseUsageBody(JSON.stringify({ five_hour: { utilization: "lots" } }), 1).ok).toBe(false);
    expect(parseUsageBody(JSON.stringify({ five_hour: { utilization: 3, resets_at: "soon" } }), 1).ok).toBe(false);
  });
});

describe("check A03: usage snapshot under 30 min old", () => {
  const at = (ageMin: number) => ({ ok: true as const, error: null, snapshot: { at: 100 * MIN - ageMin * MIN, fiveHour: { usedPct: 1, resetsAt: null }, weekly: { usedPct: 2, resetsAt: null } } });
  const now = 100 * MIN;
  it("PASS under 30 min, FAIL at 30", () => {
    expect(usageCheck("alice", at(29), now)).toMatchObject({ id: "A03", scope: "account:alice", status: "PASS", detail: "5h 1%, weekly 2%, 29 min old" });
    expect(usageCheck("alice", at(30), now)).toMatchObject({ status: "FAIL", detail: "usage snapshot is 30 min old" });
  });
  it("missing or unreadable is UNKNOWN", () => {
    expect(usageCheck("alice", { ok: false, why: "missing", error: "no usage snapshot yet" }, now).status).toBe("UNKNOWN");
    expect(usageCheck("alice", { ok: false, why: "unreadable", error: "bad" }, now).status).toBe("UNKNOWN");
    expect(usageCheck("alice", undefined, now).status).toBe("UNKNOWN");
  });
  it("a snapshot with no rate-limit data, or from the future, is UNKNOWN", () => {
    const none = { ok: true as const, error: null, snapshot: { at: now, fiveHour: { usedPct: null, resetsAt: null }, weekly: { usedPct: null, resetsAt: null } } };
    expect(usageCheck("alice", none, now)).toMatchObject({ status: "UNKNOWN", detail: "usage snapshot has no rate-limit data" });
    expect(usageCheck("alice", at(-10), now)).toMatchObject({ status: "UNKNOWN", detail: expect.stringContaining("clock is wrong") });
  });
  it("a corrupt file is UNKNOWN (unreadable)", () => {
    const io = world({ [usageFile(P, "alice")]: "{" });
    expect(readUsage(io, P, "alice")).toMatchObject({ ok: false, why: "unreadable" });
    io.writeFile(usageFile(P, "alice"), JSON.stringify({ version: 1, snapshot: { at: "x" }, error: null }));
    expect(readUsage(io, P, "alice")).toMatchObject({ ok: false, why: "unreadable" });
  });
  it("runs every tick for every account on the machine", async () => {
    const io = world(hiveFiles());
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", { node: "n", cli: "c", logFile: "l" }));
    expect(rs.filter((r) => r.id === "A03")).toEqual([{ id: "A03", scope: "account:alice", status: "UNKNOWN", detail: expect.stringContaining("no usage snapshot yet") }]);
  });
});

describe("the daemon tick", () => {
  const opts = { release: "v2.0.0", bootTarget: { node: "n", cli: "c", logFile: "l" }, launchers: [], coexist: true };
  it("refreshes every account's usage and the throttle, so A03 passes", async () => {
    const io = world(hiveFiles());
    const s = await tick(io, P, opts);
    expect(s.results.find((r) => r.id === "A03")).toMatchObject({ status: "PASS" });
    expect(io.files.has(`${HOME}/.claude-hive/cache/throttle.json`)).toBe(true);
  });
  it("logs a failed usage read in the tick's actions", async () => {
    const io = world(hiveFiles());
    io.on(`HTTP GET ${USAGE_URL}`, out("", 401));
    const s = await tick(io, P, opts);
    expect(s.actions).toContain("usage alice: usage endpoint answered HTTP 401");
    expect(s.results.find((r) => r.id === "A03")?.status).toBe("UNKNOWN");
  });
  it("logs a failed read even when the clock moves during the tick, and only on the tick that tried (#352 review)", async () => {
    const io = world(hiveFiles());
    io.on(`HTTP GET ${USAGE_URL}`, out("", 401));
    // a real clock: every reading is a little later than the one before (the remnant scan, the keychain and the
    // earlier accounts' reads all take time between tick()'s start and this account's read)
    const base = io.now;
    let ticks = 0;
    io.now = () => base() + ticks++ * 250;
    const s = await tick(io, P, opts);
    expect(s.actions).toContain("usage alice: usage endpoint answered HTTP 401");
    // the next tick, a minute on, does not read again (every 5 min) and so does not log the same failure again
    io.setNow(io.now() + 60_000);
    const s2 = await tick(io, P, opts);
    expect(s2.actions.filter((a) => a.startsWith("usage alice:"))).toEqual([]);
  });
});

describe("usage in the hub report and pace for an account", () => {
  it("the report carries the snapshot's time and percentages, or null without one", async () => {
    const io = world();
    await refreshUsage(io, P, ALICE);
    expect(usageReport(readUsage(io, P, "alice"))).toEqual({ at: io.now(), fiveHour: 42, weekly: 30, fiveHourResetsAt: 1796392800123, weeklyResetsAt: 1796720400500 });
    expect(usageReport({ ok: false, why: "missing", error: "" })).toBeNull();
  });
  it("paceFor reads the snapshot, the account's limits from the config repo and the throttle", async () => {
    const io = world(hiveFiles({ [`${P.config(HIVE)}/accounts/alice.json`]: JSON.stringify({ succession: 1, maxWorkers: 2, limits: { fiveHourStop: 40 } }) }));
    const cfg = loadHive(io, P, HIVE);
    if (!cfg.ok) throw new Error(cfg.error);
    await refreshUsage(io, P, ALICE);
    // 42% used is over alice's own 40% 5-hour stop; no tracker read yet, so ready is unknown, and the throttle never ran
    const p = paceFor(io, P, cfg.value, "alice", null);
    expect(p).toMatchObject({ stop: "five-hour", maxWorkers: 0, floor: 0 });
    expect(p.explain).toContain("machine unknown: machine throttle never sampled");
  });
});

// #390: a reserve takes work only while a regular account cannot; the peers' usage reaches this machine as the hub's copy
describe("reserve accounts: needed and hand-back from the peers' usage (#390)", () => {
  const hiveWith = (bob: Record<string, unknown> = { succession: 2 }) =>
    world(
      hiveFiles({
        [`${P.config(HIVE)}/accounts/res.json`]: JSON.stringify({ succession: 9, limits: { reserve: 1 } }),
        [`${P.config(HIVE)}/accounts/bob.json`]: JSON.stringify(bob),
        [`${P.config(HIVE)}/accounts/carol.json`]: JSON.stringify({ succession: 3 }),
      }),
    );
  const load = (io: ReturnType<typeof world>) => {
    const c = loadHive(io, P, HIVE);
    if (!c.ok) throw new Error(c.error);
    return c.value;
  };
  /** the regular accounts' weekly use as this machine's cache holds it (fresh, 5-hour window open at 20%) */
  const reports = (io: ReturnType<typeof world>, weekly: Record<string, number>) =>
    writePeerUsage(
      io,
      P,
      Object.fromEntries(
        Object.entries(weekly).map(([login, w]) => [login, { at: io.now(), fiveHour: 20, weekly: w, fiveHourResetsAt: io.now() + 2 * 3600_000, weeklyResetsAt: io.now() + 4 * 86_400_000 }]),
      ),
      ["res"],
    );

  it("every regular account able: the reserve is idle and its hand-back goes to the one with the most weekly headroom", () => {
    const io = hiveWith();
    reports(io, { alice: 90, bob: 60, carol: 30 });
    expect(paceFor(io, P, load(io), "res", null)).toMatchObject({ reserve: true, reserveIdle: true, takeNew: false, floor: 0, handbackTo: "carol" });
  });
  it("a regular account at its weekly stop: the reserve is needed, takes tickets and hands nothing back", () => {
    const io = hiveWith({ succession: 2, limits: { weeklyStop: 50 } });
    reports(io, { alice: 20, bob: 60, carol: 30 });
    expect(paceFor(io, P, load(io), "res", null)).toMatchObject({ reserveIdle: false, takeNew: true, floor: 1, handbackTo: null });
  });
  it("a paused regular account is switched out, so the reserve is needed", () => {
    const io = hiveWith({ succession: 2, paused: true });
    reports(io, { alice: 20, bob: 60, carol: 30 });
    expect(paceFor(io, P, load(io), "res", null)).toMatchObject({ reserveIdle: false, takeNew: true });
  });
  it("a regular account with no usage on this machine is unable, so the reserve is needed", () => {
    const io = hiveWith();
    reports(io, { alice: 20, carol: 30 });
    expect(paceFor(io, P, load(io), "res", null)).toMatchObject({ reserveIdle: false, takeNew: true });
  });
  it("no regular account's usage at all: no decision, so the reserve takes nothing new and hands nothing back", () => {
    const io = hiveWith();
    expect(paceFor(io, P, load(io), "res", null)).toMatchObject({ reserveIdle: true, takeNew: false, handbackTo: null });
  });
  it("an account that is not a reserve never reads the peers' usage: needed and hand-back stay out of its pace", () => {
    const io = hiveWith();
    reports(io, { alice: 20, bob: 60, carol: 30 });
    expect(paceFor(io, P, load(io), "bob", null)).toMatchObject({ reserve: false, reserveIdle: false, takeNew: true, handbackTo: null });
  });
});

describe("usage in the session prompt (#330's placeholders)", () => {
  it("the session's own account always, others only with a snapshot on this machine", async () => {
    const io = world(hiveFiles({ [`${P.config(HIVE)}/accounts/bob.json`]: JSON.stringify({ succession: 2 }) }));
    const cfg = loadHive(io, P, HIVE);
    if (!cfg.ok) throw new Error(cfg.error);
    // no snapshot yet: alice's own pace is UNKNOWN (floor of one), never her configured max; bob is not listed
    let u = promptUsages(io, P, cfg.value, "alice");
    expect(Object.keys(u)).toEqual(["alice"]);
    expect(u.alice!.pace).toMatchObject({ state: "UNKNOWN", why: "missing", maxWorkers: 1 });
    await refreshUsage(io, P, ALICE);
    await refreshUsage(io, P, { ...ALICE, login: "bob", claudeConfigDir: "~/.claude-bob" });
    u = promptUsages(io, P, cfg.value, "alice");
    expect(Object.keys(u).sort()).toEqual(["alice", "bob"]);
    expect(u.bob!.usage.ok).toBe(true);
  });
});

// 2026-12-07: a machine saw only its own accounts' usage, so the TM read every peer as unknown and assigned them nothing
describe("peers' usage from the hub", () => {
  const peer = { at: 1000, fiveHour: 20, weekly: 40, fiveHourResetsAt: 5000, weeklyResetsAt: 9000 };
  it("writes a peer's last report where pace reads it, never over this machine's own account or a newer snapshot", () => {
    const io = world();
    expect(writePeerUsage(io, P, { bob: peer, alice: { ...peer, weekly: 99 } }, ["alice"])).toEqual({ ok: true, value: ["bob"] });
    const bob = readUsage(io, P, "bob");
    expect(bob.ok && bob.snapshot).toEqual({ at: 1000, fiveHour: { usedPct: 20, resetsAt: 5000 }, weekly: { usedPct: 40, resetsAt: 9000 } });
    expect(readUsage(io, P, "alice").ok).toBe(false);
    expect(writePeerUsage(io, P, { bob: { ...peer, at: 500, weekly: 1 } }, [])).toEqual({ ok: true, value: [] });
    const still = readUsage(io, P, "bob");
    expect(still.ok && still.snapshot.weekly.usedPct).toBe(40);
  });
  it("skips a peer stamped beyond the future tolerance, so a later correct report still lands", () => {
    const io = world();
    const now = io.now();
    const r = writePeerUsage(io, P, { bob: { ...peer, at: now + USAGE_FUTURE_MS + 1 }, carol: { ...peer, at: now } }, []);
    // the skew is reported (D05), not dropped silently, and the other peers still land
    expect(!r.ok && r.error).toContain("peer usage bob: stamped");
    expect(readUsage(io, P, "bob").ok).toBe(false);
    expect(readUsage(io, P, "carol").ok).toBe(true);
    expect(writePeerUsage(io, P, { bob: { ...peer, at: now } }, [])).toEqual({ ok: true, value: ["bob"] });
  });
  it("replaces a stored snapshot stamped beyond the future tolerance with a correct report", () => {
    const io = world();
    const now = io.now();
    io.files.set(
      usageFile(P, "bob"),
      JSON.stringify({ version: 1, login: "bob", snapshot: { at: now + 2 * 3600_000, fiveHour: { usedPct: 90, resetsAt: null }, weekly: { usedPct: 90, resetsAt: null } }, attemptedAt: now, error: null }),
    );
    expect(writePeerUsage(io, P, { bob: { ...peer, at: now } }, [])).toEqual({ ok: true, value: ["bob"] });
    const r = readUsage(io, P, "bob");
    expect(r.ok && r.snapshot.at).toBe(now);
  });
  it("reports a cache directory it cannot create once, not once per peer", () => {
    const io = world();
    io.mkdirp = () => err("mkdir cache: EACCES");
    const r = writePeerUsage(io, P, { bob: peer, carol: peer }, []);
    expect(!r.ok && r.error).toBe("peer usage: mkdir cache: EACCES");
  });
  it("normalises a mixed-case login to the file readUsage reads, and still skips this machine's own", () => {
    const io = world();
    expect(writePeerUsage(io, P, { Bob: peer, ALICE: peer }, ["alice"])).toEqual({ ok: true, value: ["bob"] });
    expect(io.files.has(usageFile(P, "bob"))).toBe(true);
    const r = readUsage(io, P, "Bob");
    expect(r.ok && r.snapshot.at).toBe(1000);
  });
  it("collects a failed write and still writes the other peers", () => {
    const io = world();
    const inner = io.writeFile;
    io.writeFile = (path, data) => (path === usageFile(P, "bob") ? err(`write ${path}: EACCES`) : inner(path, data));
    const r = writePeerUsage(io, P, { bob: peer, carol: peer, dave: peer }, []);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain("peer usage bob");
    expect(readUsage(io, P, "carol").ok).toBe(true);
    expect(readUsage(io, P, "dave").ok).toBe(true);
  });
  it("takes a report from an older machine with no reset times", () => {
    const io = world();
    writePeerUsage(io, P, { bob: { at: 1000, fiveHour: 20, weekly: 40 } }, []);
    const bob = readUsage(io, P, "bob");
    expect(bob.ok && bob.snapshot.weekly).toEqual({ usedPct: 40, resetsAt: null });
  });
});
