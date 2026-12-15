// The guided tour (#542): every step points at an element the hub marks, the project shown is the one with the most
// decisions, a tall target is spotlit where it shows, and the card lands on screen beside its hole.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOUR_EVENT, TOUR_STEPS, clipRect, placeCard, tourProject } from "../src/web/tour-logic";

const web = (f: string) => readFileSync(new URL(`../src/web/${f}`, import.meta.url), "utf8");
const source = web("App.tsx") + web("Chat.tsx");

describe("guided tour (#542)", () => {
  it("has a marked element for every spotlit step, and no two steps share a target", () => {
    const spotlit = TOUR_STEPS.filter((s) => s.target !== null);
    for (const s of spotlit) expect(source, s.target!).toMatch(new RegExp(`data-tour="${s.target}"|tour: "${s.target}"`));
    expect(new Set(spotlit.map((s) => s.target)).size).toBe(spotlit.length);
  });

  it("opens with how the hive works (its goal, the flow, the triagemaster) and walks every Settings section", () => {
    const intro = TOUR_STEPS.slice(0, 3);
    expect(intro.every((s) => s.target === null && s.chapter === "How it works")).toBe(true);
    expect(intro.map((s) => s.body).join(" ")).toMatch(/several Claude Code accounts at once.*work as one/);
    expect(intro.map((s) => s.title)).toContain("The triagemaster");
    expect(TOUR_STEPS.filter((s) => s.tab === "settings").map((s) => s.target)).toEqual(["accounts", "hive-settings", "models", "ticket-maker", "priority"]);
    // Settings hides the chat, so it comes last and the chat step comes before it
    const firstSettings = TOUR_STEPS.findIndex((s) => s.tab === "settings");
    expect(TOUR_STEPS.slice(firstSettings).every((s) => s.tab === "settings")).toBe(true);
    expect(TOUR_STEPS.findIndex((s) => s.target === "chat")).toBeLessThan(firstSettings);
  });

  it("keeps each step short, with no hive jargon", () => {
    expect(TOUR_STEPS.length).toBeLessThanOrEqual(16);
    for (const s of TOUR_STEPS) {
      expect(s.body.length, s.title).toBeLessThanOrEqual(240);
      expect(`${s.title} ${s.body}`).not.toMatch(/\b(TM|watchdog|pass|wake|claim|daemon|beacon)\b/i);
    }
  });

  it("is started from the avatar menu", () => {
    expect(web("App.tsx")).toContain("Take the tour");
    expect(web("App.tsx")).toContain("new Event(TOUR_EVENT)");
    expect(web("Tour.tsx")).toContain("addEventListener(TOUR_EVENT");
    expect(TOUR_EVENT).toBe("hub:tour");
  });

  it("shows the project with the most decisions, else the first, else none", () => {
    expect(tourProject([{ id: "a" }, { id: "b", decisions: 2 }, { id: "c", decisions: 1 }])).toBe("b");
    expect(tourProject([{ id: "a", decisions: 0 }, { id: "b" }])).toBe("a");
    expect(tourProject([])).toBeNull();
  });

  it("clips a target to the viewport", () => {
    expect(clipRect({ top: -100, left: 10, width: 200, height: 2000 }, 1000, 800)).toEqual({ top: 0, left: 10, width: 200, height: 800 });
    expect(clipRect({ top: 900, left: 0, width: 10, height: 10 }, 1000, 800).height).toBe(0);
  });

  it("puts the card below the hole, above it, beside it, or pinned to the bottom, always on screen", () => {
    const vw = 1200;
    const vh = 800;
    expect(placeCard({ top: 50, left: 100, width: 200, height: 100 }, vw, vh, 340)).toEqual({ top: 162, left: 30 });
    expect(placeCard({ top: 600, left: 100, width: 200, height: 100 }, vw, vh, 340)).toEqual({ bottom: 212, left: 30 });
    expect(placeCard({ top: 0, left: 0, width: 400, height: 800 }, vw, vh, 340).left).toBe(420);
    expect(placeCard({ top: 0, left: 0, width: 1200, height: 800 }, vw, vh, 340)).toEqual({ bottom: 20, left: 430 });
    // a phone: the card stays inside the screen
    const p = placeCard({ top: 100, left: 300, width: 80, height: 40 }, 375, 700, 351);
    expect(p.left).toBeGreaterThanOrEqual(12);
    expect(p.left + 351).toBeLessThanOrEqual(375 - 12 + 0.5);
  });
});
