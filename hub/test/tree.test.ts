import { describe, expect, it } from "vitest";
import type { GhIssue } from "../src/server/github.js";
import { epicTickets, gateNumbers, parseDeps, toEpics } from "../src/server/state.js";
import { crossings, layoutGraph, layoutTiers, splitLinked, treeEdges } from "../src/web/tree-layout.js";

const issue = (number: number, body: string, state: "open" | "closed" = "open", title = `T${number}`): GhIssue => ({
  number, title, html_url: `u${number}`, body, labels: [{ name: "epic" }], assignees: [], user: null, state,
});

describe("parseDeps", () => {
  it("reads the ways tickets say what they wait on", () => {
    expect(parseDeps("Depends on: #35")).toEqual([35]);
    expect(parseDeps("- Blocked by #12 and #14\nRequires #3, #4")).toEqual([3, 4, 12, 14]);
    expect(parseDeps("stash screen (follow-up to #335)")).toEqual([335]);
    expect(parseDeps("Builds on #2. After #9 ships.")).toEqual([2, 9]);
  });
  it("ignores related links, prerequisite-for and itself", () => {
    expect(parseDeps("- Related: #44 trader\n- Prerequisite for Steam Deck\nParked: after the raid-feel work")).toEqual([]);
    expect(parseDeps("Depends on #7", 7)).toEqual([]);
  });
});

describe("epic dependencies", () => {
  it("locks an open epic until what it waits on is done, and finds the plain-ticket gates", () => {
    const epics = [issue(69, "Depends on: #35"), issue(81, "Depends on: #36"), issue(83, "Depends on #82"), issue(82, "", "closed"), issue(84, "")];
    const gates = [
      { number: 35, title: "Map", url: "u35", done: true },
      { number: 36, title: "MP", url: "u36", done: false },
    ];
    expect(gateNumbers(epics)).toEqual([35, 36]);
    const e = toEpics(epics, new Set(), new Map([[84, [69]]]), gates);
    expect(e.map((x) => [x.number, x.deps, x.locked])).toEqual([
      [69, [35], false],
      [81, [36], true],
      [82, [], false],
      [83, [82], false],
      [84, [69], true],
    ]);
  });
});

describe("epicTickets", () => {
  it("marks what can start now and what waits on an open sibling", () => {
    const subs = [issue(1, "", "closed"), issue(2, "Depends on #1"), issue(3, "Depends on #2 and #99"), issue(4, "")];
    const t = epicTickets(subs, new Set([4]));
    expect(t.map((x) => [x.number, x.state, x.deps, x.external])).toEqual([
      [1, "done", [], []],
      [2, "ready", [1], []],
      [3, "locked", [2], [99]],
      [4, "active", [], []],
    ]);
  });
});

describe("tree layout", () => {
  it("puts each item one tier below its deepest dependency", () => {
    const items = [
      { id: 5, deps: [1, 3] },
      { id: 1, deps: [] },
      { id: 3, deps: [1] },
      { id: 2, deps: [] },
      { id: 4, deps: [2] },
    ];
    expect(layoutTiers(items).map((t) => t.map((i) => i.id))).toEqual([[1, 2], [3, 4], [5]]);
    expect(treeEdges(items)).toEqual([[1, 5], [3, 5], [1, 3], [2, 4]]);
  });
  it("orders a tier under its parents", () => {
    const items = [
      { id: 1, deps: [] },
      { id: 2, deps: [] },
      { id: 10, deps: [2] },
      { id: 11, deps: [1] },
    ];
    expect(layoutTiers(items).map((t) => t.map((i) => i.id))).toEqual([[1, 2], [11, 10]]);
  });
  it("survives a cycle and splits off free-standing items", () => {
    const items = [
      { id: 1, deps: [2] },
      { id: 2, deps: [1] },
      { id: 3, deps: [] },
    ];
    expect(layoutTiers(items).flat().map((i) => i.id).sort()).toEqual([1, 2, 3]);
    const { linked, free } = splitLinked(items);
    expect(linked.map((i) => i.id)).toEqual([1, 2]);
    expect(free.map((i) => i.id)).toEqual([3]);
  });
});

describe("layoutGraph", () => {
  // Derelict's epics as of 2026-11-20: gates #35 and #36, epics 69..84
  const derelict = [
    { id: 35, deps: [] }, { id: 36, deps: [] },
    { id: 69, deps: [35] }, { id: 70, deps: [35, 69] }, { id: 71, deps: [69] }, { id: 73, deps: [69] }, { id: 75, deps: [36, 73] },
    { id: 76, deps: [71] }, { id: 78, deps: [35] }, { id: 79, deps: [35] }, { id: 80, deps: [35] }, { id: 81, deps: [36] },
  ];

  it("gives a line that skips tiers a gap slot in each tier it crosses", () => {
    const g = layoutGraph(derelict);
    expect(g.tiers.map((t) => t.filter((s) => s.item).map((s) => s.item!.id).sort((a, b) => a - b))).toEqual([[35, 36], [69, 78, 79, 80, 81], [70, 71, 73], [75, 76]]);
    expect(g.edges.find((e) => e.from === 36 && e.to === 75)!.via).toEqual(["g36-75-1", "g36-75-2"]);
    expect(g.edges.find((e) => e.from === 35 && e.to === 70)!.via).toEqual(["g35-70-1"]);
    expect(g.edges.find((e) => e.from === 69 && e.to === 71)!.via).toEqual([]);
    expect(g.tiers[1].some((s) => s.key === "g36-75-1")).toBe(true);
  });

  it("orders the tiers so Derelict's lines do not cross", () => {
    expect(crossings(layoutGraph(derelict))).toBe(0);
  });

  it("untangles a crossing the one-pass order leaves", () => {
    // 1 and 2 on top; 2's child sorts first by id but 1's children pull it right
    const items = [
      { id: 1, deps: [] }, { id: 2, deps: [] },
      { id: 3, deps: [2] }, { id: 4, deps: [1] }, { id: 5, deps: [1] },
      { id: 6, deps: [3, 4] },
    ];
    expect(crossings(layoutGraph(items))).toBe(0);
  });
});
