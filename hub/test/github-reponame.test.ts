import { describe, expect, it } from "vitest";
import { sameRepoName } from "../src/server/github.js";

describe("sameRepoName", () => {
  it("matches a repo that moved owner, so blocked-by links survive the transfer", () => {
    expect(sameRepoName("https://api.github.com/repos/sql-monkey-studios/match3", "tkneeland/match3")).toBe(true);
    expect(sameRepoName("https://api.github.com/repos/tkneeland/Match3/", "tkneeland/match3")).toBe(true);
    expect(sameRepoName("https://api.github.com/repos/sql-monkey-studios/pickfight", "tkneeland/match3")).toBe(false);
  });
});
