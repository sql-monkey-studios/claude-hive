import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/web/styles.css", import.meta.url), "utf8");

/** declaration bodies of `.sel { ... }` rules inside @media blocks whose query contains `needle` */
function rulesIn(needle: string, sel: string): string[] {
  const out: string[] = [];
  let i = 0;
  while ((i = css.indexOf("@media", i)) !== -1) {
    const open = css.indexOf("{", i);
    const query = css.slice(i, open);
    let depth = 1, j = open + 1;
    while (depth && j < css.length) { depth += css[j] === "{" ? 1 : css[j] === "}" ? -1 : 0; j++; }
    if (query.includes(needle)) {
      const re = new RegExp(`(?:^|\\s|})${sel.replace(".", "\\.")}\\s*\\{([^}]*)\\}`, "g");
      for (const m of css.slice(open + 1, j - 1).matchAll(re)) out.push(m[1]);
    }
    i = j;
  }
  return out;
}

describe("fire/health popup never covers the project tabs (#268)", () => {
  it("on phones the health row is ordered before the tabs and its popup is in flow", () => {
    const phone = "max-width: 860px";
    expect(rulesIn(phone, ".health").join(";")).toMatch(/order:\s*2/);
    expect(rulesIn(phone, ".tabs").join(";")).toMatch(/order:\s*3/);
    expect(rulesIn(phone, ".health-pop").join(";")).toMatch(/position:\s*static/);
    expect(rulesIn(phone, ".health-pop").join(";")).toMatch(/max-height/);
    expect(css).toMatch(/\.health:has\(\.health-pop\)\s*\{[^}]*flex-basis:\s*100%/);
  });

  it("at every width the tabs wrap instead of scrolling under the health light, and the health line gives way first", () => {
    const top = (sel: string) => new RegExp(`(?:^|\\n)${sel.replace(".", "\\.")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
    expect(top(".tabs")).toMatch(/flex-wrap:\s*wrap/);
    expect(top(".tabs")).not.toMatch(/overflow-x:\s*auto/);
    expect(top(".health")).toMatch(/flex:\s*0\s+1000\s+auto/);
    expect(top(".health")).toMatch(/min-width:\s*0/);
  });

  it("the in-page fire banner is in normal flow (not fixed/absolute)", () => {
    for (const sel of [".fires", ".alerts", ".banner"]) {
      const m = new RegExp(`(?:^|\\n)${sel.replace(".", "\\.")}\\s*\\{([^}]*)\\}`).exec(css);
      expect(m, sel).toBeTruthy();
      expect(m![1]).not.toMatch(/position:\s*(fixed|absolute)/);
    }
  });
});
