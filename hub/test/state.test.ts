import { describe, expect, it } from "vitest";
import { STUDIO_SETTINGS_DEFAULTS, priorityOf, type ChannelMessage, type StudioSettings } from "../src/shared/types.js";
import type { Account, GhIssue } from "../src/server/github.js";
import { claims, deriveState, progressOf, suggestions, tickets, toEpics, triagemaster, openDecisions, decidedDecisions, parseQuestion, inferRule, parseHiveConf } from "../src/server/state.js";

const NOW = 1_800_000_000;
const ok = { ok: true, at: NOW, error: null };
const accounts: Account[] = [
  { handle: "tk", displayName: "TK", rank: 1, reserve: false },
  { handle: "sam", displayName: "Sam", rank: 2, reserve: false },
  { handle: "spare", displayName: "spare", rank: 9, reserve: true },
];
let seq = 0;
const msg = (from: string, type: string, text: string, ago = 60): ChannelMessage => ({ id: `m${seq++}`, time: NOW - ago, from, type, text });
const issue = (n: number, labels: string[], extra: Partial<GhIssue> = {}): GhIssue => ({
  number: n, title: `t${n}`, html_url: `https://github.com/o/r/issues/${n}`, body: null,
  labels: labels.map((name) => ({ name })), assignees: [], user: { login: "tk" }, ...extra,
});
const pr = (n: number, body: string, labels: string[] = []) => issue(n, labels, { pull_request: {}, body });

describe("triagemaster", () => {
  it("is rank 1 with no TM message", () => expect(triagemaster(accounts, [], NOW)).toBe("tk"));
  it("is an unexpired stand-in", () => {
    expect(triagemaster(accounts, [msg("sam", "TM", `sam until failover ${NOW + 600}`)], NOW)).toBe("sam");
  });
  it("falls back to rank 1 once the stand-in expires", () => {
    expect(triagemaster(accounts, [msg("sam", "TM", `sam until failover ${NOW - 1}`), msg("tk", "HELLO", "up")], NOW)).toBe("tk");
  });
  it("passes down the queue to the highest account that is online with usage left", () => {
    const later = new Date((NOW + 3600) * 1000).toISOString();
    const hello = (h: string) => msg(h, "HELLO", "up");
    // tk is offline: sam holds it
    expect(triagemaster(accounts, [hello("sam")], NOW)).toBe("sam");
    // tk is online but out of 5-hour usage until later: still sam
    expect(triagemaster(accounts, [msg("tk", "USAGE", `100% 40% ${later} r5=${later}`), hello("sam")], NOW)).toBe("sam");
    // tk's window has reset: tk again
    const past = new Date((NOW - 60) * 1000).toISOString();
    expect(triagemaster(accounts, [msg("tk", "USAGE", `100% 40% ${later} r5=${past}`), hello("sam")], NOW)).toBe("tk");
    // a claim by an account that has since run out of usage is passed over
    expect(triagemaster(accounts, [msg("tk", "TM", `tk until failover ${NOW + 600}`), msg("tk", "USAGE", `40% 100% ${later}`), hello("sam")], NOW)).toBe("sam");
    // nobody viable: the top of the queue
    expect(triagemaster(accounts, [], NOW)).toBe("tk");
  });
  it("passes over an account whose beacon says repo_access=0 (#242); no field stays eligible", () => {
    const later = new Date((NOW + 3600) * 1000).toISOString();
    const usage = (h: string, extra: string) => msg(h, "USAGE", `10% 10% ${later} r5=${later} ${extra}`);
    expect(triagemaster(accounts, [usage("tk", "repo_access=0"), usage("sam", "repo_access=1")], NOW)).toBe("sam");
    expect(triagemaster(accounts, [usage("tk", "repo_access=1"), usage("sam", "repo_access=1")], NOW)).toBe("tk");
    expect(triagemaster(accounts, [usage("tk", ""), usage("sam", "")], NOW)).toBe("tk");
  });
  it("follows the same stops as taking tickets: own weekly stop, the reset-day spend, 100% always", () => {
    const inDays = (d: number) => new Date((NOW + d * 86400) * 1000).toISOString();
    const hello = (h: string) => msg(h, "HELLO", "up");
    const limits = (h: string) => ({ fiveHour: 95, weekly: h === "tk" ? 90 : 80, autoFile: true });
    const tm = (ms: ChannelMessage[], settings?: StudioSettings) => triagemaster(accounts, ms, NOW, undefined, limits, settings);
    // tk at 91% with its 90% stop two days off: sam (the queue: tk, sam)
    expect(tm([msg("tk", "USAGE", `5% 91% ${inDays(2)}`), hello("sam")])).toBe("sam");
    // at 89% tk keeps it: no hidden 85% level
    expect(tm([msg("tk", "USAGE", `5% 89% ${inDays(2)}`), hello("sam")])).toBe("tk");
    // a TM claim from tk over its stop doesn't hold
    expect(tm([msg("tk", "TM", `tk until failover ${NOW + 600}`), msg("tk", "USAGE", `5% 91% ${inDays(2)}`), hello("sam")])).toBe("sam");
    // inside the reset-day spend (default 24h) the stop is ignored, like tickets
    expect(tm([msg("tk", "USAGE", `5% 97% ${inDays(0.5)}`), hello("sam")])).toBe("tk");
    // a shorter reset-day spend setting
    expect(tm([msg("tk", "USAGE", `5% 97% ${inDays(0.5)}`), hello("sam")], { ...STUDIO_SETTINGS_DEFAULTS, resetSpendHours: 6 })).toBe("sam");
    // 100% even then
    expect(tm([msg("tk", "USAGE", `5% 100% ${inDays(0.5)}`), hello("sam")])).toBe("sam");
    // sam's own 80% stop
    expect(tm([msg("tk", "USAGE", `5% 91% ${inDays(2)}`), msg("sam", "USAGE", `5% 81% ${inDays(2)}`)])).toBe("tk");
    // 5h at its own 95% stop with the window open
    expect(tm([msg("tk", "USAGE", `95% 10% ${inDays(2)} r5=${inDays(0.1)}`), hello("sam")])).toBe("sam");
  });
  it("counts a machine offline after 75 min heard nothing, whatever offline_hours says (issue #185)", () => {
    const old = msg("tk", "HELLO", "up", 3 * 3600);
    expect(triagemaster(accounts, [old, msg("sam", "HELLO", "up")], NOW)).toBe("sam");
    expect(triagemaster(accounts, [msg("tk", "HELLO", "up", 3500), msg("sam", "HELLO", "up")], NOW)).toBe("tk");
  });
  it("the role follows the TM loop's ticks: 30 min without one hands it down, the first tick back returns it (issues #129, #185)", () => {
    const ms = [msg("tk", "HELLO", "up"), msg("sam", "HELLO", "up")]; // both heard 60 s ago
    const ticks = (tk: number | null, sam: number | null = NOW) => (h: string) => (h === "tk" ? tk : h === "sam" ? sam : null);
    const tm = (t?: (h: string) => number | null, extra: ChannelMessage[] = []) =>
      triagemaster(accounts, [...ms, ...extra], NOW, undefined, undefined, undefined, t);
    expect(tm(ticks(NOW - 120))).toBe("tk");
    expect(tm(ticks(NOW - 1700))).toBe("tk"); // 28 min: still the holder
    expect(tm(ticks(NOW - 1900))).toBe("sam"); // 31 min: the role passes down
    expect(tm(ticks(NOW))).toBe("tk"); // ticking again: back at the top
    expect(tm(ticks(null))).toBe("sam"); // a fresh HELLO is not a working TM loop
    expect(tm(undefined)).toBe("tk"); // nobody ticks (an older hive): the first account heard
    // the hub is the one source of truth (2026-12-01): a channel TICK from a machine whose runner cannot reach the hub no longer
    // holds the role (that machine steps down itself); with no hub tick record at all (an older caller) it still counts
    expect(tm(ticks(null), [msg("tk", "TICK", "ok", 300)])).toBe("sam");
    expect(tm(undefined, [msg("sam", "TICK", "ok", 300)])).toBe("sam");
    // a stand-in claim from a silent account does not hold either
    expect(tm(ticks(NOW - 1900), [msg("tk", "TM", `tk until failover ${NOW - 1900 + 21600}`, 1900)])).toBe("sam");
    // nobody ticking: the first account heard
    expect(tm(ticks(NOW - 1900, NOW - 1900))).toBe("tk");
  });
  it("11-28 replay: the hub drops a TM that went dark 3h ago although its last message is inside offline_hours (issue #185)", () => {
    const ms = [msg("tk", "USAGE", "40% 20%", 3 * 3600), msg("tk", "HELLO", "up", 3 * 3600), msg("sam", "HELLO", "up")];
    expect(triagemaster(accounts, ms, NOW, undefined, undefined, undefined, (h) => (h === "sam" ? NOW - 60 : null))).toBe("sam");
  });
  it("ignores a holder not in the roster", () => {
    expect(triagemaster(accounts, [msg("x", "TM", `stranger until failover ${NOW + 600}`)], NOW)).toBe("tk");
  });
});

describe("claims", () => {
  it("tracks CLAIM, clears on the claimer's RELEASE only, forgets after 24h", () => {
    const m = claims(
      [msg("sam", "CLAIM", "5", 100), msg("tk", "RELEASE", "5", 90), msg("sam", "CLAIM", "6", 80), msg("sam", "RELEASE", "6", 70),
        msg("tk", "CLAIM", "#7 starting", 60), msg("tk", "CLAIM", "8", 90_000)],
      NOW,
    );
    expect([...m.entries()]).toEqual([[5, "sam"], [7, "tk"]]);
  });
});

describe("tickets", () => {
  it("states and order: blocked, working, in review, passed, queued; most urgent first", () => {
    const issues = [
      issue(1, ["ready-for-agent", "low"]),
      issue(2, ["ready-for-agent", "high"]),
      issue(3, ["ready-for-agent"]),
      issue(4, ["p2"]),
      issue(5, ["ready-for-agent"]),
      issue(6, ["ready-for-agent"]),
      issue(9, ["needs-triage"]),
      pr(100, "Closes #4", ["review-passed"]),
      pr(101, "Fixes #5", ["review-blocked"]),
      pr(102, "Resolves #6"),
    ];
    const t = tickets(issues, new Map([[3, "sam"]]));
    expect(t.map((x) => [x.number, x.state])).toEqual([
      [5, "review blocked"], [3, "working"], [6, "in review"], [4, "review passed"], [2, "queued"], [1, "queued"],
    ]);
    expect(t.find((x) => x.number === 4)?.pr?.number).toBe(100);
  });

  it("lists PRs blocked first, then ready to merge, then awaiting review", () => {
    const s = deriveState({
      id: "p", name: "P", repo: "o/r", now: NOW, accounts, recent: [], latest: [], sources: { github: ok, channel: ok },
      issues: [issue(1, ["roadmap"]), pr(10, "Fixes #1"), pr(11, "", ["review-passed"]), pr(12, "Closes #3", ["review-blocked"])],
    });
    expect(s.prs.map((p) => [p.number, p.state, p.issues])).toEqual([
      [12, "review blocked", [3]], [11, "review passed", []], [10, "awaiting review", [1]],
    ]);
  });
});

describe("deriveState", () => {
  it("builds accounts, fires and a heartbeat-free stream", () => {
    const usage = "10% 20% 2026-11-24T14:00:00Z r5=2026-11-20T15:10:00Z agents=1 at=2026-11-20T12:00:00Z pace=ON_PACE mode=AT tmaker=on";
    const recent = [msg("sam", "HELLO", "", 200), msg("tk", "FIRE", "main red", 100), msg("tk", "INFO", "hi", 50), msg("old", "FIRE", "x", 90_000)];
    const latest = [msg("sam", "USAGE", usage, 120), msg("tk", "HELLO", "", 8 * 3600)];
    const s = deriveState({ id: "p", name: "P", repo: "o/r", now: NOW, accounts, issues: [], recent, latest, sources: { github: ok, channel: ok } });
    // tk last checked in 2h ago, so the role passes to sam, who is online with usage left
    expect(s.triagemaster).toBe("sam");
    expect(s.accounts.map((a) => [a.handle, a.role, a.online])).toEqual([["tk", "dev", false], ["sam", "triagemaster", true], ["spare", "reserve", false]]);
    expect(s.accounts[1].usage?.mode).toBe("AT");
    expect(s.fires.map((f) => f.text)).toEqual(["main red"]);
    expect(s.stream.map((m) => m.type)).toEqual(["FIRE", "INFO"]);
  });

describe("epics", () => {
  const epic = (number: number, state: "open" | "closed", total = 0, completed = 0): GhIssue => ({
    number, title: `Epic: Thing ${number}`, html_url: `u${number}`, body: null, labels: [{ name: "epic" }], assignees: [], user: null,
    state, sub_issues_summary: { total, completed, percent_completed: 0 },
  });

  it("fills each epic from its sub-issues and marks the ones in flight", () => {
    const e = toEpics([epic(3, "open", 4, 1), epic(1, "closed"), epic(2, "open")], new Set([2]));
    expect(e.map((x) => [x.number, x.title, x.percent, x.active])).toEqual([
      [1, "Thing 1", 100, false],
      [2, "Thing 2", 0, true],
      [3, "Thing 3", 25, false],
    ]);
    expect(progressOf("d", "D", e)).toEqual({ id: "d", name: "D", percent: 42, epics: 3, done: 1, underway: 2 });
  });

  it("reports zero for a project without epics", () => {
    expect(progressOf("m", "M", [])).toMatchObject({ percent: 0, epics: 0, done: 0, underway: 0 });
  });
});
});

describe("suggestions", () => {
  const issue = (number: number, labels: string[], body: string | null): GhIssue => ({
    number, title: `T${number}`, html_url: `u${number}`, body, labels: labels.map((name) => ({ name })), assignees: [], user: null,
  });
  const discord = 'Owner: "Fishing rod hook & grapple hook should do more damage."\n\nSource: owner in #hive, 2026-11-15 (ET), Discord message: 1571555231433752707';

  it("lists Discord reports waiting for a decision, with the poster and their words", () => {
    const s = suggestions([
      issue(3, ["needs-triage"], discord),
      issue(2, ["needs-triage"], "Found it myself. No Discord here."),
      issue(4, ["needs-triage", "approved"], discord),
      issue(5, ["ready-for-agent"], discord),
      issue(6, ["needs-triage"], "Players can fall through the floor on level 2\n\nSource: sam_p in #suggestions, 2026-11-18, Discord message: 12345678"),
    ]);
    expect(s.map((x) => [x.number, x.author, x.channel, x.quote, x.discordId])).toEqual([
      [3, "owner", "hive", "Fishing rod hook & grapple hook should do more damage.", "1571555231433752707"],
      [6, "sam_p", "suggestions", "Players can fall through the floor on level 2", "12345678"],
    ]);
  });
});


describe("owner decisions", () => {
  it("reads OWNER and DECISIONS_ISSUE from hive.conf", () => {
    expect(parseHiveConf('REPO="o/d"\nDECISIONS_ISSUE=1              # where decisions go\nOWNER="tkneeland"           # handle\n')).toEqual({ owner: "tkneeland", decisionsIssue: 1 });
    expect(parseHiveConf("# OWNER=x\nDECISIONS_ISSUE=\n")).toEqual({ owner: null, decisionsIssue: null });
  });
  it("lists the unchecked items under Open, labelled by their bold lead", () => {
    const body = [
      "Decisions that need a human.",
      "## Open",
      "- [ ] **#182/#183 Hold Q:** pick one. Recommended: #182.",
      "- [ ] **#154 H1** Server default port 24600?",
      "- [x] **done one** already settled",
      "",
      "- [ ] Stash upgrades with no bold lead at all, and a long tail of words",
      "## Decided",
      "- [ ] **old** not open",
    ].join("\n");
    expect(openDecisions(body)).toEqual([
      { key: "#182/#183 Hold Q", label: "#182/#183 Hold Q", text: "pick one.", options: [], recommended: "#182", next: null, rule: "owner-call" },
      { key: "#154 H1", label: "#154 H1", text: "Server default port 24600?", options: [], recommended: null, next: null, rule: "owner-call" },
      { key: "Stash upgrades with no bold lead at all,", label: "Stash upgrades with no bold lead at all,", text: "Stash upgrades with no bold lead at all, and a long tail of words", options: [], recommended: null, next: null, rule: "owner-call" },
    ]);
  });

  it("parses the structured question tags and the rule", () => {
    const q = parseQuestion("Port", "Which port? Options: 24600; 8080. Recommended: 24600. Next: update hive.conf. Rule: Secret");
    expect(q).toEqual({ text: "Which port?", options: ["24600", "8080"], recommended: "24600", next: "update hive.conf", rule: "secret" });
    expect(parseQuestion("x", "q. Rule: contradiction").rule).toBe("contradiction");
    expect(parseQuestion("Review bug PR #4", "file as a ticket?").rule).toBe("review-bug");
    expect(parseQuestion("Need API key", "q").rule).toBe("secret");
  });

  it("does not parse tags out of prose", () => {
    for (const t of ["what is next: ship or hold?", "the rule: be nice", "pick options: a or b", "NEXT: x", "Has options: yes? ok"]) {
      expect(parseQuestion("Q", t)).toEqual({ text: t, options: [], recommended: null, next: null, rule: "owner-call" });
    }
  });

  it("handles odd spacing and bold tags", () => {
    expect(parseQuestion("Q", "Pick?   Options:a;b ;  c.\tRecommended:  b (cheap)! **Next:** ship. **Rule**: secret")).toEqual({
      text: "Pick?", options: ["a", "b", "c"], recommended: "b (cheap)", next: "ship", rule: "secret",
    });
    expect(parseQuestion("Q", "**Options:** x; y").options).toEqual(["x", "y"]);
    expect(parseQuestion("Q", "Options: x; y").text).toBe("");
  });

  it("infers rules only from explicit phrases", () => {
    expect(inferRule("how many tokens per run?")).toBe("owner-call");
    expect(inferRule("Token economy")).toBe("owner-call");
    expect(inferRule("Ticket 5")).toBe("owner-call");
    expect(inferRule("Need api key")).toBe("secret");
    expect(inferRule("[REVIEW-BUG] PR 3")).toBe("review-bug");
    expect(inferRule("ticket-maker mode")).toBe("ticket-maker");
  });

  it("keeps duplicate Decided labels", () => {
    expect(decidedDecisions("## Decided\n- [x] **A** one\n- [x] **A** two").map((d) => d.text)).toEqual(["one", "two"]);
  });

  it("lists checked items under Decided", () => {
    const body = ["## Open", "- [ ] **a** open", "## Decided", "- [x] **Port** Chose 24600. Rule: owner-call", "- [ ] **no** unchecked", "- [x] plain settled line"].join("\n");
    expect(decidedDecisions(body)).toEqual([
      { label: "Port", text: "Chose 24600.", rule: "owner-call" },
      { label: "plain settled line", text: "plain settled line", rule: "owner-call" },
    ]);
  });
});

describe("priority labels (#132)", () => {
  it("maps the old p1/p2/p3 onto high/medium/low and reads the new ones as given", () => {
    expect(priorityOf(["p1"])).toBe("high");
    expect(priorityOf(["p2"])).toBe("medium");
    expect(priorityOf(["p3"])).toBe("low");
    expect(priorityOf(["critical"])).toBe("critical");
    expect(priorityOf(["ready-for-agent"])).toBeNull();
  });
  it("takes the most urgent when both generations are present", () => {
    expect(priorityOf(["p3", "high"])).toBe("high");
    expect(priorityOf(["low", "critical", "p1"])).toBe("critical");
  });
  it("orders tickets critical, high/p1, unlabelled as medium/p2, low/p3", () => {
    const t = tickets(
      [issue(1, ["ready-for-agent", "p3"]), issue(2, ["ready-for-agent"]), issue(3, ["ready-for-agent", "p1"]), issue(4, ["ready-for-agent", "critical"]), issue(5, ["ready-for-agent", "medium"])],
      new Map(),
    );
    expect(t.map((x) => [x.number, x.priority])).toEqual([[4, "critical"], [3, "high"], [2, null], [5, "medium"], [1, "low"]]);
  });
});
