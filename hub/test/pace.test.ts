import { describe, expect, it } from "vitest";
import { parseUsage } from "../src/server/parse.js";
import { BEACON_STALE_SEC } from "../src/shared/types.js";
import { beaconIsStale, etStamp, paceChip, paceWhy } from "../src/shared/pace.js";

const NOW = Date.parse("2026-11-29T20:00:00Z") / 1000; // 3:00 PM ET
const usage = (pace: string, ageSec: number) => {
  const at = new Date((NOW - ageSec) * 1000).toISOString().replace(/\.\d+Z$/, "Z");
  return parseUsage(`4% 4% 2026-12-03T14:00:00Z r5=2026-11-29T22:00:00Z agents=0 at=${at} ${pace}`);
};

describe("paceWhy", () => {
  it("spells out the beacon's reason token", () => {
    expect(paceWhy("stale-3h")).toBe("usage snapshot 3h stale");
    expect(paceWhy("stale-40m")).toBe("usage snapshot 40m stale");
    expect(paceWhy("missing")).toBe("usage snapshot missing");
    expect(paceWhy("unreadable")).toBe("usage snapshot unreadable");
    expect(paceWhy("no-data")).toBe("usage snapshot has no rate-limit data");
    expect(paceWhy(null)).toBe("usage data unavailable");
    expect(paceWhy("bogus")).toBe("usage data unavailable");
  });
});

describe("etStamp", () => {
  it("is Eastern time, never UTC; the weekday only when not today", () => {
    expect(etStamp(NOW - 600, NOW)).toBe("2:50 PM ET");
    expect(etStamp(NOW - 40 * 3600, NOW)).toMatch(/^Fri \d{1,2}:\d\d [AP]M ET$/);
  });
});

describe("paceChip (issue #184: a stale beacon never shows its old pace)", () => {
  it("shows a fresh beacon's pace as before", () => {
    expect(paceChip(usage("pace=ON_PACE", 60), null, NOW)).toEqual({ label: "on pace", cls: "chip good" });
    expect(paceChip(usage("pace=AHEAD", 60), null, NOW)?.label).toBe("ahead of pace");
  });
  it("Sam's 40h-old ON_PACE reads offline / stale since a time in ET, in warn colour", () => {
    const c = paceChip(usage("pace=ON_PACE", 40 * 3600), null, NOW)!;
    expect(c.cls).toBe("chip warn");
    expect(c.label).toMatch(/^offline \/ stale since .* ET$/);
    expect(c.label).not.toContain("on pace");
  });
  it("the stale edge is BEACON_STALE_SEC", () => {
    expect(beaconIsStale(NOW - BEACON_STALE_SEC + 1, NOW)).toBe(false);
    expect(beaconIsStale(NOW - BEACON_STALE_SEC, NOW)).toBe(true);
    expect(paceChip(usage("pace=BEHIND", BEACON_STALE_SEC - 5), null, NOW)?.label).toBe("behind pace");
    expect(paceChip(usage("pace=BEHIND", BEACON_STALE_SEC), null, NOW)?.label).toMatch(/^offline/);
  });
  it("a stale UNKNOWN is also offline, not amber", () => {
    expect(paceChip(usage("pace=UNKNOWN why=stale-3h", 5 * 3600), null, NOW)?.cls).toBe("chip warn");
  });
  it("a fresh UNKNOWN is amber with the reason", () => {
    expect(paceChip(usage("pace=UNKNOWN why=stale-3h", 60), null, NOW)).toEqual({ label: "pace unknown: usage snapshot 3h stale", cls: "chip honey" });
  });
  it("falls back to the last-heard time when the beacon has no at=", () => {
    const u = parseUsage("4% 4% 2026-12-03T14:00:00Z r5=2026-11-29T22:00:00Z agents=0 pace=ON_PACE");
    expect(paceChip(u, NOW - 10 * 3600, NOW)?.label).toMatch(/^offline/);
    expect(paceChip(u, NOW - 60, NOW)?.label).toBe("on pace");
    expect(paceChip(u, null, NOW)?.label).toBe("offline / stale");
  });
  it("shows nothing without a pace", () => {
    expect(paceChip(null, null, NOW)).toBeNull();
    expect(paceChip(usage("", 60), null, NOW)).toBeNull();
  });
});
