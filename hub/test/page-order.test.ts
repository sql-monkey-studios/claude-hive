// A project's page (#658): the Roadmap sits directly below What's new, which ends the Tickets panel, at wide and narrow
// widths, and the first-time tour visits the two in that order.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOUR_STEPS } from "../src/web/tour-logic";

const web = (f: string) => readFileSync(new URL(`../src/web/${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const app = web("App.tsx");
const between = (from: string, to: string) => app.slice(app.indexOf(from), app.indexOf(to));

describe("project page order (#658)", () => {
  it("puts the Roadmap directly after the Tickets panel, which ends in What's new", () => {
    const panels = [...between("function Project(", "function Sources(").matchAll(/className="panel (\w+)"/g)].map((m) => m[1]);
    expect(panels).toEqual(["decisions", "tickets", "map", "settled", "stream"]);
    expect(between("function Tickets(", "function TicketRow(")).toMatch(/<WhatsNew [^>]*\/>\s*<\/[\w.]*>\s*\);/);
  });

  it("places the panels in that order in the wide grid and the narrow one", () => {
    const grids = [...web("styles.css").matchAll(/\.grid \{[^}]*grid-template-areas: ([^;]+);/g)].map((m) =>
      [...m[1].matchAll(/"(\w+)[^"]*"/g)].map((row) => row[1]),
    );
    const order = ["banner", "decisions", "tickets", "map", "settled", "stream"];
    expect(grids).toEqual([order, order]);
  });

  it("tours the work before the plan, as the page shows them", () => {
    expect(TOUR_STEPS.filter((s) => s.tab === "project").map((s) => s.target)).toEqual(["decisions", "tickets", "roadmap"]);
  });
});
