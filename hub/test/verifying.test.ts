import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { DECISION_MARK, parseDecisionBlock } from "../src/server/decision-block.js";
import type { GhComment, GhIssue, GhMergedPull } from "../src/server/github.js";
import { decisionItems } from "../src/server/state.js";
import { CHECK_OPTIONS, CHECK_RECOMMENDED, CLOSE_EVERY_SEC, ClosureWatcher, ESCALATE_SEC, REASK_SEC, VERIFYING_QUESTION } from "../src/server/verifying.js";
import { recommendedOption } from "../src/shared/core/decisions.js";
import { HUB_RAISED_MARK, isHubRaised } from "../src/shared/core/settled.js";
import { type CheckResult, HUB_DEPLOY_SEC, WATCH_SEC, isMachineCode } from "../src/server/verify.js";

const REPO = "o/claude-hive";
const GAME = "o/match3";
const OTHER_GAME = "o/derelict";
const START = 2_000_000;
const iso = (t: number) => new Date(t * 1000).toISOString();
const gh = (n: number, labels: string[], extra: Partial<GhIssue> = {}): GhIssue => ({
  number: n, title: `t${n}`, html_url: "", body: null, labels: labels.map((name) => ({ name })), assignees: [], user: null, state: "open", ...extra,
});
const pull = (number: number, body: string, mergedAt = START - 3600): GhMergedPull => ({
  number, title: `pr ${number}`, html_url: "", body, user: null, merged_at: iso(mergedAt), merge_commit_sha: `m${number}`, base: { ref: "main", repo: { default_branch: "main" } },
});
const chk = (machineId: string, id: string, status: CheckResult["status"]): CheckResult => ({ machineId, id, scope: "machine", status, detail: "" });
type Mach = { machineId: string; release: string };

interface RigOpts {
  /** the hive repo's open issues */
  issues?: GhIssue[];
  /** the other projects' open issues, by repo: each repo here is a project */
  games?: Record<string, GhIssue[]>;
  /** the hive repo, or null for a hub with no hive project */
  hive?: string | null;
  /** repos whose issue list cannot be read */
  broken?: string[];
  pulls?: GhMergedPull[];
  files?: string[];
  comments?: GhComment[];
  epics?: GhIssue[];
  subs?: Record<number, GhIssue[]>;
}

function rig(opts: RigOpts = {}) {
  let now = START;
  const calls: string[] = [];
  const bodies: string[] = [];
  let machines: Mach[] = [{ machineId: "m1", release: "new1" }];
  let checks: CheckResult[] = [];
  let labelsFail = false;
  let commentFails = false;
  const posted = new Map<string, GhComment[]>();
  /** a write in the hive repo reads `close #7`; in any other it names the repo first */
  const at = (repo: string) => (repo === REPO ? "" : `${repo} `);
  const hive = opts.hive === undefined ? REPO : opts.hive;
  const w = new ClosureWatcher({
    db: new Database(":memory:"),
    hiveRepo: () => hive,
    repos: () => [...(hive ? [hive] : []), ...Object.keys(opts.games ?? {})],
    github: {
      openIssues: async (repo) => {
        if (opts.broken?.includes(repo)) throw new Error(`GitHub 502 for ${repo}`);
        return (repo === REPO ? opts.issues : opts.games?.[repo]) ?? [];
      },
      issueComments: async (repo, n) => [...(opts.comments ?? []), ...(posted.get(`${repo}#${n}`) ?? [])],
      mergedPulls: async () => opts.pulls ?? [],
      pullFiles: async () => opts.files ?? ["core/src/wake.ts"],
      // releases "new*" contain every merge
      compare: async (_r, _b, head) => (head.startsWith("new") ? "ahead" : "behind"),
      epics: async () => opts.epics ?? [],
      subIssues: async (_r, n) => opts.subs?.[n] ?? [],
      comment: async (repo, n, body) => {
        calls.push(`${at(repo)}comment #${n}`);
        bodies.push(body);
        posted.set(`${repo}#${n}`, [...(posted.get(`${repo}#${n}`) ?? []), { body, user: { login: "hub" }, author_association: "MEMBER" }]);
        // the comment landed, but the answer was lost
        if (commentFails) throw new Error("GitHub 502");
      },
      addLabel: async (repo, n, name) => {
        if (labelsFail) throw new Error("GitHub 502");
        calls.push(`${at(repo)}label #${n} ${name}`);
      },
      close: async (repo, n) => void calls.push(`${at(repo)}close #${n}`),
    },
    machines: () => machines.map((m) => ({ ...m, reportedAt: now })),
    checks: () => checks,
    now: () => now,
  });
  return {
    w, calls, bodies,
    at: (t: number) => { now = t; },
    failLabels: (fail: boolean) => { labelsFail = fail; },
    failComments: (fail: boolean) => { commentFails = fail; },
    get now() { return now; },
    setMachines: (m: Mach[]) => { machines = m; },
    setChecks: (c: CheckResult[]) => { checks = c; },
    /** the next run, past the throttle */
    run: async () => { now += CLOSE_EVERY_SEC; await w.check(); },
  };
}

describe("isMachineCode", () => {
  it("counts core/ and template/ (not their tests); the hub and docs are not machine code", () => {
    expect(isMachineCode(["core/src/wake.ts"])).toBe(true);
    expect(isMachineCode(["hub/src/x.ts", "core/plugin/rules/hive.md"])).toBe(true);
    expect(isMachineCode(["template/tools/agents/x.sh"])).toBe(true);
    expect(isMachineCode(["hub/src/x.ts", "docs/a.md"])).toBe(false);
    expect(isMachineCode(["core/test/wake.test.ts"])).toBe(false);
  });
});

describe("ClosureWatcher: verifying tickets", () => {
  it("with no live check, closes once every machine runs a release containing the last merged PR, with the evidence", async () => {
    const r = rig({ issues: [gh(7, ["verifying"])], pulls: [pull(70, "Refs #7"), pull(71, "Refs #7 again", START - 1800)] });
    r.setMachines([{ machineId: "m1", release: "new1" }, { machineId: "m2", release: "old1" }]);
    await r.run();
    expect(r.calls).toEqual([]);
    expect(r.w.waiting.get(`${REPO}#7`)).toContain("m2 runs old1");
    r.setMachines([{ machineId: "m1", release: "new1" }, { machineId: "m2", release: "dev@new2" }]);
    await r.run();
    expect(r.calls).toEqual(["comment #7", "close #7", "label #7 verified"]);
    expect(r.bodies[0]).toContain("PR #71");
    expect(r.bodies[0]).toContain("2 reporting new1, dev@new2");
  });

  it("a core/ PR waits for the machines' release, not the hub redeploy; a hub-only PR closes after the redeploy", async () => {
    const core = rig({ issues: [gh(7, ["verifying"])], pulls: [pull(70, "Refs #7", START - 3 * HUB_DEPLOY_SEC)] });
    core.setMachines([{ machineId: "m1", release: "old1" }]);
    await core.run();
    expect(core.calls).toEqual([]);
    const hub = rig({ issues: [gh(7, ["verifying"])], pulls: [pull(70, "Refs #7", START - 3 * HUB_DEPLOY_SEC)], files: ["hub/src/a.ts"] });
    hub.setMachines([{ machineId: "m1", release: "old1" }]);
    await hub.run();
    expect(hub.calls).toContain("close #7");
    const fresh = rig({ issues: [gh(7, ["verifying"])], pulls: [pull(70, "Refs #7", START)], files: ["hub/src/a.ts"] });
    await fresh.run();
    expect(fresh.calls).toEqual([]);
    expect(fresh.w.waiting.get(`${REPO}#7`)).toContain("redeploying");
  });

  it("with a live check (in a comment too): closes only after it passed on every machine for WATCH_SEC", async () => {
    const r = rig({ issues: [gh(8, ["verifying"])], pulls: [pull(80, "Refs #8")], comments: [{ body: "Live check: H02", user: null }] });
    r.setMachines([{ machineId: "m1", release: "new1" }, { machineId: "m2", release: "new1" }]);
    r.setChecks([chk("m1", "H02", "PASS"), chk("m2", "H02", "PASS")]);
    await r.run();
    const quietFrom = r.now;
    r.at(quietFrom + WATCH_SEC - 1);
    await r.w.check();
    expect(r.calls).toEqual([]);
    r.at(quietFrom + WATCH_SEC + CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls).toContain("close #8");
    expect(r.bodies[0]).toContain("`h02` has passed on m1, m2");
  });

  it("a failing check keeps it open and restarts the quiet time (never fix-failed)", async () => {
    const r = rig({ issues: [gh(8, ["verifying"], { body: "Live check: H02" })], pulls: [pull(80, "Refs #8")] });
    r.setChecks([chk("m1", "H02", "PASS")]);
    await r.run();
    const first = r.now;
    r.at(first + WATCH_SEC - CLOSE_EVERY_SEC);
    r.setChecks([chk("m1", "H02", "FAIL")]);
    await r.w.check();
    expect(r.w.waiting.get(`${REPO}#8`)).toContain("not passing");
    r.setChecks([chk("m1", "H02", "PASS")]);
    r.at(first + WATCH_SEC + CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls).toEqual([]); // the break restarted the clock
    r.at(first + 2 * WATCH_SEC + 2 * CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls).toContain("close #8");
    expect(r.calls.some((c) => c.includes("fix-failed"))).toBe(false);
  });

  it("sends a ticket the hub cannot judge to the triagemaster after ESCALATE_SEC: one comment, needs-triage, verifying stays", async () => {
    const r = rig({ issues: [gh(9, ["ready-for-agent", "verifying", "high"])], pulls: [] });
    await r.run();
    const clock = r.now;
    expect(r.calls).toEqual([]);
    r.at(START + ESCALATE_SEC + CLOSE_EVERY_SEC * 2);
    await r.w.check();
    expect(r.calls).toEqual(["comment #9", "label #9 needs-triage"]); // nothing is taken off the ticket
    const body = r.bodies[0]!;
    expect(body.split("\n")[0]).toBe(`<!-- hive-verifying-check ${clock} -->`);
    expect(body).toContain("no merged PR");
    // complete by itself, for a machine whose skill is older: the four outcomes
    expect(body).toContain("close the ticket, naming the evidence");
    expect(body).toContain("take off `needs-triage` only");
    expect(body).toContain("names that check in plain words");
    expect(body).toContain(`with the options "It works", "It does not", "Not tried yet" and the recommendation "${CHECK_RECOMMENDED}"`);
    expect(body).toContain("take off `verifying` and `needs-triage`, and keep or add `ready-for-agent`");
    // no member is asked: no decision block, nobody is notified, no ticket number
    expect(body).not.toContain(DECISION_MARK);
    expect(parseDecisionBlock(body)).toBeNull();
    expect(body).not.toMatch(/@[\w-]|#\d/);
  });

  it("does the same for a live check no machine reports, and for one that has failed for ESCALATE_SEC", async () => {
    const none = rig({ issues: [gh(8, ["verifying"], { body: "Live check: nope" })], pulls: [pull(80, "Refs #8")] });
    await none.run();
    none.at(START + ESCALATE_SEC + CLOSE_EVERY_SEC * 2);
    await none.w.check();
    expect(none.calls).toEqual(["comment #8", "label #8 needs-triage"]);
    expect(none.bodies[0]).toContain("no machine reports its live check `nope`");
    expect(none.bodies[0]).not.toContain(DECISION_MARK);
    const bad = rig({ issues: [gh(8, ["verifying"], { body: "Live check: H02" })], pulls: [pull(80, "Refs #8")] });
    bad.setChecks([chk("m1", "H02", "FAIL")]);
    await bad.run();
    expect(bad.calls).toEqual([]);
    bad.at(START + ESCALATE_SEC + CLOSE_EVERY_SEC * 2);
    await bad.w.check();
    expect(bad.calls).toEqual(["comment #8", "label #8 needs-triage"]);
    expect(bad.bodies[0]).toContain("its live check `h02` is not passing: m1 reports FAIL");
  });

  it("goes on closing while the triagemaster has the ticket, and does not ask again", async () => {
    const issues = [gh(8, ["verifying"], { body: "Live check: H02" })];
    const r = rig({ issues, pulls: [pull(80, "Refs #8")] });
    r.setChecks([chk("m1", "H02", "FAIL")]);
    await r.run();
    r.at(START + ESCALATE_SEC + CLOSE_EVERY_SEC * 2);
    await r.w.check();
    issues[0] = gh(8, ["verifying", "needs-triage"], { body: "Live check: H02" });
    r.at(r.now + 2 * REASK_SEC);
    await r.w.check();
    expect(r.calls).toHaveLength(2); // still failing, but it is with the triagemaster
    r.setChecks([chk("m1", "H02", "PASS")]);
    await r.run();
    r.at(r.now + WATCH_SEC);
    await r.w.check();
    expect(r.calls.slice(2)).toEqual(["comment #8", "close #8", "label #8 verified"]);
  });

  it("leaves tickets that are not verifying, or were reopened as fix-failed, alone", async () => {
    const r = rig({ issues: [gh(1, ["ready-for-agent"]), gh(2, ["verifying", "fix-failed"])], pulls: [pull(10, "Refs #1 #2")] });
    await r.run();
    expect(r.calls).toEqual([]);
  });

  it("matches the PR by whole issue number, not a prefix", async () => {
    const r = rig({ issues: [gh(7, ["verifying"])], pulls: [pull(70, "Refs #70 and #77 and org/repo#7")] });
    await r.run();
    expect(r.calls).toEqual([]);
    expect(r.w.waiting.get(`${REPO}#7`)).toContain("no merged PR");
  });

  it("is throttled, and one ticket the hub cannot judge does not stop the next", async () => {
    const r = rig({ issues: [gh(7, ["verifying"]), gh(8, ["verifying"])], pulls: [pull(80, "Refs #8")] });
    await r.w.check();
    await r.w.check(); // within CLOSE_EVERY_SEC of the last run: nothing happens, #8 is not closed twice
    expect(r.calls).toEqual(["comment #8", "close #8", "label #8 verified"]);
  });
});

// #661: a game project's `verifying` ticket was watched by nobody. #710: what the hub then did, asking a member "is it done, or
// what work is left?", asked what the hive knows better than the member
describe("ClosureWatcher: verifying tickets of the other projects", () => {
  const said = (body: string, author_association = "MEMBER"): GhComment => ({ body, user: { login: "dev" }, author_association });
  const labelled = () => [gh(12, ["ready-for-agent", "verifying", "high"], { title: "Keep the loot" })];
  const asked = [`${GAME} comment #12`, `${GAME} label #12 needs-triage`];
  const oldBlock = [DECISION_MARK, HUB_RAISED_MARK, `**Question:** ${VERIFYING_QUESTION("Keep the loot")}`, "**Recommended:** x"].join("\n");
  const day = (r: ReturnType<typeof rig>, from = START) => {
    r.at(from + ESCALATE_SEC + 2 * CLOSE_EVERY_SEC);
    return r.w.check();
  };

  it("is never closed by the hub, whatever it would take in the hive's repo, and nothing is posted before ESCALATE_SEC", async () => {
    const r = rig({ games: { [GAME]: [gh(12, ["verifying"], { body: "Live check: H02" })] }, pulls: [pull(80, "Refs #12")] });
    r.setChecks([chk("m1", "H02", "PASS")]);
    await r.run();
    const first = r.now;
    r.at(first + ESCALATE_SEC - 1);
    await r.w.check();
    expect(r.calls).toEqual([]);
    expect(r.w.waiting.get(`${GAME}#12`)).toContain("cannot make");
  });

  // the three tickets a member was asked about, each waiting only on a live try at a later dev call, as its last note said
  it.each([
    {
      repo: "o/pickfight", n: 1412, title: "Record the game screen for a recorded dev call",
      note: "[TRIAGE] TM: the PR is merged, so this is `verifying`: what is left is a real call on a released build (the next dev call).",
    },
    {
      repo: "o/derelict", n: 790, title: "Record the game screen for a recorded dev call",
      note: "[TRIAGE] TM: no code work. What is left is seeing a recorded game play back from the call notes at a dev call.",
    },
    {
      repo: "o/match3", n: 409, title: "Desktop app: record the game screen for a recorded dev call",
      note: "The PR is merged and its deploy run succeeded. Labelled `verifying`: what is left is a person's check, a recorded dev call on each system, played from the call notes (at the next planned dev call).",
    },
  ])("asks no member about $repo $n, which waits on the next dev call: the triagemaster gets it", async ({ repo, n, title, note }) => {
    const issue = (labels: string[]) => gh(n, labels, { title });
    const r = rig({ games: { [repo]: [issue(["ready-for-agent", "verifying"])] }, comments: [said(note, "OWNER")] });
    await r.run();
    await day(r);
    expect(r.calls).toEqual([`${repo} comment #${n}`, `${repo} label #${n} needs-triage`]);
    expect(r.bodies[0]).toMatch(/^<!-- hive-verifying-check \d+ -->\n/);
    expect(r.bodies[0]).not.toContain(DECISION_MARK);
    expect(isHubRaised(r.bodies[0]!)).toBe(false);
    expect(r.bodies[0]).not.toContain("dev call)"); // the note is not quoted back
    expect(decisionItems([issue(["ready-for-agent", "verifying", "needs-triage"])])).toEqual([]);
  });

  it("is silent while the triagemaster or a person has it, and asks once more 7 days after the triagemaster is done", async () => {
    expect(REASK_SEC).toBe(7 * 24 * 3600);
    const games = { [GAME]: labelled() };
    const r = rig({ games });
    await r.run();
    await day(r);
    expect(r.calls).toEqual(asked);
    games[GAME] = [gh(12, ["ready-for-agent", "verifying", "needs-triage"])];
    r.at(r.now + 3 * REASK_SEC);
    await r.w.check();
    expect(r.calls).toEqual(asked);
    const parked = r.now;
    // it waits on an event: the triagemaster takes `needs-triage` off, and nothing else
    games[GAME] = labelled();
    await day(r, parked);
    r.at(parked + REASK_SEC - 1);
    await r.w.check();
    expect(r.calls).toEqual(asked);
    expect(r.w.waiting.get(`${GAME}#12`)).toContain("asked about before");
    r.at(parked + REASK_SEC + CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls).toEqual([...asked, ...asked]);
    await r.run();
    expect(r.calls).toHaveLength(4);
  });

  it("the clock does not run while the ticket is `ready-for-human`: it starts when that is over", async () => {
    const games = { [GAME]: [gh(12, ["verifying", "ready-for-human"])] };
    const r = rig({ games });
    await r.run();
    r.at(START + 3 * REASK_SEC);
    await r.w.check();
    expect(r.calls).toEqual([]);
    const parked = r.now;
    games[GAME] = [gh(12, ["verifying"])];
    r.at(parked + ESCALATE_SEC - 1);
    await r.w.check();
    expect(r.calls).toEqual([]);
    r.at(parked + ESCALATE_SEC + CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls).toEqual(asked);
  });

  it("a failing check in the hive's repo gets its full ESCALATE_SEC after a parked ticket comes back, then REASK_SEC", async () => {
    const issue = (...more: string[]) => gh(8, ["verifying", ...more], { body: "Live check: H02" });
    const issues = [issue("ready-for-human")];
    const r = rig({ issues, pulls: [pull(80, "Refs #8")] });
    r.setChecks([chk("m1", "H02", "FAIL")]);
    await r.run();
    r.at(START + 3 * REASK_SEC);
    await r.w.check();
    const parked = r.now;
    issues[0] = issue();
    r.at(parked + ESCALATE_SEC - 1);
    await r.w.check();
    expect(r.calls).toEqual([]);
    r.at(parked + ESCALATE_SEC + CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls).toEqual(["comment #8", "label #8 needs-triage"]);
    issues[0] = issue("needs-triage");
    await r.run();
    const done = r.now;
    issues[0] = issue();
    r.at(done + REASK_SEC - 1);
    await r.w.check();
    expect(r.calls).toHaveLength(2);
    r.at(done + REASK_SEC + CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls).toHaveLength(4);
  });

  it("one the hub asked a member about before counts as asked; an outsider's look-alike does not", async () => {
    for (const before of [oldBlock, "<!-- hive-verifying-check 1 -->\nAn earlier ask."]) {
      const r = rig({ games: { [GAME]: labelled() }, comments: [said(before)] });
      await r.run();
      const first = r.now;
      await day(r);
      r.at(first + REASK_SEC - 1);
      await r.w.check();
      expect(r.calls).toEqual([]);
      r.at(first + REASK_SEC + CLOSE_EVERY_SEC);
      await r.w.check();
      expect(r.calls).toEqual(asked);
      const spoofed = rig({ games: { [GAME]: labelled() }, comments: [said(before, "NONE")] });
      await spoofed.run();
      await day(spoofed);
      expect(spoofed.calls).toEqual(asked);
    }
  });

  it("an outsider who posts this clock's own marker does not stop the comment", async () => {
    const comments: GhComment[] = [];
    const r = rig({ games: { [GAME]: labelled() }, comments });
    await r.run();
    comments.push(said(`<!-- hive-verifying-check ${r.now} -->\nnothing to see`, "NONE"));
    await day(r);
    expect(r.calls).toEqual(asked);
  });

  it("a ticket labelled verifying again starts a fresh clock, in the hive's repo too", async () => {
    const issues = [gh(9, ["verifying"])];
    const games = { [GAME]: [gh(9, ["verifying"])] };
    const r = rig({ issues, games });
    await r.run();
    issues[0] = gh(9, ["ready-for-agent"]);
    games[GAME] = [];
    await r.run();
    issues[0] = gh(9, ["verifying"]);
    games[GAME] = [gh(9, ["verifying"])];
    r.at(START + ESCALATE_SEC + 2 * CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls).toEqual([]);
  });

  it("a failed label write is retried without a second comment", async () => {
    const r = rig({ games: { [GAME]: labelled() } });
    await r.run();
    r.failLabels(true);
    await day(r);
    await r.run();
    r.failLabels(false);
    await r.run();
    expect(r.calls).toEqual(asked);
  });

  it("a comment that landed although its call failed gets the label, not a second comment or a week's silence", async () => {
    const r = rig({ games: { [GAME]: labelled() } });
    await r.run();
    r.failComments(true);
    await day(r);
    expect(r.calls).toEqual([`${GAME} comment #12`]);
    r.failComments(false);
    await r.run();
    expect(r.calls).toEqual(asked);
  });

  // the panel adds a "Yes" button when the recommendation names no option, and that click says nothing about what was seen
  it("a check question's recommendation names the option that is no result, so no one-click answer passes unseen", () => {
    const block = parseDecisionBlock([DECISION_MARK, "**Question:** Does it open?", "**Options:**", ...CHECK_OPTIONS.map((o) => `- ${o}`), `**Recommended:** ${CHECK_RECOMMENDED}`].join("\n"))!;
    expect(CHECK_OPTIONS[recommendedOption(block.options, block.recommended)!]).toBe("Not tried yet");
  });

  // Done when 2: the triagemaster's own question, about a check a person can make now, is what reaches a member
  it("adds nothing to a ticket carrying the triagemaster's block, and the panel shows that question", async () => {
    const question = "Does the door in the new build open when you walk up to it?";
    const block = [DECISION_MARK, `**Question:** ${question}`, "**Context:**", "The new build is out.", "**Options:**", "**Options:**", ...CHECK_OPTIONS.map((o) => `- ${o}`), `**Recommended:** ${CHECK_RECOMMENDED}`].join("\n");
    const issue = gh(12, ["ready-for-human", "verifying"], { title: "Keep the loot" });
    const r = rig({ games: { [GAME]: [issue] }, comments: [said(block, "OWNER")] });
    await r.run();
    r.at(START + 2 * REASK_SEC);
    await r.w.check();
    expect(r.calls).toEqual([]);
    const items = decisionItems([issue], { reads: new Map([[12, { block: parseDecisionBlock(block), at: START }]]) });
    expect(items.map((x) => [x.number, x.kind, x.block?.question])).toEqual([[12, "question", question]]);
  });

  it("one repo failing does not stop another, and equal ticket numbers stay apart", async () => {
    const broken: string[] = [];
    const r = rig({ issues: [gh(12, ["verifying"])], games: { [OTHER_GAME]: labelled(), [GAME]: labelled() }, broken });
    await r.run();
    expect([...r.w.waiting.keys()].sort()).toEqual([`${REPO}#12`, `${OTHER_GAME}#12`, `${GAME}#12`].sort());
    broken.push(REPO, OTHER_GAME);
    await day(r);
    expect(r.calls).toEqual(asked);
    expect([...r.w.waiting.keys()].sort()).toEqual([`${REPO}#12`, `${OTHER_GAME}#12`].sort());
  });

  it("a hub with no hive project still watches the other projects", async () => {
    const r = rig({ hive: null, games: { [GAME]: labelled() }, epics: [gh(1, ["epic"])], subs: { 1: [gh(11, [], { state: "closed" })] } });
    await r.run();
    await day(r);
    expect(r.calls).toEqual(asked); // epics stay the hive's
  });
});

describe("ClosureWatcher: epics", () => {
  it("closes an epic once every sub-issue is closed, with a comment; leaves one with an open child, none, or already closed", async () => {
    const closed = (n: number) => gh(n, [], { state: "closed" });
    const r = rig({
      epics: [gh(1, ["epic"]), gh(2, ["epic"]), gh(3, ["epic"]), gh(4, ["epic"], { state: "closed" })],
      subs: { 1: [closed(11), closed(12)], 2: [closed(21), gh(22, [])], 4: [closed(41)] },
    });
    await r.run();
    expect(r.calls).toEqual(["comment #1", "close #1"]);
    expect(r.bodies[0]).toContain("#11, #12");
  });
});
