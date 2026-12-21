import { describe, expect, it } from "vitest";
import { GitHub, sameRepoName } from "../src/server/github.js";

describe("sameRepoName", () => {
  it("matches a repo that moved owner, so blocked-by links survive the transfer", () => {
    expect(sameRepoName("https://api.github.com/repos/sql-monkey-studios/match3", "tkneeland/match3")).toBe(true);
    expect(sameRepoName("https://api.github.com/repos/tkneeland/Match3/", "tkneeland/match3")).toBe(true);
    expect(sameRepoName("https://api.github.com/repos/sql-monkey-studios/pickfight", "tkneeland/match3")).toBe(false);
  });
});

describe("GitHub.searchOpenIssues on a moved repo (#577)", () => {
  // GitHub answers /repos/<old name> with a redirect but rejects `repo:<old name>` in search with a 422
  const fake = () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      const u = decodeURIComponent(url);
      if (u.includes("/repos/tkneeland/match3")) return new Response(JSON.stringify({ full_name: "sql-monkey-studios/match3" }), { status: 200 });
      if (u.includes("/search/issues")) {
        return u.includes("repo:sql-monkey-studios/match3")
          ? new Response(JSON.stringify({ items: [{ number: 7, title: "dup", html_url: "u" }] }), { status: 200 })
          : new Response("{}", { status: 422 });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    return { urls, gh: new GitHub("t", fetchImpl) };
  };

  it("searches under the canonical name, the same results as under the new name", async () => {
    const { gh } = fake();
    expect(await gh.searchOpenIssues("tkneeland/match3", "dup")).toEqual(await gh.searchOpenIssues("sql-monkey-studios/match3", "dup"));
    expect((await gh.searchOpenIssues("tkneeland/match3", "dup")).map((i) => i.number)).toEqual([7]);
  });

  it("asks GitHub for the canonical name once per repo", async () => {
    const { gh, urls } = fake();
    await gh.searchOpenIssues("tkneeland/match3", "a");
    await gh.searchOpenIssues("tkneeland/match3", "b");
    expect(urls.filter((u) => u.endsWith("/repos/tkneeland/match3")).length).toBe(1);
  });

  it("keeps the configured name when the repo cannot be read", async () => {
    const gh = new GitHub("t", (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch);
    expect(await gh.canonicalName("a/b")).toBe("a/b");
  });
});
