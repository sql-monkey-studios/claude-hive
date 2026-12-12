// Who is building what (#493, human claims epic #488): ticket state for a human claim, the Overview lanes, the board and
// the available list with the Touches overlap flag.
import { describe, expect, it } from "vitest";
import type { GhIssue } from "../src/server/github.js";
import { assigneeClaims, tickets } from "../src/server/state.js";
import { available, board, lanes, parseTouches, touchesOverlap, type WorkProject } from "../src/server/work.js";

const T0 = "2026-12-11T10:00:00Z";
const T1 = "2026-12-11T12:00:00Z";
const epoch = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const issue = (n: number, labels: string[], extra: Partial<GhIssue> & { draft?: boolean } = {}): GhIssue =>
  ({ number: n, title: `t${n}`, html_url: `https://github.com/o/r/issues/${n}`, body: null, labels: labels.map((name) => ({ name })), assignees: [], user: { login: "tk" }, state: "open", created_at: T0, updated_at: T0, ...extra }) as GhIssue;
const assigned = (login: string) => [{ login }];
const pr = (n: number, closes: number, labels: string[] = [], extra: Partial<GhIssue> & { draft?: boolean } = {}) => issue(n, labels, { pull_request: {}, body: `Closes #${closes}`, updated_at: T1, ...extra });
const project = (id: string, issues: GhIssue[], repo = `o/${id}`, read = true): WorkProject => ({ id, name: id.toUpperCase(), repo, issues, tickets: tickets(issues, assigneeClaims(issues)), read });

describe("a ticket under a human claim", () => {
  it("is marked human, held by its assignee, and carries its last push (the PR's update, else the issue's)", () => {
    const [a, b] = tickets([issue(1, ["ready-for-agent", "claimed-by-human"], { assignees: assigned("ann") }), issue(2, ["ready-for-agent"], { assignees: assigned("sam") }), pr(10, 2)], assigneeClaims([issue(1, ["ready-for-agent"], { assignees: assigned("ann") }), issue(2, ["ready-for-agent"], { assignees: assigned("sam") })]));
    expect(a).toMatchObject({ number: 1, human: true, assignee: "ann", state: "working", lastPush: epoch(T0) });
    expect(b).toMatchObject({ number: 2, human: false, state: "in review", lastPush: epoch(T1) });
  });

  it("stays working while its PR is a draft, and is in review once the member marks it ready", () => {
    const base = issue(1, ["ready-for-agent", "claimed-by-human"], { assignees: assigned("ann") });
    const draft = tickets([base, pr(10, 1, [], { draft: true })], assigneeClaims([base]));
    const ready = tickets([base, pr(10, 1)], assigneeClaims([base]));
    expect(draft[0]).toMatchObject({ state: "working", pr: { number: 10 } });
    expect(ready[0]).toMatchObject({ state: "in review" });
  });

  it("an account's draft PR still reads as in review: only a member's draft is ignored", () => {
    const base = issue(1, ["ready-for-agent"], { assignees: assigned("tk") });
    expect(tickets([base, pr(10, 1, [], { draft: true })], assigneeClaims([base]))[0]!.state).toBe("in review");
  });
});

describe("lanes", () => {
  const accounts = [
    { handle: "tk", displayName: "TK", active: true },
    { handle: "sam", displayName: "Sam", active: true },
    { handle: "out", displayName: "Out", active: false },
    { handle: "gone", displayName: "Gone", active: false },
  ];
  const a = project("a", [
    issue(1, ["ready-for-agent"], { assignees: assigned("tk") }),
    issue(2, ["ready-for-agent"], { assignees: assigned("OUT") }),
    issue(3, ["ready-for-agent", "claimed-by-human"], { assignees: assigned("ann") }),
    issue(4, ["ready-for-agent"], { assignees: assigned("tk") }),
    pr(14, 4, ["review-blocked"]),
    issue(5, ["ready-for-agent"], { assignees: assigned("sam") }),
    pr(15, 5, ["review-passed"]),
    issue(6, ["ready-for-agent"]),
  ]);
  const out = lanes(accounts, [a]);

  it("has a lane per switched-in account, even empty, then Humans last", () => {
    expect(out.map((l) => l.label)).toEqual(["TK", "Sam", "Out", "Humans"]);
    expect(out.find((l) => l.label === "Sam")!.cards).toEqual([]);
  });

  it("keeps a switched-out account's lane only while it holds a ticket in development", () => {
    expect(out.find((l) => l.label === "Out")).toMatchObject({ active: false, cards: [expect.objectContaining({ number: 2 })] });
    expect(out.find((l) => l.label === "Gone")).toBeUndefined();
    expect(lanes(accounts, [project("a", [issue(6, ["ready-for-agent"])])]).map((l) => l.label)).toEqual(["TK", "Sam", "Humans"]);
  });

  it("shows only queued, working and review blocked tickets: not those waiting on review or the merger", () => {
    const tk = out.find((l) => l.label === "TK")!;
    expect(tk.cards.map((c) => [c.number, c.state])).toEqual([[4, "review blocked"], [1, "working"]]);
    expect(out.find((l) => l.label === "Sam")!.cards).toEqual([]);
  });

  it("names the member on each card of the Humans lane, and puts a human claim in no account's lane", () => {
    const humans = out.at(-1)!;
    expect(humans).toMatchObject({ kind: "humans", handle: null, cards: [{ number: 3, member: "ann", project: "a", projectName: "A", lastPush: epoch(T0) }] });
    expect(out.slice(0, -1).flatMap((l) => l.cards).map((c) => c.number)).not.toContain(3);
  });

  it("keeps a human claim whose login is also an account out of that account's lane", () => {
    const o = lanes(accounts, [project("a", [issue(3, ["ready-for-agent", "claimed-by-human"], { assignees: assigned("tk") })])]);
    expect(o.find((l) => l.label === "TK")!.cards).toEqual([]);
    expect(o.at(-1)!.cards.map((c) => [c.number, c.member])).toEqual([[3, "tk"]]);
  });

  it("omits a ticket held by a login that is no account", () => {
    const o = lanes(accounts, [project("a", [issue(7, ["ready-for-agent"], { assignees: assigned("stranger") })])]);
    expect(o.flatMap((l) => l.cards)).toEqual([]);
  });
});

describe("parseTouches", () => {
  it("reads the heading's own line and a list below it", () => {
    expect(parseTouches("x\n\n**Touches:** `hub/src/a.ts`, `./hub/test/`\n\nmore")).toEqual(["hub/src/a.ts", "hub/test"]);
    expect(parseTouches("**Touches**\n- `core/x.ts`\n- `core/y.ts`\n\n**Done when**\n- `not/this.ts`")).toEqual(["core/x.ts", "core/y.ts"]);
    expect(parseTouches("## Touches\n- `a/b.ts`\n")).toEqual(["a/b.ts"]);
  });
  it("ignores a prose line that merely starts with the word, and finds the real section after it", () => {
    expect(parseTouches("Touches nothing else in the hub.\n\n**Touches:** `a/b.ts`")).toEqual(["a/b.ts"]);
    expect(parseTouches("Touches nothing else.")).toEqual([]);
  });
  it("is empty without a Touches section", () => {
    expect(parseTouches(null)).toEqual([]);
    expect(parseTouches("Fixes `hub/src/a.ts`")).toEqual([]);
  });
});

describe("touchesOverlap", () => {
  it("counts a shared file, and a directory against any file below it", () => {
    expect(touchesOverlap(["hub/src/web/"], ["hub/src/web/App.tsx", "core/a.ts"])).toEqual(["hub/src/web/App.tsx"]);
    expect(touchesOverlap(["a/b.ts"], ["a/b.ts"])).toEqual(["a/b.ts"]);
    expect(touchesOverlap(["hub/src/web"], ["hub/src/webx/a.ts"])).toEqual([]);
  });
});

describe("board and available", () => {
  const body = (...paths: string[]) => `Does a thing.\n\n**Touches:** ${paths.map((p) => `\`${p}\``).join(", ")}`;
  const a = project("a", [
    issue(1, ["ready-for-agent", "high"], { assignees: assigned("tk"), body: body("hub/src/server/state.ts") }),
    issue(2, ["ready-for-agent", "claimed-by-human"], { assignees: assigned("ann"), body: body("hub/src/web/") }),
    issue(3, ["ready-for-agent", "low"], { body: body("hub/src/web/App.tsx"), created_at: T0 }),
    issue(4, ["ready-for-agent", "critical"], { body: body("docs/x.md"), created_at: T1 }),
    issue(5, ["ready-for-agent"], { body: "Depends on: #1" }),
    issue(6, ["ready-for-agent", "needs-info"]),
    issue(7, ["epic", "ready-for-agent"]),
    issue(8, ["ready-for-agent", "high"], { assignees: assigned("sam"), body: body("hub/src/server/state.ts") }),
    issue(9, ["ready-for-agent"], { body: body("x.ts") }),
    pr(19, 9),
    issue(10, ["ready-for-agent"], { body: "Depends on: o/b#1" }),
  ]);
  const b = project("b", [issue(1, ["ready-for-agent"]), issue(2, ["ready-for-agent", "critical"], { created_at: "2026-12-10T00:00:00Z" })]);
  const projects = [a, b];
  const dev = board(projects);

  it("the board lists tickets in development with their holder, state, last push, PR and touches", () => {
    expect(dev.map((e) => [e.project, e.number, e.holder, e.human, e.state])).toEqual([
      ["o/a", 1, "tk", false, "working"],
      ["o/a", 2, "ann", true, "working"],
      ["o/a", 8, "sam", false, "working"],
    ]);
    expect(dev[1]).toMatchObject({ touches: ["hub/src/web"], lastPush: epoch(T0), pr: null });
  });

  it("available skips epics, needs-info, dependants, claimed and PR'd tickets, and orders by priority, project, oldest", () => {
    const av = available(projects, dev);
    // unheld first: a#4 and b#2 critical (a is first in the hive), b#1 medium (a#10 waits on it), a#3 low; then the assigned
    // a#1 and a#8, both high. Not here: a#2 (human claim), a#5 (waits on #1), a#6 (needs-info), a#7 (epic), a#9 (has a PR).
    expect(av.map((e) => `${e.project}#${e.number}`)).toEqual(["o/a#4", "o/b#2", "o/b#1", "o/a#3", "o/a#1", "o/a#8"]);
    expect(av.find((e) => e.number === 8)).toMatchObject({ assignee: "sam", updatedAt: epoch(T0) });
  });

  it("flags a ticket whose Touches overlap a ticket in development, naming it and the shared path", () => {
    const av = available(projects, dev);
    expect(av.find((e) => e.project === "o/a" && e.number === 3)!.overlaps).toEqual([{ number: 2, paths: ["hub/src/web/App.tsx"] }]);
    expect(av.find((e) => e.number === 8)!.overlaps).toEqual([{ number: 1, paths: ["hub/src/server/state.ts"] }]);
    expect(av.find((e) => e.number === 4)!.overlaps).toEqual([]);
  });

  it("counts a dependency nobody can read as open: a repo the hive does not list, or a project the hub has not read", () => {
    const x = project("x", [issue(1, ["ready-for-agent"], { body: "Depends on: other/repo#5" }), issue(2, ["ready-for-agent"], { body: "Depends on: o/y#3" }), issue(3, ["ready-for-agent"], { body: "Depends on: #99" })]);
    const y = project("y", [], "o/y", false);
    // #99 is in a project the hub read and is not open there: closed. o/y#3 cannot be read: open.
    expect(available([x, y], board([x, y])).map((e) => e.number)).toEqual([3]);
    const y2 = project("y", [], "o/y", true);
    expect(available([x, y2], board([x, y2])).map((e) => e.number)).toEqual([2, 3]);
  });

  it("limits the list to one project when asked", () => {
    expect(available(projects, dev, "O/B").map((e) => e.number)).toEqual([2, 1]);
  });
});
