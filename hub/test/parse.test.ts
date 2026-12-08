import { describe, expect, it } from "vitest";
import { handleFromConfName, linkedIssues, parseConf, parseManifestVersion, parseNtfyEvent, parseTm, parseUsage } from "../src/server/parse.js";

describe("parseNtfyEvent", () => {
  it("reads hive-msg.sh's '<handle> <TYPE> <text>'", () => {
    expect(parseNtfyEvent({ id: "a", time: 10, event: "message", message: "bob CLAIM 42" })).toEqual({
      id: "a", time: 10, from: "bob", type: "CLAIM", text: "42",
    });
  });
  it("strips the trailing send count (#34)", () => {
    expect(parseNtfyEvent({ id: "a", time: 1, event: "message", message: "bob CLAIM 42 [s71/100]" })?.text).toBe("42");
    expect(parseNtfyEvent({ id: "a", time: 1, event: "message", message: "bob HELLO [s3/100]" })?.text).toBe("");
  });
  it("keeps a type with no text", () => {
    expect(parseNtfyEvent({ id: "a", time: 1, event: "message", message: "bob HELLO" })?.text).toBe("");
  });
  it("drops keepalives, opens and unknown types", () => {
    expect(parseNtfyEvent({ id: "a", time: 1, event: "keepalive" })).toBeNull();
    expect(parseNtfyEvent({ id: "a", time: 1, event: "message", message: "hello world" })).toBeNull();
  });
});

describe("hive code version", () => {
  const base = "42% 61% 2026-11-24T14:00:00Z r5=2026-11-20T15:10:00Z agents=2 at=2026-11-20T12:00:00Z";
  it("reads hive=<sha>, -modified, none/unknown and checkout=", () => {
    expect(parseUsage(`${base} hive=f172dce checkout=tkneeland/derelict`).hive).toEqual({ version: "f172dce", modified: false, checkout: "tkneeland/derelict" });
    expect(parseUsage(`${base} hive=f172dce-modified`).hive).toEqual({ version: "f172dce", modified: true, checkout: null });
    expect(parseUsage(`${base} hive=none`).hive).toEqual({ version: null, modified: false, checkout: null });
    expect(parseUsage(`${base} hive=unknown-modified`).hive).toEqual({ version: null, modified: true, checkout: null });
    expect(parseUsage(`${base} hive=$(rm) checkout=../x`).hive).toBeNull();
    expect(parseUsage(`${base} hive=f172dce checkout=../x`).hive?.checkout).toBeNull();
    expect(parseUsage(base).hive).toBeNull();
  });
  it("reads the version a MANIFEST names", () => {
    expect(parseManifestVersion("# Installed by claude-hive's install.sh.\n# claude-hive f172dce\nabc tools/agents/x.sh\n")).toBe("f172dce");
    expect(parseManifestVersion("# Roadmap")).toBeNull();
  });
});

describe("parseUsage", () => {
  const base = "42% 61% 2026-11-24T14:00:00Z r5=2026-11-20T15:10:00Z agents=2 at=2026-11-20T12:00:00Z";
  it("reads hive-beacon.sh's fields", () => {
    expect(parseUsage(`${base} claude_at=2026-11-20T11:59:00Z pace=AHEAD win5=97 idle=12 mode=MT tmaker=off`)).toEqual({
      fiveHour: 42, fiveHourReset: "2026-11-20T15:10:00Z", weekly: 61, weeklyReset: "2026-11-24T14:00:00Z",
      agents: 2, at: Date.parse("2026-11-20T12:00:00Z") / 1000, mode: "MT", pace: "AHEAD", paceWhy: null, lastWindow: { used: 97, idleMinutes: 12 }, ticketMaker: "off", throttled: false, throttleWhy: null, drill: null, tmCrash: null, repoAccess: null, backoff: [], hive: null,
    });
  });
  it("reads bo=<kind>@<since> (issue #219) and drops malformed entries", () => {
    expect(parseUsage(`${base} bo=voice@1794663000,automerge@1794663100,x`).backoff).toEqual([
      { daemon: "voice", since: 1794663000 },
      { daemon: "automerge", since: 1794663100 },
    ]);
    expect(parseUsage(`${base} bo=;rm@1`).backoff).toEqual([]);
    expect(parseUsage(base).backoff).toEqual([]);
  });
  it("reads pace=BURN and drops unknown pace states", () => {
    const pace = (v: string) => parseUsage(`${base} pace=${v}`).pace;
    expect(["BURN", "BEHIND", "NOPE"].map(pace)).toEqual(["BURN", "BEHIND", null]);
  });
  it("reads pace=UNKNOWN with its why= token (issue #184), and ignores why= on other states", () => {
    expect(parseUsage(`${base} pace=UNKNOWN why=stale-3h`)).toMatchObject({ pace: "UNKNOWN", paceWhy: "stale-3h" });
    expect(parseUsage(`${base} pace=UNKNOWN`)).toMatchObject({ pace: "UNKNOWN", paceWhy: null });
    expect(parseUsage(`${base} pace=ON_PACE why=stale-3h`).paceWhy).toBeNull();
  });
  it("reads thr=1 with thr_why= (issue #179), not the pace why=", () => {
    expect(parseUsage(`${base} pace=UNKNOWN why=missing thr=1 thr_why=load=9/8cpu,mem=4%free`)).toMatchObject({
      throttled: true, throttleWhy: "load=9/8cpu,mem=4%free", paceWhy: "missing",
    });
    expect(parseUsage(`${base} thr=1`)).toMatchObject({ throttled: true, throttleWhy: null });
    expect(parseUsage(`${base} thr_why=load=9/8cpu`)).toMatchObject({ throttled: false, throttleWhy: null });
  });
  it("reads tmcrash=<n> (issue #215), nothing else counts", () => {
    expect(parseUsage(`${base} tmcrash=3`).tmCrash).toBe(3);
    expect(parseUsage(`${base} tmcrash=x`).tmCrash).toBeNull();
    expect(parseUsage(base).tmCrash).toBeNull();
  });
  it("reads repo_access=1|0 (issue #242); no field or anything else is no fact", () => {
    expect(parseUsage(`${base} repo_access=0`).repoAccess).toBe(false);
    expect(parseUsage(`${base} repo_access=1`).repoAccess).toBe(true);
    expect(parseUsage(`${base} repo_access=x`).repoAccess).toBeNull();
    expect(parseUsage(base).repoAccess).toBeNull();
  });
  it("reads drill=fail (issue #181), nothing else counts", () => {
    expect(parseUsage(`${base} drill=fail`).drill).toBe("fail");
    expect(parseUsage(`${base} drill=pass`).drill).toBeNull();
    expect(parseUsage(base).drill).toBeNull();
  });
  it("reads the ticket-maker mode, mapping the old on/off", () => {
    const tm = (v: string) => parseUsage(`${base} tmaker=${v}`).ticketMaker;
    expect(["full", "suggestions", "on", "off", "maybe"].map(tm)).toEqual(["full", "suggestions", "full", "off", null]);
  });
  it("leaves mode fields null for beacons from older hive scripts", () => {
    const u = parseUsage(base);
    expect([u.mode, u.pace, u.ticketMaker, u.lastWindow]).toEqual([null, null, null, null]);
  });
  it("treats an epoch-0 reset as no data (hive_beacon's rule)", () => {
    const u = parseUsage("0% 0% 1970-01-01T00:00:00Z r5=1970-01-01T00:00:00Z agents=0 at=2026-11-20T12:00:00Z");
    expect([u.fiveHour, u.weekly, u.weeklyReset]).toEqual([null, null, null]);
  });
});

describe("parseTm", () => {
  it("reads succession and failover forms", () => {
    expect(parseTm("carol until 2026-11-24T14:00:00Z")).toEqual({ holder: "carol", until: Date.parse("2026-11-24T14:00:00Z") / 1000, failover: false });
    expect(parseTm("bob until failover 1790000000")).toEqual({ holder: "bob", until: 1790000000, failover: true });
    expect(parseTm("nonsense")).toBeNull();
  });
});

describe("parseConf", () => {
  it("reads KEY=value with comments and quotes, first value wins", () => {
    expect(parseConf('ROLE=dev   # a comment\nDISPLAY_NAME="Sam B"\n# DISPLAY_NAME="x"\nROLE=other\r\nSUCCESSION_RANK=2')).toEqual({
      ROLE: "dev", DISPLAY_NAME: "Sam B", SUCCESSION_RANK: "2",
    });
  });
  it("names handles like hive_handles", () => {
    expect(["alice.conf", "_shared.conf", "example-dev.conf", "README.md"].map(handleFromConfName)).toEqual(["alice", null, null, null]);
  });
});

describe("linkedIssues", () => {
  it("finds Closes/Fixes/Resolves/Refs #N", () => {
    expect(linkedIssues("Fixes #12\nalso closes #7, refs: #12 and mentions #99")).toEqual([12, 7]);
  });
});
