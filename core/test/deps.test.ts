import { describe, expect, it } from "vitest";
import { depKeys } from "../src/shared/deps.js";

// the parsing rules themselves are tested with the hub's board (hub/test/tree.test.ts); this is the core's own form of them
describe("depKeys (#556)", () => {
  it("names every dependency as owner/name#N in lower case, its own repo's under the repo given", () => {
    expect(depKeys("Depends on: #12, Other/Repo#5 and acme/game#7\nRelated: #99", 3, "Acme/Game")).toEqual(["acme/game#7", "acme/game#12", "other/repo#5"]);
  });
  it("leaves out the ticket itself, and has none when nothing is named", () => {
    expect(depKeys("Blocked by #3", 3, "acme/game")).toEqual([]);
    expect(depKeys("Prerequisite for #4", 3, "acme/game")).toEqual([]);
  });
});
