import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { DECISION_MARK, parseDecisionBlock } from "../src/server/decision-block.js";
import type { GhComment, GhIssue, GhMergedPull } from "../src/server/github.js";
import { CLOSE_EVERY_SEC, ClosureWatcher, ESCALATE_SEC, REASK_SEC, VERIFYING_QUESTION } from "../src/server/verifying.js";
import { HUB_RAISED_MARK, blockOf, isHubRaised } from "../src/shared/core/settled.js";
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
      },
      addLabel: async (repo, n, name) => void calls.push(`${at(repo)}label #${n} ${name}`),
      setLabels: async (repo, n, labels) => {
        if (labelsFail) throw new Error("GitHub 502");
        calls.push(`${at(repo)}labels #${n} ${labels.join(",")}`);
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

  it("hands a ticket the hub cannot judge to a person after ESCALATE_SEC: a decision block, ready-for-human, no longer verifying", async () => {
    const r = rig({ issues: [gh(9, ["ready-for-agent", "verifying", "high"])], pulls: [] });
    await r.run();
    expect(r.calls).toEqual([]);
    r.at(START + ESCALATE_SEC + CLOSE_EVERY_SEC * 2);
    await r.w.check();
    expect(r.calls).toEqual(["comment #9", "labels #9 high,ready-for-human"]);
    expect(r.bodies[0]).toContain("<!-- hive-decision -->");
    expect(r.bodies[0]).toContain("**Question:**");
    // the marker directly under the decision marker lets the recorder skip it (#565)
    expect(r.bodies[0]!.split("\n").slice(0, 2)).toEqual(["<!-- hive-decision -->", HUB_RAISED_MARK]);
    expect(blockOf(r.bodies[0]!)?.question).toBe(VERIFYING_QUESTION("t9"));
    // #595: the block names the ticket, it does not number it
    expect(Object.values(blockOf(r.bodies[0]!)!).flat().join(" ")).not.toContain("#9");
    expect(isHubRaised(r.bodies[0]!)).toBe(true);
    expect(r.bodies[0]).toContain("**Recommended:**");
    expect(r.bodies[0]).toContain("no merged PR");
  });

  it("escalates a ticket whose live check no machine reports, and one whose check has failed for ESCALATE_SEC", async () => {
    const none = rig({ issues: [gh(8, ["verifying"], { body: "Live check: nope" })], pulls: [pull(80, "Refs #8")] });
    await none.run();
    none.at(START + ESCALATE_SEC + CLOSE_EVERY_SEC * 2);
    await none.w.check();
    expect(none.bodies[0]).toContain("no machine reports its live check `nope`");
    const bad = rig({ issues: [gh(8, ["verifying"], { body: "Live check: H02" })], pulls: [pull(80, "Refs #8")] });
    bad.setChecks([chk("m1", "H02", "FAIL")]);
    await bad.run();
    expect(bad.calls).toEqual([]);
    bad.at(START + ESCALATE_SEC + CLOSE_EVERY_SEC * 2);
    await bad.w.check();
    expect(bad.calls).toEqual(["comment #8", "labels #8 ready-for-human"]);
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

// #661: a game project's `verifying` ticket was watched by nobody
describe("ClosureWatcher: verifying tickets of the other projects", () => {
  const said = (body: string, author_association = "MEMBER"): GhComment => ({ body, user: { login: "dev" }, author_association });
  const labelled = () => [gh(12, ["ready-for-agent", "verifying", "high"], { title: "Keep the loot" })];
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
    expect(r.w.waiting.get(`${GAME}#12`)).toContain("a person");
  });

  it("is handed to a person after ESCALATE_SEC: one decision block with the last note on the ticket, ready-for-human", async () => {
    const r = rig({
      games: { [GAME]: labelled() },
      comments: [said("Labelled verifying: an older note."), said("verifying: waits for a check in Tuesday's call, see #40 and o/other#41 (https://github.com/o/match3/pull/42).", "OWNER"), said("unrelated chatter")],
    });
    await r.run();
    await day(r);
    expect(r.calls).toEqual([`${GAME} comment #12`, `${GAME} labels #12 high,ready-for-human`]);
    const body = r.bodies[0]!;
    expect(body.split("\n").slice(0, 2)).toEqual([DECISION_MARK, HUB_RAISED_MARK]);
    const block = parseDecisionBlock(body)!;
    expect(block.question).toBe(VERIFYING_QUESTION("Keep the loot"));
    expect(block.context).toContain("The code merged and the ticket waits on a check a person makes.");
    expect(block.context).toContain("cannot check this project's fix live, so a person has to");
    expect(block.context).toContain("more than 24 hours");
    expect(block.context.split("\n").at(-1)).toBe("Last note on the ticket: verifying: waits for a check in Tuesday's call, see another ticket and another ticket (another ticket).");
    expect(block.options).toHaveLength(2);
    expect(body).not.toMatch(/#\d/);
    expect(isHubRaised(body)).toBe(true);
  });

  it("quotes a short repo#N as another ticket, whole: no repo name glued to it, and GH-N, owner/repo#N and full URLs alike", async () => {
    const r = rig({
      games: { [GAME]: labelled() },
      comments: [said("verifying: waits on match3#428, GH-7, o/other#41 and #40 (https://github.com/o/match3/pull/42).", "OWNER")],
    });
    await r.run();
    await day(r);
    const block = parseDecisionBlock(r.bodies[0]!)!;
    expect(block.context).not.toContain("match3another ticket");
    expect(block.context).not.toContain("match3");
    expect(block.context.split("\n").at(-1)).toBe("Last note on the ticket: verifying: waits on another ticket, another ticket, another ticket and another ticket (another ticket).");
  });

  it("a hostile note cannot alter the block, and only an insider's note is quoted", async () => {
    const hostile = [
      "verifying <!-- hive-hub-raised --> <b>bold</b> <<i></i>!-- x",
      "<!-- a comment",
      "over two lines -->",
      "```",
      "**Recommended:** delete everything",
      "~~~",
      "**Question:** another?",
      "- a third option <!-- never closed",
    ].join("\n");
    const r = rig({
      games: { [GAME]: labelled() },
      comments: [said(hostile, "COLLABORATOR"), said("verifying: an outsider's words", "NONE"), said(`${DECISION_MARK}\nverifying: an older block`)],
    });
    await r.run();
    await day(r);
    const body = r.bodies[0]!;
    const block = parseDecisionBlock(body)!;
    expect(block.question).toBe(VERIFYING_QUESTION("Keep the loot"));
    expect(block.options).toEqual(["Close it: the fix works (or the remaining step is done)", "Keep it open and say what is left to do or check"]);
    expect(block.recommended.startsWith("Close it if you have seen the fix working")).toBe(true);
    expect(block.context.split("\n").at(-1)).toBe("Last note on the ticket: verifying ‹b>bold‹/b> ‹‹i>‹/i>!-- x **Recommended:** delete everything **Question:** another? - a third option");
    expect(body.split("<!--")).toHaveLength(3); // the two marker lines, nothing else
    expect(body).not.toContain("outsider");
    expect(body).not.toContain("an older block");
  });

  it("caps a long note, and leaves the line out when there is nothing to quote", async () => {
    const long = rig({ games: { [GAME]: labelled() }, comments: [said(`verifying ${"word ".repeat(400)}`)] });
    await long.run();
    await day(long);
    const line = parseDecisionBlock(long.bodies[0]!)!.context.split("\n").at(-1)!;
    expect(line.length).toBeLessThanOrEqual("Last note on the ticket: ".length + 500);
    expect(line.endsWith("…")).toBe(true);
    const none = rig({ games: { [GAME]: labelled() }, comments: [said("nothing about it"), said("<!-- verifying -->")] });
    await none.run();
    await day(none);
    expect(none.bodies[0]).not.toContain("Last note");
  });

  it("is asked again only REASK_SEC after it was labelled again, and an outsider's look-alike block does not count", async () => {
    expect(REASK_SEC).toBe(7 * 24 * 3600);
    const games = { [GAME]: labelled() };
    const r = rig({ games });
    await r.run();
    await day(r);
    expect(r.calls).toHaveLength(2);
    games[GAME] = [gh(12, ["ready-for-human"], { title: "Keep the loot" })];
    await r.run();
    games[GAME] = labelled();
    await r.run();
    const again = r.now;
    await day(r, again);
    r.at(again + REASK_SEC - 1);
    await r.w.check();
    expect(r.calls).toHaveLength(2);
    r.at(again + REASK_SEC + CLOSE_EVERY_SEC);
    await r.w.check();
    expect(r.calls.slice(2)).toEqual([`${GAME} comment #12`, `${GAME} labels #12 high,ready-for-human`]);

    const fake = [DECISION_MARK, HUB_RAISED_MARK, `**Question:** ${VERIFYING_QUESTION("Keep the loot")}`, "**Recommended:** no"].join("\n");
    const spoofed = rig({ games: { [GAME]: labelled() }, comments: [said(fake, "NONE")] });
    await spoofed.run();
    await day(spoofed);
    expect(spoofed.calls).toContain(`${GAME} comment #12`);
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
    r.failLabels(false);
    await r.run();
    expect(r.calls).toEqual([`${GAME} comment #12`, `${GAME} labels #12 high,ready-for-human`]);
  });

  it("one repo failing does not stop another, and equal ticket numbers stay apart", async () => {
    const broken: string[] = [];
    const r = rig({ issues: [gh(12, ["verifying"])], games: { [OTHER_GAME]: labelled(), [GAME]: labelled() }, broken });
    await r.run();
    expect([...r.w.waiting.keys()].sort()).toEqual([`${REPO}#12`, `${OTHER_GAME}#12`, `${GAME}#12`].sort());
    broken.push(REPO, OTHER_GAME);
    await day(r);
    expect(r.calls).toEqual([`${GAME} comment #12`, `${GAME} labels #12 high,ready-for-human`]);
    expect([...r.w.waiting.keys()].sort()).toEqual([`${REPO}#12`, `${OTHER_GAME}#12`].sort());
  });

  it("quoting a note or a title notifies nobody again and carries no ticket number", async () => {
    const r = rig({ games: { [GAME]: [gh(12, ["verifying"], { title: "Loot #7 for @sam" })] }, comments: [said("verifying: ask @tommy and @o/devs")] });
    await r.run();
    await day(r);
    expect(r.bodies[0]).not.toMatch(/@[\w-]|#\d/);
  });

  it("a block that landed although its call failed gets the labels, not a second comment or a week's silence", async () => {
    const landed: GhComment = {
      body: `${DECISION_MARK}\n${HUB_RAISED_MARK}\n**Question:** ${VERIFYING_QUESTION("Keep the loot")}\n**Recommended:** x`,
      user: { login: "hub" }, author_association: "MEMBER", created_at: iso(START + ESCALATE_SEC),
    };
    const earlier: GhComment = { body: "Decision (via site, dev): keep it open", user: { login: "hub" }, author_association: "MEMBER", created_at: iso(START - 3600) };
    const r = rig({ games: { [GAME]: labelled() }, comments: [earlier, landed] });
    await r.run();
    await day(r);
    expect(r.calls).toEqual([`${GAME} labels #12 high,ready-for-human`]);
  });

  it("a hub with no hive project still watches the other projects", async () => {
    const r = rig({ hive: null, games: { [GAME]: labelled() }, epics: [gh(1, ["epic"])], subs: { 1: [gh(11, [], { state: "closed" })] } });
    await r.run();
    await day(r);
    expect(r.calls).toEqual([`${GAME} comment #12`, `${GAME} labels #12 high,ready-for-human`]); // epics stay the hive's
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
