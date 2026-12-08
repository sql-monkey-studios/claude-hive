import { describe, expect, it } from "vitest";
import { GitHub } from "../src/server/github.js";

describe("GitHub.issueComments", () => {
  it("reads every page, so the newest comment is never cut off", async () => {
    const urls: string[] = [];
    const total = 230;
    const fetchImpl = (async (url: string | URL | Request) => {
      urls.push(String(url));
      const page = Number(new URL(String(url)).searchParams.get("page") ?? "1");
      const from = (page - 1) * 100;
      const batch = Array.from({ length: Math.max(0, Math.min(100, total - from)) }, (_, i) => ({ body: `c${from + i}`, user: { login: "tk" }, created_at: "2026-12-01T10:00:00Z" }));
      return new Response(JSON.stringify(batch), { status: 200 });
    }) as typeof fetch;
    const got = await new GitHub("t", fetchImpl).issueComments("o/a", 1);
    expect(got).toHaveLength(total);
    expect(got.at(-1)!.body).toBe("c229");
    expect(urls).toHaveLength(3);
  });
  it("is empty for a missing issue", async () => {
    const fetchImpl = (async () => new Response("{}", { status: 404 })) as typeof fetch;
    expect(await new GitHub("t", fetchImpl).issueComments("o/a", 1)).toEqual([]);
  });
});
