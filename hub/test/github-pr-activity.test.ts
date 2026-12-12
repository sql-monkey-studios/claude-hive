import { describe, expect, it } from "vitest";
import { GitHub } from "../src/server/github.js";

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });

describe("GitHub.prActivityBy", () => {
  it("keeps only the claimant's own events: comments, reviews and labels by them, not the hive's", async () => {
    const fetchImpl = (async () =>
      json([
        { event: "commented", actor: { login: "Mia" }, created_at: "2026-12-01T10:00:00Z" },
        { event: "labeled", actor: { login: "tm" }, created_at: "2026-12-01T11:00:00Z" },
        { event: "reviewed", user: { login: "mia" }, submitted_at: "2026-12-01T12:00:00Z" },
        { event: "committed", author: { date: "2026-12-01T13:00:00Z" } },
      ])) as typeof fetch;
    const got = await new GitHub("t", fetchImpl).prActivityBy("o/a", 4, "mia");
    expect(got).toEqual([Date.parse("2026-12-01T10:00:00Z") / 1000, Date.parse("2026-12-01T12:00:00Z") / 1000]);
  });
});

describe("GitHub.checksPending", () => {
  const rig = (runs: { status: string }[], status: { state: string; total_count: number }) =>
    (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/check-runs")) return json({ check_runs: runs });
      if (u.endsWith("/status")) return json(status);
      return json({ head: { sha: "abc" } });
    }) as typeof fetch;

  it("is pending while a check run has not completed", async () => {
    expect(await new GitHub("t", rig([{ status: "completed" }, { status: "in_progress" }], { state: "success", total_count: 0 })).checksPending("o/a", 4)).toBe(true);
  });
  it("is pending on a pending commit status", async () => {
    expect(await new GitHub("t", rig([{ status: "completed" }], { state: "pending", total_count: 1 })).checksPending("o/a", 4)).toBe(true);
  });
  it("is not pending when every check finished (or there are none)", async () => {
    expect(await new GitHub("t", rig([{ status: "completed" }], { state: "success", total_count: 1 })).checksPending("o/a", 4)).toBe(false);
    expect(await new GitHub("t", rig([], { state: "pending", total_count: 0 })).checksPending("o/a", 4)).toBe(false);
  });
});
