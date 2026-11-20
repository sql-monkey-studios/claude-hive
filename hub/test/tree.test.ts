import { describe, expect, it } from "vitest";
import type { GhIssue } from "../src/server/github.js";
import { epicTickets, gateNumbers, parseDeps, toEpics } from "../src/server/state.js";
import { layoutTiers, splitLinked, treeEdges } from "../src/web/tree-layout.js";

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
