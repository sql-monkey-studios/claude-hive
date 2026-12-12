// Stale tabs: a tab left open across a deploy ran old code against the new server (Overview's What's new showed
// "Couldn't load ()" for every project after #477 changed its answer). The server names its build; a tab on another reloads.
import { describe, expect, it } from "vitest";
import { entryOf, staleBuild } from "../src/shared/build";

describe("which build a page runs", () => {
  it("reads the entry script from a built index.html", () => {
    const html = `<!doctype html><html><head><script type="module" crossorigin src="/assets/index-BpwsD3cF.js"></script><link rel="stylesheet" href="/assets/index-x.css"></head></html>`;
    expect(entryOf(html)).toBe("/assets/index-BpwsD3cF.js");
    expect(entryOf("<html><script>1</script></html>")).toBeNull();
  });

  it("is stale only when both builds are known and differ", () => {
    expect(staleBuild("/assets/index-new.js", "/assets/index-old.js")).toBe(true);
    expect(staleBuild("/assets/index-old.js", "/assets/index-old.js")).toBe(false);
    // dev (no built page) or a hub that names no build: never reload
    expect(staleBuild("", "/assets/index-old.js")).toBe(false);
    expect(staleBuild(null, "/assets/index-old.js")).toBe(false);
    expect(staleBuild("/assets/index-new.js", null)).toBe(false);
  });
});
