import { describe, expect, it } from "vitest";
import type { HiveConfig } from "../src/shared/config.js";
import type { Pace } from "../src/pace.js";
import { err, ok, type Result } from "../src/result.js";
import type { Issue, MergedPr, Pr, ProjectSnapshot, TrackerSnapshot } from "../src/tracker.js";
import { OWN_WRITE_SLACK_MS, RETRY_MS, STALL_MS, UNREADABLE_GRACE_MS, HUMAN_CLAIM_LABEL, VERIFYING_LABEL, workFor, type WakeInput } from "../src/wake.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const REPO = "acme/game";
const iso = (ms: number) => new Date(ms).toISOString();
const LONG_AGO = iso(NOW - 24 * 3600_000);

const hive: HiveConfig = {
  id: "acme/acme-hive",
  settings: { name: "Acme", hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null },
  projects: [{ repo: REPO, paused: false, ticketMaker: "suggestions", mergeMethod: "merge", rules: {} }],
  accounts: {},
};

const issue = (o: Partial<Issue> & { number: number }): Issue => ({ title: "t", labels: [], assignees: [], createdAt: LONG_AGO, updatedAt: LONG_AGO, ...o });
const pr = (o: Partial<Pr> & { number: number }): Pr => ({
  title: "p",
  author: "alice",
  isDraft: false,
  labels: ["review-passed"],
  createdAt: LONG_AGO,
  updatedAt: LONG_AGO,
  headRef: `b${o.number}`,
  headSha: `sha${o.number}`,
  baseRef: "main",
  mergeable: "MERGEABLE",
  reviewDecision: null,
  checks: [],
  ...o,
});
const snap = (o: { prs?: Pr[]; issues?: Issue[] } = {}, fetchedAt = NOW - 30_000): TrackerSnapshot => ({
  hive: hive.id,
  fetchedAt,
  projects: { [REPO]: ok<ProjectSnapshot>({ repo: REPO, defaultBranch: "main", mainState: "SUCCESS", mainSha: "x", prs: o.prs ?? [], issues: o.issues ?? [] }) },
});
/** the last pass ended cleanly an hour minus a minute ago (inside RETRY_MS), with these standing keys */
const lastPass = (keys: string[] | null = [], over: Partial<NonNullable<WakeInput["last"]>> = {}) => ({ endedAt: NOW - RETRY_MS + 60_000, clean: true, keys, ...over });

const wake = (o: Partial<WakeInput>) => workFor({ login: "alice", role: "developer", hive, tracker: snap(), pace: null, last: lastPass(), now: NOW, ...o });
const READY = "ready-for-agent";

describe("wake gate (#373)", () => {
  it("a developer with nothing assigned and no PR of its own runs no pass, and says why", () => {
    const w = wake({ tracker: snap({ issues: [issue({ number: 1, labels: [READY], assignees: ["bob"] })], prs: [pr({ number: 2, author: "bob" })] }) });
    expect(w).toMatchObject({ work: false, why: "idle: no assigned ticket or own PR needing action" });
  });

  it("fails open: a missing, stale or unreadable snapshot is work", () => {
    expect(wake({ tracker: null })).toMatchObject({ work: true, why: "the tracker snapshot is missing" });
    expect(wake({ tracker: snap({}, NOW - 11 * 60_000) })).toMatchObject({ work: true, why: "the tracker snapshot is stale" });
    expect(wake({ tracker: { hive: hive.id, fetchedAt: NOW, projects: {} } }).work).toBe(true);
    expect(wake({ tracker: { hive: hive.id, fetchedAt: NOW, projects: { [REPO]: err("rate limited") } } }).why).toContain("unreadable");
  });

  it("#452: a project read that failed just now starts no pass; one that keeps failing starts one, then waits RETRY_MS", () => {
    const failed = (since: number): TrackerSnapshot => ({ hive: hive.id, fetchedAt: NOW, projects: { [REPO]: err("HTTP 502") }, failedSince: { [REPO]: since } });
    const first = wake({ tracker: failed(NOW - 10_000) });
    expect(first.work).toBe(false);
    expect(first.why).toContain("unreadable");
    // still inside the grace, whatever the last pass was
    expect(wake({ tracker: failed(NOW - UNREADABLE_GRACE_MS + 1000), last: null }).work).toBe(false);
    // lasting: a pass, with a standing key
    const lasting = wake({ tracker: failed(NOW - UNREADABLE_GRACE_MS) });
    expect(lasting).toMatchObject({ work: true, keys: [`unreadable:${REPO}`] });
    expect(lasting.why).toContain("unreadable");
    // the pass that saw it left the same key: no second pass until RETRY_MS has gone by
    const again = wake({ tracker: failed(NOW - 20 * 60_000), last: lastPass([`unreadable:${REPO}`]) });
    expect(again.work).toBe(false);
    expect(wake({ tracker: failed(NOW - 20 * 60_000), last: lastPass([`unreadable:${REPO}`], { endedAt: NOW - RETRY_MS }) }).work).toBe(true);
    // a snapshot written before failedSince existed still fails open at once
    expect(wake({ tracker: { hive: hive.id, fetchedAt: NOW, projects: { [REPO]: err("old") } } }).work).toBe(true);
  });

  it("no pass at a usage stop, even with work", () => {
    const pace = { maxWorkers: 0, stop: "weekly" } as Pace;
    expect(wake({ pace, tracker: snap({ issues: [issue({ number: 1, labels: [READY], assignees: ["alice"] })] }) })).toMatchObject({ work: false, why: "at its weekly stop" });
  });

  it("an assigned ready ticket with no PR wakes a developer; one with its PR open does not", () => {
    const t = issue({ number: 5, labels: [READY], assignees: ["Alice"] });
    expect(wake({ tracker: snap({ issues: [t] }), last: lastPass(null) })).toMatchObject({ work: true, why: `assigned ticket ${REPO}#5` });
    expect(wake({ tracker: snap({ issues: [t], prs: [pr({ number: 9, headRef: "5-fix-it" })] }), last: lastPass([]) }).work).toBe(false);
  });

  it("a ready ticket in a paused project is not work to start", () => {
    const paused = { ...hive, projects: [{ ...hive.projects[0]!, paused: true }] };
    expect(wake({ hive: paused, tracker: snap({ issues: [issue({ number: 5, labels: [READY], assignees: ["alice"] })] }) }).work).toBe(false);
  });

  it("an own PR that is review-blocked, conflicting or red wakes its author", () => {
    for (const [p, why] of [
      [pr({ number: 3, labels: ["review-blocked"] }), "review-blocked"],
      [pr({ number: 3, mergeable: "CONFLICTING" }), "conflicting"],
      [pr({ number: 3, checks: [{ name: "core", status: "COMPLETED", conclusion: "FAILURE" }] }), "failing checks"],
    ] as const)
      expect(wake({ tracker: snap({ prs: [p] }) })).toMatchObject({ work: true, why: `PR ${REPO}#3 needs action: ${why}` });
    // still running checks are not a failure
    expect(wake({ tracker: snap({ prs: [pr({ number: 3, checks: [{ name: "core", status: "IN_PROGRESS", conclusion: null }] })] }) }).work).toBe(false);
  });

  it("activity on an own PR or assigned issue since the last pass wakes the developer (a question, an [INTEGRATOR] rebase ask)", () => {
    const fresh = iso(NOW - 60_000);
    expect(wake({ tracker: snap({ prs: [pr({ number: 3, updatedAt: fresh })] }) })).toMatchObject({ work: true, why: `activity on ${REPO}#3 since the last pass` });
    expect(wake({ tracker: snap({ issues: [issue({ number: 4, labels: ["ready-for-human"], assignees: ["alice"], updatedAt: fresh })] }) }).work).toBe(true);
    // activity before the last pass ended was that pass's own
    expect(wake({ tracker: snap({ prs: [pr({ number: 3, updatedAt: iso(NOW - RETRY_MS) })] }) }).work).toBe(false);
  });

  describe("#491: a ticket under a human claim (claimed-by-human) is nobody's work", () => {
    const claimed = (o: Partial<Issue> = {}) => issue({ number: 491, labels: [READY, HUMAN_CLAIM_LABEL], assignees: ["alice"], ...o });
    it("a claimed ticket assigned to the account's own login gives no build key and no activity wake", () => {
      for (const last of [null, lastPass([]), lastPass(null), lastPass([`ticket:${REPO}#491`], { endedAt: NOW - RETRY_MS })])
        expect(wake({ tracker: snap({ issues: [claimed({ updatedAt: iso(NOW - 60_000) })] }), last })).toMatchObject({ work: false, why: "idle: no assigned ticket or own PR needing action", keys: [] });
      // the same ticket without the label is standing work
      expect(wake({ tracker: snap({ issues: [claimed({ labels: [READY] })] }), last: null }).keys).toEqual([`ticket:${REPO}#491`]);
    });

    it("the triagemaster does not assign it, chase it as a stall, or count it as an empty queue", () => {
      const tmWake = (issues: Issue[], h: HiveConfig = hive) => wake({ role: "triagemaster", hive: h, tracker: snap({ issues }) });
      const stale = iso(NOW - STALL_MS - 60_000);
      expect(tmWake([claimed({ assignees: [], updatedAt: LONG_AGO })]).work).toBe(false);
      expect(tmWake([claimed({ assignees: ["bob"], updatedAt: stale })]).work).toBe(false);
      expect(tmWake([claimed({ assignees: ["bob"], labels: [READY] , updatedAt: stale })]).work).toBe(true);
      const full: HiveConfig = { ...hive, projects: [{ ...hive.projects[0]!, ticketMaker: "full" }] };
      const epic = issue({ number: 1, labels: ["epic"] });
      expect(tmWake([epic, claimed()], full).keys).toEqual([`epics:${REPO}`]);
    });

    it("#506: the quiet clock's Decision (ready-for-human beside claimed-by-human) gives no unassign key; an epic or an unclaimed decision still does", () => {
      const tmWake = (issues: Issue[]) => wake({ role: "triagemaster", tracker: snap({ issues }), last: null });
      const decision = claimed({ number: 506, labels: [READY, HUMAN_CLAIM_LABEL, "ready-for-human"], assignees: ["bob"], updatedAt: iso(NOW - 60_000) });
      expect(tmWake([decision])).toMatchObject({ work: false, keys: [] });
      expect(tmWake([{ ...decision, labels: [READY, "ready-for-human"] }]).keys).toEqual([`unassign:${REPO}#506`]);
      expect(tmWake([{ ...decision, labels: [READY, HUMAN_CLAIM_LABEL, "ready-for-human", "epic"] }]).keys).toEqual([`unassign:${REPO}#506`]);
    });

    it("the triagemaster does not take it back from an absent account, though it takes an unclaimed one", () => {
      const absence = { bob: { kind: "silent", hours: 20 } } as const;
      const tmAbsent = (labels: string[]) => wake({ role: "triagemaster", tracker: snap({ issues: [issue({ number: 5, labels, assignees: ["bob"], updatedAt: iso(NOW - 60_000) })] }), absence });
      expect(tmAbsent([READY, HUMAN_CLAIM_LABEL])).toMatchObject({ work: false, keys: [] });
      expect(tmAbsent([READY]).keys).toEqual([`absent:${REPO}#5:bob`]);
    });
  });

  describe("#492: whoever holds a ticket holds its PR, and a take-over hands the work over", () => {
    const held = (o: Partial<Issue> = {}) => issue({ number: 7, labels: [READY], assignees: ["alice"], ...o });
    const member = (o: Partial<Pr> = {}) => pr({ number: 70, author: "bob", headRef: "7-thing", labels: [], ...o });
    it("the holder is woken for a blocked, conflicting or red PR a member authored, and the author is not", () => {
      for (const bad of [{ labels: ["review-blocked"] }, { mergeable: "CONFLICTING" as const }, { checks: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }] }]) {
        const tracker = snap({ issues: [held()], prs: [member(bad as Partial<Pr>)] });
        expect(wake({ tracker, last: null }).keys.some((k) => k.startsWith(`pr:${REPO}#70:`))).toBe(true);
        expect(wake({ login: "bob", tracker, last: null }).keys.some((k) => k.startsWith("pr:"))).toBe(false);
      }
    });
    it("a PR tied by its closing link, or by a type/issue-N branch, is the holder's too", () => {
      const blocked = { labels: ["review-blocked"] };
      expect(wake({ tracker: snap({ issues: [held()], prs: [member({ ...blocked, headRef: "weird", closes: [7] })] }), last: null }).keys.some((k) => k.startsWith("pr:"))).toBe(true);
      expect(wake({ tracker: snap({ issues: [held()], prs: [member({ ...blocked, headRef: "feat/issue-7-thing" })] }), last: null }).keys.some((k) => k.startsWith("pr:"))).toBe(true);
      // a PR of nobody's ticket stays its author's
      expect(wake({ tracker: snap({ issues: [held()], prs: [member({ ...blocked, headRef: "8-other" })] }), last: null }).keys).toEqual([`ticket:${REPO}#7`]);
    });
    it("a fork's PR is tied to no ticket, and a PR on the author's own ticket is not also the holder of a ticket it names", () => {
      const blocked = { labels: ["review-blocked"] };
      expect(wake({ tracker: snap({ issues: [held()], prs: [member({ ...blocked, fork: true, closes: [7] })] }), last: null }).keys).toEqual([`ticket:${REPO}#7`]);
      const carols = pr({ number: 72, author: "carol", headRef: "12-x", closes: [7], labels: ["review-blocked"] });
      const issues = [held(), issue({ number: 12, labels: [READY], assignees: ["carol"] })];
      expect(wake({ tracker: snap({ issues, prs: [carols] }), last: null }).keys.some((k) => k.startsWith("pr:"))).toBe(false);
      expect(wake({ login: "carol", tracker: snap({ issues, prs: [carols] }), last: null }).keys.some((k) => k.startsWith("pr:"))).toBe(true);
    });
    it("a ready member's PR is the ticket's work in review; a member's draft is work to continue", () => {
      expect(wake({ tracker: snap({ issues: [held()], prs: [member()] }), last: null }).keys).toEqual([]);
      expect(wake({ tracker: snap({ issues: [held()], prs: [member({ isDraft: true })] }), last: null }).keys).toEqual([`ticket:${REPO}#7`]);
    });
    it("a take-over yields one hand-over wake for the account that held the ticket, and none for others", () => {
      const taken = issue({ number: 7, labels: [READY, HUMAN_CLAIM_LABEL], assignees: ["bob"] });
      const own = pr({ number: 71, author: "alice", headRef: "7-thing", labels: [] });
      expect(wake({ tracker: snap({ issues: [taken], prs: [own] }), last: null })).toMatchObject({ work: true, keys: [`handover:${REPO}#7`] });
      // held through a standing ticket key of the last pass, no PR yet
      expect(wake({ tracker: snap({ issues: [taken] }), last: lastPass([`ticket:${REPO}#7`]) }).keys).toEqual([`handover:${REPO}#7`]);
      // the account that never held it, and the member itself, get nothing
      expect(wake({ tracker: snap({ issues: [taken] }), last: lastPass([]) }).work).toBe(false);
      expect(wake({ login: "bob", tracker: snap({ issues: [taken], prs: [own] }), last: null }).keys).toEqual([]);
      // its `[HANDOVER]` comment ends it for good, whoever comments on the ticket after
      for (const lastComment of [{ author: "Alice", updatedAt: LONG_AGO }, { author: "bob", updatedAt: iso(NOW - 60_000) }])
        expect(wake({ tracker: snap({ issues: [{ ...taken, handedOver: ["alice"], lastComment }], prs: [own] }), last: null }).keys).toEqual([]);
      // a member added beside the account, not in its place, is a take-over too
      expect(wake({ tracker: snap({ issues: [{ ...taken, assignees: ["alice", "bob"] }], prs: [own] }), last: null }).keys).toEqual([`handover:${REPO}#7`]);
      // the PR is under the claim: nobody is woken for its block
      expect(wake({ tracker: snap({ issues: [taken], prs: [{ ...own, labels: ["review-blocked"] }] }), last: null }).keys).toEqual([`handover:${REPO}#7`]);
    });
  });

  describe("#708: a stuck PR whose ticket is closed wakes once, not every RETRY_MS", () => {
    // ticket 484 is closed: it is not among the snapshot's (open) issues
    const left = (o: Partial<Pr> = {}) => pr({ number: 541, headRef: "feat/issue-484-glass", labels: ["review-blocked"], mergeable: "CONFLICTING", ...o });
    const KEY = `closedpr:${REPO}#541:sha541`;
    const WHY = `PR ${REPO}#541 needs action: review-blocked (its ticket is closed)`;
    const stuck = snap({ prs: [left()] });
    const retried = (keys: string[], over: Partial<NonNullable<WakeInput["last"]>> = {}) => lastPass(keys, { endedAt: NOW - RETRY_MS, ...over });

    it("wakes the author the first time, and not again on the retry timer however long it stays open", () => {
      expect(wake({ tracker: stuck })).toEqual({ work: true, why: WHY, keys: [KEY] });
      for (const now of [NOW, NOW + 30 * 24 * 3600_000])
        expect(wake({ tracker: snap({ prs: [left()] }, now - 30_000), last: retried([KEY]), now })).toEqual({ work: false, why: "idle: no assigned ticket or own PR needing action", keys: [KEY] });
    });

    it("wakes again for a new head, and after a pass that did not end cleanly or never ran", () => {
      expect(wake({ tracker: snap({ prs: [left({ headSha: "new" })] }), last: retried([KEY]) })).toMatchObject({ work: true, why: WHY });
      expect(wake({ tracker: stuck, last: retried([KEY], { clean: false }) })).toMatchObject({ work: true, why: `${WHY} (the last pass did not end cleanly)` });
      for (const last of [null, lastPass(null)]) expect(wake({ tracker: stuck, last }).work).toBe(true);
    });

    it("once per head, however the trouble reads: GitHub still computing mergeability, or checks failing, running, then conflicting", () => {
      const red = { name: "core", status: "COMPLETED", conclusion: "FAILURE" as const };
      const running = { name: "core", status: "IN_PROGRESS", conclusion: null };
      for (const o of [{ mergeable: "UNKNOWN" }, { checks: [running] }, { checks: [red] }, { mergeable: "CONFLICTING" }]) {
        const tracker = snap({ prs: [left({ labels: [], mergeable: "MERGEABLE", ...o })] });
        expect(wake({ tracker, last: retried([KEY]) })).toMatchObject({ work: false, keys: [KEY] });
      }
      // a PR that was never stuck has no key to keep
      expect(wake({ tracker: snap({ prs: [left({ labels: [], mergeable: "UNKNOWN" })] }), last: retried([]) }).keys).toEqual([]);
    });

    it("failing checks alone, and a PR tied only by its closing link, are once per head too", () => {
      const red = left({ labels: [], mergeable: "MERGEABLE", checks: [{ name: "core", status: "COMPLETED", conclusion: "FAILURE" }] });
      expect(wake({ tracker: snap({ prs: [red] }) })).toMatchObject({ work: true, why: `PR ${REPO}#541 needs action: failing checks (its ticket is closed)`, keys: [KEY] });
      expect(wake({ tracker: snap({ prs: [left({ headRef: "weird", closes: [484] })] }) }).keys).toEqual([KEY]);
    });

    it("a spent key never justifies a pass beside other work: not when another key goes, and the other work gives the reason", () => {
      expect(wake({ tracker: stuck, last: lastPass([KEY, `ticket:${REPO}#5`]) })).toMatchObject({ work: false, keys: [KEY] });
      const both = snap({ prs: [left()], issues: [issue({ number: 5, labels: [READY], assignees: ["alice"] })] });
      const last = [KEY, `ticket:${REPO}#5`];
      expect(wake({ tracker: both, last: lastPass(last) })).toMatchObject({ work: false, why: `waiting: the last pass left the same work (assigned ticket ${REPO}#5); trying again in 1 min` });
      expect(wake({ tracker: both, last: retried(last) })).toMatchObject({ work: true, why: `assigned ticket ${REPO}#5 (trying again)`, keys: last });
      expect(wake({ tracker: stuck, last: lastPass([KEY]), messages: 1 })).toMatchObject({ work: true, messagesOnly: true, keys: [KEY] });
    });

    it("a PR tied to an open ticket, to no ticket, or from a fork is tried again after RETRY_MS as before", () => {
      for (const [p, issues] of [
        [left(), [issue({ number: 484, labels: ["ready-for-human"], assignees: ["alice"] })]],
        [left({ headRef: "b541" }), []],
        // one of its two tickets is still open
        [left({ closes: [9] }), [issue({ number: 9, labels: ["ready-for-human"], assignees: ["alice"] })]],
        [left({ fork: true }), []],
      ] as const) {
        const tracker = snap({ prs: [p], issues: [...issues] });
        const key = `pr:${REPO}#541:review-blocked:sha541`;
        expect(wake({ tracker, last: retried([key]) })).toMatchObject({ work: true, why: `PR ${REPO}#541 needs action: review-blocked (trying again)`, keys: [key] });
      }
    });

    it("the triagemaster is told once of one it does not hold, to have a member asked about closing it", () => {
      const tm = (o: Partial<WakeInput>) => wake({ login: "tm", role: "triagemaster", tracker: stuck, ...o });
      const why = `PR ${REPO}#541 is review-blocked and left open on a closed ticket: ask a member whether to close it`;
      expect(tm({ last: lastPass([]) })).toEqual({ work: true, why, keys: [KEY] });
      expect(tm({ last: retried([KEY]) })).toEqual({ work: false, why: "idle: nothing to triage, review, assign or chase", keys: [KEY] });
      // a triagemaster that holds it gets the holder's key, and only that one
      expect(tm({ login: "alice", last: lastPass([]) })).toEqual({ work: true, why: WHY, keys: [KEY] });
      // a developer that does not hold it gets nothing; a stuck PR on an open ticket is not the triagemaster's
      expect(wake({ login: "bob", tracker: stuck }).keys).toEqual([]);
      expect(tm({ tracker: snap({ prs: [left()], issues: [issue({ number: 484, labels: ["ready-for-human"] })] }) }).keys).toEqual([]);
    });

    it("no stall is chased on it, and a paused project's is not the triagemaster's", () => {
      const quiet = snap({ prs: [left({ author: "bob", updatedAt: iso(NOW - STALL_MS - 60_000) })] });
      expect(wake({ login: "tm", role: "triagemaster", tracker: quiet, last: lastPass([KEY]) })).toMatchObject({ work: false, keys: [KEY] });
      const paused: HiveConfig = { ...hive, projects: [{ ...hive.projects[0]!, paused: true }] };
      expect(wake({ login: "tm", role: "triagemaster", hive: paused, tracker: stuck }).keys).toEqual([]);
      expect(wake({ hive: paused, tracker: stuck }).keys).toEqual([KEY]);
    });

    it("a project that could not be read keeps what is spent, and it starts no pass", () => {
      const failed = (since: number): TrackerSnapshot => ({ hive: hive.id, fetchedAt: NOW, projects: { [REPO]: err("HTTP 502") }, failedSince: { [REPO]: since } });
      expect(wake({ tracker: failed(NOW - 10_000), last: retried([KEY]) })).toMatchObject({ work: false, keys: [KEY] });
      const lasting = failed(NOW - UNREADABLE_GRACE_MS);
      expect(wake({ tracker: lasting, last: retried([KEY]) })).toMatchObject({ work: true, why: `the tracker snapshot of ${REPO} is unreadable`, keys: [KEY, `unreadable:${REPO}`] });
      expect(wake({ tracker: lasting, last: lastPass([KEY, `unreadable:${REPO}`]) }).work).toBe(false);
      // nothing is spent after an unclean pass, so nothing is carried: the PR wakes again once it can be read
      expect(wake({ tracker: failed(NOW - 10_000), last: retried([KEY], { clean: false }) }).keys).toEqual([]);
    });
  });

  describe("#415: no hourly pass for work that only waits on live verification", () => {
    it("an assigned ready ticket labelled verifying gives no key, so the developer is idle, not trying again", () => {
      const t = issue({ number: 336, labels: [READY, VERIFYING_LABEL], assignees: ["alice"] });
      for (const last of [lastPass([]), lastPass(null), lastPass([`ticket:${REPO}#336`], { endedAt: NOW - RETRY_MS })])
        expect(wake({ tracker: snap({ issues: [t] }), last })).toMatchObject({ work: false, why: "idle: no assigned ticket or own PR needing action", keys: [] });
      // the same ticket without the label is still standing work
      expect(wake({ tracker: snap({ issues: [issue({ number: 336, labels: [READY], assignees: ["alice"] })] }), last: null }).keys).toEqual([`ticket:${REPO}#336`]);
      // reopened by the hub as fix-failed with the label still on: work again
      expect(wake({ tracker: snap({ issues: [issue({ number: 336, labels: [READY, VERIFYING_LABEL, "fix-failed"], assignees: ["alice"] })] }), last: lastPass([]) }).keys).toEqual([`ticket:${REPO}#336`]);
    });

    it("a verifying ticket is not a stall the TM chases", () => {
      const quiet = (labels: string[]) => snap({ issues: [issue({ number: 8, labels, assignees: ["bob"], updatedAt: iso(NOW - STALL_MS - 60_000) })] });
      expect(wake({ role: "triagemaster", tracker: quiet([READY, VERIFYING_LABEL]) }).work).toBe(false);
      expect(wake({ role: "triagemaster", tracker: quiet([READY]) }).work).toBe(true);
    });

    it("#710: a verifying ticket the hub sent back with needs-triage is the triagemaster's to judge, and no developer's work", () => {
      const t = issue({ number: 9, labels: [READY, VERIFYING_LABEL, "needs-triage"], assignees: ["bob"], updatedAt: iso(NOW - STALL_MS - 60_000) });
      const unassigned = { ...t, number: 10, assignees: [] };
      expect(wake({ login: "tm", role: "triagemaster", tracker: snap({ issues: [t, unassigned] }), last: lastPass([]) }).keys).toEqual([`triage:${REPO}#10`, `triage:${REPO}#9`]);
      // the assignee gets no ticket key, even as the triagemaster, and no stall is chased
      expect(wake({ login: "bob", role: "triagemaster", tracker: snap({ issues: [t] }), last: lastPass([]) }).keys).toEqual([`triage:${REPO}#9`]);
      expect(wake({ login: "bob", tracker: snap({ issues: [t] }), last: lastPass([]) })).toMatchObject({ work: false, keys: [] });
    });

    it("the account's own newest comment is not activity; anyone else's is, and so is a later update", () => {
      const fresh = iso(NOW - 60_000);
      const mine = { author: "Alice", updatedAt: fresh };
      const t = (o: Partial<Parameters<typeof issue>[0]>) => snap({ issues: [issue({ number: 4, labels: ["ready-for-human"], assignees: ["alice"], updatedAt: fresh, ...o })] });
      expect(wake({ tracker: t({ lastComment: mine }) }).work).toBe(false);
      expect(wake({ tracker: snap({ prs: [pr({ number: 3, updatedAt: fresh, lastComment: mine })] }) }).work).toBe(false);
      expect(wake({ tracker: t({ lastComment: { author: "bob", updatedAt: fresh } }) })).toMatchObject({ work: true, why: `activity on ${REPO}#4 since the last pass` });
      expect(wake({ tracker: snap({ prs: [pr({ number: 3, updatedAt: fresh, lastComment: { author: "bob", updatedAt: fresh } })] }) }).work).toBe(true);
      // something else changed the item after the account's own comment (a label, an edit, a push)
      expect(wake({ tracker: t({ lastComment: { author: "alice", updatedAt: iso(NOW - 60_000 - OWN_WRITE_SLACK_MS - 1000) } }) }).work).toBe(true);
      // the account edited its comment after someone else's later change: the item's update is older than the comment's
      // edit, and that change is still activity
      expect(wake({ tracker: t({ lastComment: { author: "alice", updatedAt: iso(NOW - 30_000) } }) }).work).toBe(true);
      expect(wake({ tracker: snap({ prs: [pr({ number: 3, updatedAt: fresh, lastComment: { author: "alice", updatedAt: iso(NOW - 30_000) } })] }) }).work).toBe(true);
      // no comment known: any update since the last pass is activity, as before
      expect(wake({ tracker: t({ lastComment: null }) }).work).toBe(true);
    });
  });

  it("standing work the last pass left unchanged waits RETRY_MS; changed work, an unclean end or no record wakes at once", () => {
    const blocked = snap({ issues: [issue({ number: 5, labels: [READY], assignees: ["alice"] })] });
    const keys = [`ticket:${REPO}#5`];
    const waiting = wake({ tracker: blocked, last: lastPass(keys) });
    expect(waiting.work).toBe(false);
    expect(waiting.why).toMatch(/^waiting: the last pass left the same work \(assigned ticket acme\/game#5\); trying again in 1 min$/);
    expect(wake({ tracker: blocked, last: lastPass(keys, { endedAt: NOW - RETRY_MS }) })).toMatchObject({ work: true, why: `assigned ticket ${REPO}#5 (trying again)` });
    expect(wake({ tracker: blocked, last: lastPass(keys, { clean: false }) }).why).toContain("did not end cleanly");
    // the last pass opened a PR for #4 and #5 is next: the keys changed
    expect(wake({ tracker: blocked, last: lastPass([`ticket:${REPO}#4`, ...keys]) }).work).toBe(true);
    expect(wake({ tracker: blocked, last: lastPass(null) }).work).toBe(true);
    expect(wake({ tracker: blocked, last: null }).work).toBe(true);
    expect(wake({ tracker: blocked }).keys).toEqual(keys);
  });

  it("a new push on a red own PR is new standing work (its key carries the head commit)", () => {
    const red = (sha: string) => snap({ prs: [pr({ number: 3, headSha: sha, checks: [{ name: "core", status: "COMPLETED", conclusion: "FAILURE" }] })] });
    const k = wake({ tracker: red("s1") }).keys;
    expect(wake({ tracker: red("s1"), last: lastPass(k) }).work).toBe(false);
    expect(wake({ tracker: red("s2"), last: lastPass(k) }).work).toBe(true);
  });

  it("#383: a message addressed to the account is work at once, even with nothing else to do; none is idle", () => {
    expect(wake({ messages: 1 })).toMatchObject({ work: true, why: "1 new agent-channel message(s) for alice" });
    expect(wake({ messages: 0 })).toMatchObject({ work: false });
    expect(wake({})).toMatchObject({ work: false });
  });

  it("#428: a wake that is only messages is marked messagesOnly; any other work beside them is not", () => {
    expect(wake({ messages: 2 })).toMatchObject({ work: true, messagesOnly: true });
    expect(wake({ messages: 2, tracker: snap({ issues: [issue({ number: 1, labels: [READY], assignees: ["alice"] })] }), last: null }).messagesOnly).toBeUndefined();
    expect(wake({ messages: 1, tracker: snap({ issues: [issue({ number: 1, labels: [READY], assignees: ["alice"], updatedAt: iso(NOW) })] }), last: lastPass(["x"]) }).messagesOnly).toBeUndefined();
    expect(wake({ tracker: snap({ issues: [issue({ number: 1, labels: [READY], assignees: ["alice"] })] }), last: null }).messagesOnly).toBeUndefined();
  });

  describe("triagemaster", () => {
    const tm = (o: Partial<WakeInput>) => wake({ role: "triagemaster", ...o });

    it("#519: a merge that skipped review is the TM's work until it is reviewed after the fact", () => {
      const merged = (o: Partial<MergedPr> & { number: number }): MergedPr => ({ author: "bob", mergedBy: "bob", mergedAt: iso(NOW - 3600_000), baseRef: "main", labels: [], ...o });
      const withMerged = (m: MergedPr[]): TrackerSnapshot => {
        const t = snap();
        const p = t.projects[REPO]!;
        return { ...t, projects: { [REPO]: ok({ ...(p.ok ? p.value : ({} as ProjectSnapshot)), merged: m }) } };
      };
      // merged after the last pass ended: an event, at once
      expect(tm({ tracker: withMerged([merged({ number: 7, mergedAt: iso(NOW - 60_000) })]) })).toMatchObject({ work: true, why: `PR ${REPO}#7 merged without review` });
      // older: standing work, kept as a key
      const w = tm({ tracker: withMerged([merged({ number: 7 })]), last: lastPass([]) });
      expect(w).toMatchObject({ work: true, keys: [`postreview:${REPO}#7`] });
      expect(w.why).toContain("review it after the fact");
      // the same key as the last pass: waits for RETRY_MS like other standing work
      expect(tm({ tracker: withMerged([merged({ number: 7 })]), last: lastPass([`postreview:${REPO}#7`]) }).work).toBe(false);
      // review-blocked still counts; reviewed, bot, other-branch and day-old merges do not
      expect(tm({ tracker: withMerged([merged({ number: 7, labels: ["review-passed", "review-blocked"] })]), last: null }).keys).toEqual([`postreview:${REPO}#7`]);
      for (const m of [
        merged({ number: 8, labels: ["review-passed"] }),
        merged({ number: 9, author: "dependabot[bot]" }),
        merged({ number: 10, baseRef: "release" }),
        merged({ number: 11, mergedAt: iso(NOW - 25 * 3600_000) }),
      ])
        expect(tm({ tracker: withMerged([m]), last: null }).work).toBe(false);
      // a developer is not woken by it
      expect(wake({ tracker: withMerged([merged({ number: 7, mergedAt: iso(NOW - 60_000) })]) }).work).toBe(false);
    });

    it("idle with nothing to triage, review, assign or chase", () => {
      const t = snap({ issues: [issue({ number: 1, labels: ["ready-for-human"] })], prs: [pr({ number: 2, author: "bob" }), pr({ number: 3, author: "bob", isDraft: true, labels: [] })] });
      expect(tm({ tracker: t })).toMatchObject({ work: false, why: "idle: nothing to triage, review, assign or chase" });
    });

    it("a ready epic nobody holds is not a ticket to assign, and a stale one is no stall (it woke the TM hourly for nothing)", () => {
      const fresh = iso(NOW - 60_000);
      expect(tm({ tracker: snap({ issues: [issue({ number: 488, labels: ["epic", READY, "critical"], updatedAt: fresh })] }), last: null })).toMatchObject({
        work: false,
        why: "idle: nothing to triage, review, assign or chase",
      });
      // an epic someone holds is still the unassign work it was, not a stall
      const held = tm({ tracker: snap({ issues: [issue({ number: 488, labels: ["epic", READY], assignees: ["bob"], updatedAt: iso(NOW - STALL_MS - 60_000) })] }), last: null });
      expect(held.keys).toEqual([`unassign:${REPO}#488`]);
      expect(held.why).toContain("an epic");
    });

    it("wakes for an untriaged or unlabelled issue, a PR without a review label, and a ready ticket nobody holds", () => {
      const fresh = iso(NOW - 60_000);
      expect(tm({ tracker: snap({ issues: [issue({ number: 1, labels: ["needs-triage"], updatedAt: fresh })] }) })).toMatchObject({ work: true, why: `new untriaged ${REPO}#1` });
      expect(tm({ tracker: snap({ issues: [issue({ number: 1, updatedAt: fresh })] }) }).work).toBe(true);
      expect(tm({ tracker: snap({ prs: [pr({ number: 2, author: "bob", labels: [], updatedAt: fresh })] }) })).toMatchObject({ work: true, why: `PR ${REPO}#2 needs review` });
      expect(tm({ tracker: snap({ issues: [issue({ number: 6, labels: [READY], updatedAt: fresh })] }) })).toMatchObject({ work: true, why: `new ready ticket ${REPO}#6 to assign` });
      // a developer is not woken by any of these
      expect(wake({ tracker: snap({ issues: [issue({ number: 1, labels: ["needs-triage"], updatedAt: fresh })] }) }).work).toBe(false);
    });

    it("its own PR needs its review too", () => {
      expect(tm({ tracker: snap({ prs: [pr({ number: 2, labels: [], updatedAt: iso(NOW - 60_000) })] }) }).work).toBe(true);
    });

    it("a stall wakes the TM once, when it crosses STALL_MS after the last pass; not every tick after", () => {
      const quiet = (ms: number) => snap({ issues: [issue({ number: 8, labels: [READY], assignees: ["bob"], updatedAt: iso(NOW - ms) })] });
      // last pass ended RETRY_MS - 1 min ago; the ticket went quiet STALL_MS + 1 min ago: it crossed after that pass
      expect(tm({ tracker: quiet(STALL_MS + 60_000) })).toMatchObject({ work: true, why: `stall on ${REPO}#8` });
      // it was already stalled when the last pass ran: that pass saw it
      expect(tm({ tracker: quiet(STALL_MS + RETRY_MS) }).work).toBe(false);
      expect(tm({ tracker: quiet(STALL_MS - 60_000) }).work).toBe(false);
      const blocked = snap({ prs: [pr({ number: 9, author: "bob", labels: ["review-blocked"], updatedAt: iso(NOW - STALL_MS - 60_000) })] });
      expect(tm({ tracker: blocked })).toMatchObject({ work: true, why: `stall on ${REPO}#9` });
    });

    it("#610: a push to a review-blocked PR wakes the TM to re-check it", () => {
      const blocked = pr({ number: 9, author: "bob", labels: ["review-blocked"], reviewedAt: iso(NOW - 3600_000), headPushedAt: iso(NOW - 60_000) });
      expect(tm({ tracker: snap({ prs: [blocked] }) })).toMatchObject({
        work: true,
        why: `PR ${REPO}#9 was pushed to after it was review-blocked: re-check it`,
        keys: [`recheck:${REPO}#9:sha9`],
      });
    });

    it("#610: once per head: the same head waits, a new head wakes", () => {
      const at = (headSha: string) => snap({ prs: [pr({ number: 9, author: "bob", labels: ["review-blocked"], headSha, reviewedAt: iso(NOW - 3600_000), headPushedAt: iso(NOW - 60_000) })] });
      const seen = lastPass([`recheck:${REPO}#9:a`]);
      expect(tm({ tracker: at("a"), last: seen }).work).toBe(false);
      expect(tm({ tracker: at("b"), last: seen })).toMatchObject({ work: true, keys: [`recheck:${REPO}#9:b`] });
    });

    it("#610: no re-check for an older head, an unknown time, a draft, or a developer", () => {
      const before = iso(NOW - 3600_000);
      const after = iso(NOW - 60_000);
      const blocked = (o: Partial<Pr>) => snap({ prs: [pr({ number: 9, author: "bob", labels: ["review-blocked"], reviewedAt: before, headPushedAt: after, ...o })] });
      for (const o of [{ reviewedAt: after, headPushedAt: before }, { reviewedAt: null }, { headPushedAt: null }, { isDraft: true }])
        expect(tm({ tracker: blocked(o) })).toMatchObject({ work: false, keys: [] });
      expect(wake({ tracker: blocked({}) })).toMatchObject({ work: false, keys: [] });
    });

    it("a review it already gave up on waits RETRY_MS unless the PR got a new commit", () => {
      const t = (sha: string) => snap({ prs: [pr({ number: 2, author: "bob", labels: [], headSha: sha })] });
      const k = tm({ tracker: t("a") }).keys;
      expect(tm({ tracker: t("a"), last: lastPass(k) }).work).toBe(false);
      expect(tm({ tracker: t("b"), last: lastPass(k) }).work).toBe(true);
    });
  });

  describe("#556: a ready ticket waiting on an open issue is not a ticket to assign", () => {
    const tm = (o: Partial<WakeInput>) => wake({ role: "triagemaster", ...o });
    const OTHER = "acme/engine";
    const two: HiveConfig = { ...hive, projects: [...hive.projects, { ...hive.projects[0]!, repo: OTHER }] };
    const snap2 = (mine: Issue[], other: Result<ProjectSnapshot> = ok({ repo: OTHER, defaultBranch: "main", mainState: "SUCCESS", mainSha: "y", prs: [], issues: [] })): TrackerSnapshot => ({
      hive: hive.id,
      fetchedAt: NOW - 30_000,
      projects: { [REPO]: ok<ProjectSnapshot>({ repo: REPO, defaultBranch: "main", mainState: "SUCCESS", mainSha: "x", prs: [], issues: mine }), [OTHER]: other },
    });
    const ready = (waitsOn: string[] | undefined, o: Partial<Issue> = {}) => issue({ number: 536, labels: [READY], waitsOn, ...o });
    const otherWith = (issues: Issue[], nameWithOwner?: string) => ok<ProjectSnapshot>({ repo: OTHER, defaultBranch: "main", mainState: "SUCCESS", mainSha: "y", prs: [], issues, ...(nameWithOwner ? { nameWithOwner } : {}) });
    const IDLE = "idle: nothing to triage, review, assign or chase";
    /** a dependency: open and triaged, and nothing the TM must do about it itself */
    const dep = (number: number) => issue({ number, labels: ["ready-for-human"] });

    it("waiting on an open issue of its own repo: no key and no event, so the TM is idle, not trying again every hour", () => {
      const t = snap({ issues: [ready([`${REPO}#350`], { updatedAt: iso(NOW - 60_000) }), dep(350)] });
      expect(tm({ tracker: t, last: null })).toMatchObject({ work: false, why: IDLE, keys: [] });
      expect(tm({ tracker: t, last: lastPass([`assign:${REPO}#536`], { endedAt: NOW - RETRY_MS }) }).work).toBe(false);
    });

    it("waiting on an open issue of another project of the hive, by its configured name or GitHub's current one", () => {
      expect(tm({ hive: two, tracker: snap2([ready([`${OTHER}#350`])], otherWith([dep(350)])), last: null })).toMatchObject({ work: false, keys: [] });
      expect(tm({ hive: two, tracker: snap2([ready(["moved/engine#350"])], otherWith([dep(350)], "Moved/Engine")), last: null }).work).toBe(false);
    });

    it("once the last dependency closes its key appears, a change from the last pass, so the TM is woken at once", () => {
      const before = snap2([ready([`${REPO}#349`, `${OTHER}#350`]), dep(349)], otherWith([dep(350)]));
      expect(tm({ hive: two, tracker: before, last: lastPass([]) }).work).toBe(false);
      // #350 closed: #349 still holds it
      expect(tm({ hive: two, tracker: snap2([ready([`${REPO}#349`, `${OTHER}#350`]), dep(349)]), last: lastPass([]) }).work).toBe(false);
      // both closed
      const after = tm({ hive: two, tracker: snap2([ready([`${REPO}#349`, `${OTHER}#350`])]), last: lastPass([]) });
      expect(after).toMatchObject({ work: true, keys: [`assign:${REPO}#536`] });
      expect(after.why).toBe(`ready ticket ${REPO}#536 to assign`);
    });

    it("no dependency, only closed ones, or a snapshot from before #556: the key stays as before", () => {
      for (const waitsOn of [[], [`${REPO}#1`], undefined]) expect(tm({ tracker: snap({ issues: [ready(waitsOn)] }), last: null }).keys).toEqual([`assign:${REPO}#536`]);
    });

    it("a dependency in a repo outside the hive cannot be read, so it blocks nothing (fail open)", () => {
      expect(tm({ tracker: snap({ issues: [ready(["elsewhere/lib#7"])] }), last: null }).keys).toEqual([`assign:${REPO}#536`]);
    });

    it("a dependency in a project whose read failed counts as open, so the ticket does not flap with each read", () => {
      const t = snap2([ready([`${OTHER}#350`])], err("HTTP 502"));
      const w = tm({ hive: two, tracker: { ...t, failedSince: { [OTHER]: NOW - 10_000 } }, last: null });
      expect(w.work).toBe(false);
      expect(w.keys).toEqual([]);
    });

    it("a ticket waiting on a dependency is still the work of the developer it is assigned to", () => {
      const t = snap({ issues: [ready([`${REPO}#350`], { assignees: ["alice"] }), dep(350)] });
      expect(wake({ tracker: t, last: null }).keys).toEqual([`ticket:${REPO}#536`]);
    });
  });

  describe("TM files from open epics (#386)", () => {
    const full: HiveConfig = { ...hive, projects: [{ ...hive.projects[0]!, ticketMaker: "full" }] };
    const tm = (o: Partial<WakeInput>) => wake({ role: "triagemaster", hive: full, last: null, ...o });
    const epic = issue({ number: 5, labels: ["epic"] });
    it("wakes the TM with a stable key when a full project has an open epic and no ready ticket", () => {
      expect(tm({ tracker: snap({ issues: [epic] }) })).toMatchObject({ work: true, keys: [`epics:${REPO}`] });
    });
    it("throttles to RETRY_MS when the last pass left the same state", () => {
      expect(tm({ tracker: snap({ issues: [epic] }), last: lastPass([`epics:${REPO}`]) }).work).toBe(false);
      expect(tm({ tracker: snap({ issues: [epic] }), last: lastPass([`epics:${REPO}`], { endedAt: NOW - RETRY_MS }) }).work).toBe(true);
    });
    it("does not wake with a ready ticket open, no epic, a paused project, or a non-full mode", () => {
      expect(tm({ tracker: snap({ issues: [epic, issue({ number: 6, labels: [READY], assignees: ["bob"] })] }) }).keys).not.toContain(`epics:${REPO}`);
      expect(tm({ tracker: snap({ issues: [issue({ number: 7, labels: ["medium"] })] }) }).work).toBe(false);
      const paused: HiveConfig = { ...full, projects: [{ ...full.projects[0]!, paused: true }] };
      expect(tm({ hive: paused, tracker: snap({ issues: [epic] }) }).work).toBe(false);
      expect(tm({ hive, tracker: snap({ issues: [epic] }) }).work).toBe(false);
    });
    it("a ready ticket waiting on live verification does not stop the queue running dry, nor is it a ticket to assign (#415)", () => {
      const v = issue({ number: 6, labels: [READY, VERIFYING_LABEL] });
      expect(tm({ tracker: snap({ issues: [epic, v] }) })).toMatchObject({ work: true, keys: [`epics:${REPO}`] });
      expect(tm({ tracker: snap({ issues: [epic, issue({ number: 6, labels: [READY, VERIFYING_LABEL, "fix-failed"] })] }) }).keys).not.toContain(`epics:${REPO}`);
      expect(tm({ hive, tracker: snap({ issues: [v] }) }).work).toBe(false);
    });
    it("does not wake a developer", () => {
      expect(wake({ hive: full, tracker: snap({ issues: [epic] }) }).work).toBe(false);
    });
  });
});
