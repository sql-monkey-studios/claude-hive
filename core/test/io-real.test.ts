import { describe, expect, it, vi } from "vitest";

const rmCalls: unknown[][] = [];
vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  return { ...fs, rmSync: (...args: unknown[]) => void rmCalls.push(args) };
});

const { realIo } = await import("../src/io/real.js");

describe("realIo.remove", () => {
  // windows-install CI: the cutover stops the old processes, then removing the old state folder hit EBUSY because
  // Windows had not yet released a stopped process's log file. rmSync only retries EBUSY/EPERM when asked to.
  it("retries a delete that a just-stopped process still locks", () => {
    expect(realIo().remove("/tmp/old-hive").ok).toBe(true);
    const opts = rmCalls[0]?.[1] as { maxRetries?: number; retryDelay?: number };
    expect(opts.maxRetries).toBeGreaterThan(0);
    expect(opts.retryDelay).toBeGreaterThan(0);
  });
});
