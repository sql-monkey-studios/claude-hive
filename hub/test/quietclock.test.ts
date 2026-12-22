import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { GhComment, GhIssue } from "../src/server/github.js";
import { KEEP_OPTION, QUIET_DECISION_SEC, QUIET_EVERY_SEC, QUIET_QUESTION, QUIET_RELEASE_SEC, QuietClock, RELEASE_OPTION } from "../src/server/quietclock.js";
import { HUB_RAISED_MARK, blockOf, isHubRaised } from "../src/shared/core/settled.js";

const REPO = "o/game";
const N = 12;
const H = 3600;
const START = 5_000_000;
const iso = (t: number) => new Date(t * 1000).toISOString();

const ticket = (labels: string[] = ["ready-for-agent", "claimed-by-human"], assignee: string | null = "mia"): GhIssue => ({
  number: N, title: "the ticket", html_url: "", body: null, labels: labels.map((name) => ({ name })),
  assignees: assignee ? [{ login: assignee }] : [], user: null, state: "open",
});
const pr = (updatedAt: number, body: string = `Closes #${N}`, labels: string[] = [], draft = false): GhIssue => ({
  number: 40, title: "pr", html_url: "", body, labels: labels.map((name) => ({ name })), assignees: [], user: null, state: "open", pull_request: {},
  updated_at: iso(updatedAt), draft,
});
const cmt = (login: string, body: string, at: number): GhComment => ({ body, user: { login }, created_at: iso(at) });

/** a fake GitHub that remembers what the job wrote, and a clock the test moves */
function rig(opts: { claimedAt?: number; prUpdated?: number; pushedAt?: number | null; assignee?: string | null; prBody?: string; prLabels?: string[]; prDraft?: boolean } = {}) {
  let now = START;
  const claimedAt = opts.claimedAt ?? START;
  let labels = ["ready-for-agent", "claimed-by-human"];
  let assignees: string[] = opts.assignee === null ? [] : [opts.assignee ?? "mia"];
  let prUpdated = opts.prUpdated;
  let pushedAt = opts.pushedAt ?? null;
  // the PR is the claimant's move by default: blocked by review, so the clock runs
  let prLabels = opts.prLabels ?? ["review-blocked"];
  let prDraft = opts.prDraft ?? false;
  let checksPending = false;
  /** the times the claimant acted on the PR, as its timeline shows them */
  const prEvents: number[] = [];
  const ticketComments: GhComment[] = [cmt("mia", "[CLAIM] mia (human)", claimedAt)];
  const prComments: GhComment[] = [];
  const posted: string[] = [];
  const calls: string[] = [];
  const clock = new QuietClock({
    db: new Database(":memory:"),
    repos: () => [REPO],
    github: {
      openIssues: async () => [
        { ...ticket(labels, null), assignees: assignees.map((login) => ({ login })) },
        ...(prUpdated !== undefined ? [pr(prUpdated, opts.prBody, prLabels, prDraft)] : []),
      ],
      issueComments: async (_r, n) => (n === N ? [...ticketComments] : [...prComments]),
      claimBranch: async () => (pushedAt === null ? null : { name: `feat/issue-${N}-the-ticket`, pushedAt }),
      prActivityBy: async () => [...prEvents],
      checksPending: async () => checksPending,
      comment: async (_r, n, body) => void (calls.push(`comment #${n}`), posted.push(body), ticketComments.push(cmt("hub", body, now))),
      setLabels: async (_r, n, l) => void (calls.push(`labels #${n} ${l.join(",")}`), (labels = l)),
      unassign: async (_r, n, l) => void (calls.push(`unassign #${n} ${l.join(",")}`), (assignees = assignees.filter((a) => !l.includes(a)))),
    },
    now: () => now,
  });
  return {
    clock, calls, posted,
    get labels() { return labels; },
    get assignees() { return assignees; },
    /** the claimant (or anyone) acts */
    comment: (login: string, body: string, on: "ticket" | "pr" = "ticket") => void (on === "ticket" ? ticketComments : prComments).push(cmt(login, body, now)),
    push: () => void (pushedAt = now),
    /** the hive acts on the PR (the triagemaster's label, the merger's comment): moves its updated_at, is not the claimant's */
    hiveTouchesPr: () => void (prUpdated = now),
    /** the claimant acts on the PR: a review, a label, a comment, as its timeline shows */
    claimantActsOnPr: () => void (prEvents.push(now), (prUpdated = now)),
    setPr: (labels: string[], draft = false) => void ((prLabels = labels), (prDraft = draft)),
    setChecksPending: (v: boolean) => void (checksPending = v),
    /** the Decisions panel's answer: a comment, and the label swap it makes */
    answer: (text: string, by = "mia") => {
      ticketComments.push(cmt("hub", `Decision (via site, ${by}): ${text}`, now));
      labels = labels.filter((l) => l !== "ready-for-human");
    },
    /** move the clock to `hoursAfterClaim` hours after the claim and run */
    at: async (hoursAfterClaim: number) => {
      now = claimedAt + hoursAfterClaim * H;
      await clock.check();
    },
    get now() { return now; },
    set now(t: number) { now = t; },
  };
}

describe("QuietClock", () => {
  it("does nothing while a claim is active", async () => {
    const r = rig();
    await r.at(23);
    expect(r.calls).toEqual([]);
  });

  it("raises one Decision at 24 hours: a block naming the claimant, ready-for-human, never twice", async () => {
    const r = rig();
    await r.at(24);
    expect(r.calls).toEqual(["comment #12", "labels #12 ready-for-agent,claimed-by-human,ready-for-human"]);
    expect(r.posted[0]).toContain("<!-- hive-decision -->");
    expect(r.posted[0]).toContain('**Question:** mia, are you still working on "the ticket"?');
    // #595: the block names the ticket, it does not number it
    expect(Object.values(blockOf(r.posted[0]!)!).flat().join(" ")).not.toContain("#12");
    // the marker directly under the decision marker lets the recorder skip it (#565)
    expect(r.posted[0]!.split("\n").slice(0, 2)).toEqual(["<!-- hive-decision -->", HUB_RAISED_MARK]);
    expect(blockOf(r.posted[0]!)?.question).toBe(QUIET_QUESTION("mia", "the ticket"));
    expect(isHubRaised(r.posted[0]!)).toBe(true);
    expect(r.posted[0]).toContain(`- ${KEEP_OPTION}`);
    expect(r.posted[0]).toContain(`- ${RELEASE_OPTION}`);
    expect(r.posted[0]).toContain("**Recommended:**");
    await r.at(30);
    await r.at(40);
    expect(r.calls).toHaveLength(2);
    expect(r.assignees).toEqual(["mia"]);
  });

  it("is throttled: a second check inside the interval reads nothing", async () => {
    const r = rig();
    await r.at(24);
    r.now += QUIET_EVERY_SEC - 1;
    await r.clock.check();
    expect(r.calls).toHaveLength(2);
  });

  it("answering keep resets the clock: no release at 48 hours, a new Decision 24 hours after the answer", async () => {
    const r = rig();
    await r.at(24);
    await r.at(30);
    r.answer(KEEP_OPTION);
    await r.at(31);
    expect(r.labels).not.toContain("ready-for-human");
    await r.at(50); // would have been past 48 hours, but the answer at 30 hours starts the clock again
    expect(r.assignees).toEqual(["mia"]);
    expect(r.labels).toContain("claimed-by-human");
    expect(r.calls).toHaveLength(2);
    await r.at(54);
    expect(r.calls.slice(2)).toEqual(["comment #12", "labels #12 ready-for-agent,claimed-by-human,ready-for-human"]);
    await r.at(77); // 47 hours after the keep
    expect(r.assignees).toEqual(["mia"]);
    await r.at(78); // 48 hours after the keep
    expect(r.assignees).toEqual([]);
  });

  it("takes 'yes, go with the recommendation' (Keep it) as keep, and an answer that starts with release as release", async () => {
    const keep = rig();
    await keep.at(24);
    keep.answer("yes, go with the recommendation: Keep it if you are still on it: the clock starts again.");
    await keep.at(25);
    await keep.at(47);
    expect(keep.assignees).toEqual(["mia"]);

    const rel = rig();
    await rel.at(24);
    rel.answer(RELEASE_OPTION);
    await rel.at(25);
    expect(rel.assignees).toEqual([]);
    expect(rel.labels).toEqual(["ready-for-agent"]);
  });

  it("releases at 48 hours with a comment naming the branch, the PR and the last push, closes the Decision, unassigns", async () => {
    const r = rig({ pushedAt: START - 2 * H, prUpdated: START - H });
    await r.at(24); // the claim (START) is the newest event: the PR and the push came before it

    expect(r.labels).toContain("ready-for-human");
    await r.at(48);
    const last = r.calls.slice(2);
    expect(last).toEqual(["unassign #12 mia", "comment #12", "labels #12 ready-for-agent"]);
    const body = r.posted[1]!;
    expect(body).toContain("no activity for 48 hours");
    expect(body).toContain("`feat/issue-12-the-ticket` (last push " + iso(START - 2 * H) + ")");
    expect(body).toContain("PR: #40");
    expect(body).toContain("Last activity: " + iso(START));
    expect(r.labels).toEqual(["ready-for-agent"]);
    expect(r.assignees).toEqual([]);
    await r.at(60);
    expect(r.calls).toHaveLength(5); // the claim is gone: nothing more
  });

  it("releases with no PR and no branch, saying so", async () => {
    const r = rig();
    await r.at(48);
    // quiet for 48 hours on the first look: straight to release, no Decision first
    expect(r.calls).toEqual(["unassign #12 mia", "comment #12", "labels #12 ready-for-agent"]);
    expect(r.posted[0]).toContain("Branch: none found");
    expect(r.posted[0]).toContain("PR: none");
  });

  describe("every kind of activity resets the clock", () => {
    it("a push to the claim's branch", async () => {
      const r = rig({ pushedAt: START - 5 * H });
      await r.at(20);
      r.push();
      await r.at(43);
      expect(r.calls).toEqual([]); // 23 hours after the push
      await r.at(44); // 24 hours after the push
      expect(r.calls).toHaveLength(2);
      expect(r.assignees).toEqual(["mia"]);
    });

    it("an event by the claimant on its PR (read from the PR's timeline)", async () => {
      const r = rig({ prUpdated: START });
      await r.at(20);
      r.claimantActsOnPr();
      await r.at(43);
      expect(r.calls).toEqual([]);
      await r.at(44);
      expect(r.calls).toHaveLength(2);
    });

    it("not an update to the PR the hive made: a triagemaster label or a merger comment does not reset the clock", async () => {
      const r = rig({ prUpdated: START });
      await r.at(20);
      r.hiveTouchesPr();
      r.comment("tm", "[INTEGRATOR] please rebase", "pr");
      await r.at(24);
      expect(r.calls).toHaveLength(2); // the Decision is raised: 24 hours since the claim
      r.hiveTouchesPr();
      await r.at(48);
      expect(r.assignees).toEqual([]); // and released at 48
    });

    it("a comment from the claimant on the ticket", async () => {
      const r = rig();
      await r.at(20);
      r.comment("mia", "still on it");
      await r.at(43);
      expect(r.calls).toEqual([]);
    });

    it("a comment from the claimant on the PR", async () => {
      const r = rig({ prUpdated: START - 10 * H });
      await r.at(20);
      r.comment("mia", "pushed a fix", "pr");
      await r.at(43);
      expect(r.calls).toEqual([]);
    });

    it("not a comment from someone else, nor the hub's own comments", async () => {
      const r = rig();
      await r.at(20);
      r.comment("bob", "any news?");
      r.comment("hub", "something the hub said");
      await r.at(24);
      expect(r.calls).toHaveLength(2);
    });

    it("activity after the Decision was raised withdraws it", async () => {
      const r = rig();
      await r.at(24);
      expect(r.labels).toContain("ready-for-human");
      r.comment("mia", "back at it");
      await r.at(25);
      expect(r.labels).not.toContain("ready-for-human");
      expect(r.assignees).toEqual(["mia"]);
      await r.at(47); // 23 hours after the comment: no new Decision yet
      expect(r.calls).toHaveLength(3);
    });
  });

  describe("the clock is paused while the next move is the hive's", () => {
    const cases: [string, { prLabels?: string[]; prDraft?: boolean }, boolean][] = [
      ["the PR is ready with neither review-passed nor review-blocked", { prLabels: [] }, false],
      ["the PR is review-passed", { prLabels: ["review-passed"] }, false],
      ["the PR's checks are pending", { prLabels: ["review-blocked"] }, true],
    ];
    for (const [name, opts, pending] of cases) {
      it(`${name}: no Decision, no release, however long`, async () => {
        const r = rig({ prUpdated: START, ...opts });
        r.setChecksPending(pending);
        await r.at(30);
        await r.at(60);
        await r.at(200);
        expect(r.calls).toEqual([]);
        expect(r.assignees).toEqual(["mia"]);
        expect(r.clock.status.get(`${REPO}#${N}`)).toMatch(/^paused:/);
      });

      it(`${name}: an open Decision is withdrawn, and quiet time counts from the end of the pause`, async () => {
        const r = rig({ prUpdated: START, prLabels: ["review-blocked"] });
        await r.at(24); // running: the Decision is raised
        expect(r.labels).toContain("ready-for-human");
        r.setPr(opts.prLabels ?? ["review-blocked"], opts.prDraft ?? false);
        r.setChecksPending(pending);
        await r.at(30); // paused: the Decision is taken off the panel
        expect(r.labels).not.toContain("ready-for-human");
        await r.at(100);
        expect(r.assignees).toEqual(["mia"]); // 100 hours in, nothing released
        r.setPr(["review-blocked"]);
        r.setChecksPending(false);
        await r.at(101); // the pause ends here
        expect(r.assignees).toEqual(["mia"]);
        const before = r.calls.length;
        await r.at(124); // 23 hours after the pause ended
        expect(r.calls).toHaveLength(before);
        await r.at(125); // 24 hours after: a new Decision
        expect(r.calls.slice(before)).toEqual(["comment #12", "labels #12 ready-for-agent,claimed-by-human,ready-for-human"]);
        await r.at(149); // 48 hours after the pause ended
        expect(r.assignees).toEqual([]);
      });
    }

    it("a draft PR with no review labels is the claimant's move: the clock runs", async () => {
      const r = rig({ prUpdated: START, prLabels: [], prDraft: true });
      await r.at(24);
      expect(r.calls).toHaveLength(2);
    });

    it("a release answer is still honoured during a pause", async () => {
      const r = rig({ prUpdated: START, prLabels: ["review-blocked"] });
      await r.at(24);
      r.setPr(["review-passed"]);
      r.answer(RELEASE_OPTION);
      await r.at(25);
      expect(r.assignees).toEqual([]);
    });

    it("a claimant's own activity before a pause still counts after it", async () => {
      const r = rig({ prUpdated: START, prLabels: ["review-blocked"] });
      await r.at(20);
      r.claimantActsOnPr(); // at 20 hours
      r.setPr(["review-passed"]);
      await r.at(21);
      r.setPr(["review-blocked"]);
      await r.at(22); // the pause ended at 22; the later moment wins
      await r.at(45);
      expect(r.calls).toEqual([]);
      await r.at(46);
      expect(r.calls).toHaveLength(2);
    });
  });

  it("a PR that names another ticket is not this claim's PR", async () => {
    const r = rig({ prUpdated: START + 20 * H, prBody: "Closes #99" });
    await r.at(24);
    expect(r.calls).toHaveLength(2); // the Decision: the other ticket's PR update did not count
  });

  it("leaves a claim with no assignee alone", async () => {
    const r = rig({ assignee: null });
    await r.at(60);
    expect(r.calls).toEqual([]);
  });

  it("a GitHub error on one run is retried by the next", async () => {
    let fail = true;
    let now = START;
    const posted: string[] = [];
    const clock = new QuietClock({
      db: new Database(":memory:"),
      repos: () => [REPO],
      github: {
        openIssues: async () => (fail ? Promise.reject(new Error("502")) : [ticket()]),
        issueComments: async () => [cmt("mia", "[CLAIM] mia (human)", START)],
        claimBranch: async () => null,
        prActivityBy: async () => [],
        checksPending: async () => false,
        comment: async (_r, _n, b) => void posted.push(b),
        setLabels: async () => undefined,
        unassign: async () => undefined,
      },
      now: () => now,
    });
    now = START + QUIET_DECISION_SEC;
    await clock.check();
    expect(posted).toEqual([]);
    fail = false;
    now += QUIET_EVERY_SEC;
    await clock.check();
    expect(posted).toHaveLength(1);
    expect(QUIET_RELEASE_SEC).toBe(2 * QUIET_DECISION_SEC);
  });
});
