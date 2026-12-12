import { describe, expect, it } from "vitest";
import { autoUpgradeTick, compareRelease, newestRelease, upgradeTo, type AutoUpgradeDeps } from "../src/server/hives/autoupgrade.js";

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

  it("moves the pin only forward, and only with auto-upgrade on", () => {
    const tags = ["v2.0.0-alpha.14", "v2.0.0-alpha.15"];
    expect(upgradeTo({ release: "v2.0.0-alpha.14", autoUpgrade: true }, tags)).toBe("v2.0.0-alpha.15");
    expect(upgradeTo({ release: "v2.0.0-alpha.14", autoUpgrade: false }, tags)).toBeNull();
    expect(upgradeTo({ release: "v2.0.0-alpha.14" }, tags)).toBeNull();
    expect(upgradeTo({ release: "v2.0.0-alpha.15", autoUpgrade: true }, tags)).toBeNull();
    // never down, even when the pin names a tag that is not (yet) listed
    expect(upgradeTo({ release: "v2.0.0-alpha.16", autoUpgrade: true }, tags)).toBeNull();
    expect(upgradeTo({ release: "garbage", autoUpgrade: true }, tags)).toBeNull();
  });

  const deps = (o: Partial<AutoUpgradeDeps> & { settings?: object }) => {
    const writes: [string, string][] = [];
    const logs: string[] = [];
    const d: AutoUpgradeDeps = {
      hive: "acme/acme-hive",
      settingsText: async () => ({ ok: true, value: JSON.stringify(o.settings ?? { release: "v2.0.0-alpha.14", autoUpgrade: true }) }),
      tags: async () => ({ ok: true, value: ["v2.0.0-alpha.14", "v2.0.0-alpha.15"] }),
      hubLogin: async () => ({ ok: true, value: "hub-bot" }),
      write: async (login, release) => (writes.push([login, release]), { ok: true }),
      log: (l) => logs.push(l),
      ...o,
    };
    return { d, writes, logs };
  };

  it("writes the newer pin as the hub token's login", async () => {
    const { d, writes, logs } = deps({});
    expect(await autoUpgradeTick(d)).toBe("v2.0.0-alpha.15");
    expect(writes).toEqual([["hub-bot", "v2.0.0-alpha.15"]]);
    expect(logs).toEqual(["auto-upgrade: pinned acme/acme-hive to v2.0.0-alpha.15"]);
  });

  it("reads no tags and writes nothing with auto-upgrade off", async () => {
    let read = false;
    const { d, writes } = deps({ settings: { release: "v2.0.0-alpha.14", autoUpgrade: false }, tags: async () => ((read = true), { ok: true, value: [] }) });
    expect(await autoUpgradeTick(d)).toBeNull();
    expect(read).toBe(false);
    expect(writes).toEqual([]);
  });

  it("logs a failed read or write and changes nothing", async () => {
    const a = deps({ tags: async () => ({ ok: false, error: "HTTP 502" }) });
    expect(await autoUpgradeTick(a.d)).toBeNull();
    expect(a.writes).toEqual([]);
    expect(a.logs[0]).toContain("HTTP 502");
    const b = deps({ write: async () => ({ ok: false, error: "conflict" }) });
    expect(await autoUpgradeTick(b.d)).toBeNull();
    expect(b.logs[0]).toContain("failed: conflict");
    const c = deps({ settingsText: async () => ({ ok: true, value: null }) });
    expect(await autoUpgradeTick(c.d)).toBeNull();
  });
});
