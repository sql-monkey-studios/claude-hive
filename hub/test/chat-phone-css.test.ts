import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/web/styles.css", import.meta.url), "utf8");

/** every declaration body of `.chat { ... }` rules found inside @media blocks whose query contains `needle` */
function chatRules(needle: string): string[] {
  const out: string[] = [];
  let i = 0;
  while ((i = css.indexOf("@media", i)) !== -1) {
    const open = css.indexOf("{", i);
    const query = css.slice(i, open);
    let depth = 1, j = open + 1;
    while (depth && j < css.length) { depth += css[j] === "{" ? 1 : css[j] === "}" ? -1 : 0; j++; }
    if (query.includes(needle)) {
      for (const m of css.slice(open + 1, j - 1).matchAll(/(?:^|\s|})\.chat\s*\{([^}]*)\}/g)) out.push(m[1]);
    }
    i = j;
  }
  return out;
}

describe("phone chat overlay (#160)", () => {
  it("is positioned fixed above the page and the fab, so opening it is visible", () => {
    const body = chatRules("max-width: 860px").join(";");
    expect(body).toMatch(/position:\s*fixed/);
    expect(body).toMatch(/inset:\s*0/);
    const z = Number(/z-index:\s*(\d+)/.exec(body)?.[1]);
    const fabZ = Number(/\.chat-fab\s*\{[^}]*z-index:\s*(\d+)/.exec(css)?.[1]);
    expect(z).toBeGreaterThan(fabZ);
  });

  it("desktop dock stays fixed to the bottom", () => {
    expect(chatRules("min-width: 861px").join(";")).toMatch(/position:\s*fixed/);
  });
});

describe("chat input width (#269)", () => {
  const rule = (sel: string) => new RegExp(`(?:^|\\n)${sel.replace(/[.]/g, "\\.")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";

  it("the form is a definite full-width single track that cannot shrink-wrap its content", () => {
    const body = rule(".chat-input");
    expect(body).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(body).toMatch(/width:\s*100%/);
    expect(body).toMatch(/min-width:\s*0/);
  });

  it("the row spans the form and the textarea takes all remaining space, not its cols-based intrinsic width", () => {
    const row = rule(".chat-row");
    expect(row).toMatch(/width:\s*100%/);
    expect(row).toMatch(/min-width:\s*0/);
    const ta = rule(".chat-row textarea");
    expect(ta).toMatch(/flex:\s*1 1 0/);
    expect(ta).toMatch(/width:\s*0/);
    expect(ta).toMatch(/min-width:\s*0/);
  });
});

describe("chat composer is never clipped (#445)", () => {
  const rule = (sel: string) => new RegExp(`(?:^|\\n)${sel.replace(/[.,\s]/g, (c) => "\\" + c)}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";

  it("the composer, head and hint keep their size so only the message list shrinks", () => {
    expect(rule(".chat-head, .chat-hint, .chat-input")).toMatch(/flex:\s*none/);
  });

  it("the textarea can't outgrow a short dock", () => {
    expect(rule(".chat-row textarea")).toMatch(/max-height:\s*min\(160px,\s*calc\(var\(--chat-vh,\s*100dvh\)\s*\*\s*\.3\)\)/);
  });

  it("the phone overlay tracks the visual viewport, so the keyboard doesn't cover the box", () => {
    const body = chatRules("max-width: 860px").join(";");
    expect(body).toMatch(/height:\s*var\(--chat-vh,\s*100dvh\)/);
    expect(body).toMatch(/top:\s*var\(--chat-top/);
  });
});
