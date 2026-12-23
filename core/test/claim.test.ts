// Human claims, the member's side (epic #488, #495): `hive claim | release | available | board | watch | file` against the fake I/O
// layer and a fake hub.
import { join, resolve as resolvePath } from "node:path";
import { describe, expect, it } from "vitest";
import { claimCommand, parseTouches, pullEvent, repoOfRemote, touchesOverlap, type AvailableEntry, type BoardEntry, type FireEntry } from "../src/claim.js";
import { out, slash, type FakeIo } from "../src/io/fake.js";
import { HIVE, HOME, P, PROJ, hiveFiles, world } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const H = 3600_000;
const CWD = "/work/game";
const HUB = `HTTP GET https://hub.example/hives/${HIVE}`;
/** the body file a session wrote, as `hive file` resolves it (a path of this platform) */
const BODY_FILE = resolvePath(CWD, "b.md");
const iso = (t: number) => new Date(t).toISOString();

interface IssueSpec {
  labels?: string[];
  assignees?: string[];
  state?: string;
  title?: string;
  body?: string;
  pull?: boolean;
  missing?: boolean;
}
interface Rig {
  io: FakeIo;
  said: string[];
  run: (cmd: string, args?: string[], cwd?: string) => Promise<number>;
  writes: () => string[];
  /** the edits, comments and branch changes the command made */
  set: { issue: IssueSpec; comments: { by: string; body: string; at: number }[]; branches: string[]; pulls: unknown[]; board: BoardEntry[]; available: AvailableEntry[]; fires: FireEntry[]; hub: "ok" | "down" | 401 | 403 | 404 | 500; unread: string[]; checkedOut: string[] };
}

const BODY = "## What\nthing\n\n**Touches:** `core/src/claim.ts`, `core/test/`";
const boardEntry = (n: number, over: Partial<BoardEntry> = {}): BoardEntry => ({
  project: PROJ, projectName: "game", number: n, title: `ticket ${n}`, url: `https://x/${n}`, holder: "alice", human: false, state: "working", lastPush: Math.floor((NOW - 3 * H) / 1000), pr: null, touches: [], ...over,
});

function rig(opts: { issue?: IssueSpec; remote?: string; login?: string; hives?: "one" | "two" } = {}): Rig {
  const files: Record<string, string> = hiveFiles();
  if (opts.hives === "two") {
    const other = "acme/other-hive";
    Object.assign(files, {
      [P.machineFile]: JSON.stringify({ version: 1, machineId: "m-1", accounts: [{ login: "alice", claudeConfigDir: "~/.claude", hives: [HIVE] }, { login: "bob", claudeConfigDir: "~/.claude2", hives: [other] }] }),
      [join(P.config(other), ".git", "HEAD")]: "ref: refs/heads/main",
      [join(P.config(other), "hive.json")]: JSON.stringify({ name: "Other", hubUrl: "https://hub2.example", release: "v2.0.0", autoUpgrade: false }),
      [join(P.config(other), "projects.json")]: JSON.stringify([{ repo: PROJ }]),
      [join(P.config(other), "accounts", "bob.json")]: JSON.stringify({ succession: 1 }),
    });
  }
  const io = world(files);
  io.setNow(NOW);
  const login = opts.login ?? "mia";
  const set: Rig["set"] = {
    issue: { labels: ["ready-for-agent", "high"], assignees: [], state: "open", title: "The ticket", body: BODY, ...opts.issue },
    comments: [],
    branches: [],
    pulls: [],
    board: [],
    available: [],
    fires: [],
    hub: "ok",
    unread: [],
    checkedOut: [],
  };
  const said: string[] = [];
  io.on("gh auth token --user mia", out("tok-mia\n"))
    .on("gh auth token --user bob", out("tok-bob\n"))
    .on("gh api user --jq .login", out(`${login}\n`))
    .on(`git -C ${CWD} remote get-url origin`, out(`${opts.remote ?? "https://github.com/acme/game.git"}\n`))
    .on(`git -C ${CWD} branch --show-current`, out("main\n"))
    .on(`git -C ${CWD} show-ref`, out("", 1))
    .on(`gh api repos/${PROJ}/issues/`, (args) => {
      const n = /issues\/(\d+)/.exec(args.join(" "))?.[1];
      if (!n || args.join(" ").includes("/comments")) return out("");
      if (set.issue.missing) return out("", 1, "gh: Not Found (HTTP 404)");
      const i = set.issue;
      return out(JSON.stringify({ number: Number(n), title: i.title, state: i.state, body: i.body, labels: (i.labels ?? []).map((name) => ({ name })), assignees: (i.assignees ?? []).map((l) => ({ login: l })), ...(i.pull ? { pull_request: {} } : {}) }));
    })
    .on(`gh api --paginate repos/${PROJ}/issues/`, () => out(set.comments.map((c) => JSON.stringify({ by: c.by, body: c.body, at: iso(c.at) })).join("\n")))
    .on(`gh api --paginate repos/${PROJ}/git/matching-refs`, () => out(set.branches.map((b) => `refs/heads/${b}`).join("\n")))
    .on(`gh pr list -R ${PROJ} --state open`, () => out(JSON.stringify(set.pulls)))
    .on("gh label create", out(""))
    .on("gh issue edit", (args) => {
      // GitHub applies the edit: the issue the next read sees has changed
      const arg = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1]!.split(",") : []);
      set.issue.assignees = [...(set.issue.assignees ?? []).filter((x) => !arg("--remove-assignee").includes(x)), ...arg("--add-assignee")];
      set.issue.labels = [...(set.issue.labels ?? []).filter((x) => !arg("--remove-label").includes(x)), ...arg("--add-label")];
      return out("");
    })
    .on("gh issue comment", out(""))
    .on("gh issue create", (args) => out(`https://github.com/${PROJ}/issues/${args.includes("--title") ? 31 : 0}\n`))
    .on("git -C /work/game fetch", out(""))
    .on("git -C /work/game checkout", (args) => (set.checkedOut.push(args.slice(2).join(" ")), out("")))
    .on("git -C /work/game push", out(""))
    .on(`${HUB}/board`, () => hub(set, () => JSON.stringify({ hive: HIVE, board: set.board, unread: set.unread })))
    .on(`${HUB}/fires`, () => hub(set, () => JSON.stringify({ hive: HIVE, fires: set.fires })))
    .on(`${HUB}/available`, () => hub(set, () => JSON.stringify({ hive: HIVE, available: set.available, unread: set.unread })));
  return {
    io,
    said,
    set,
    writes: () => io.calls.filter((c) => /^gh (issue (edit|comment|create)|label)|^git -C \S+ (checkout|push)/.test(c)),
    run: (cmd, args = [], cwd = CWD) => claimCommand(io, P, cmd, args, { say: (l) => said.push(l), cwd, msgWaitMs: 10 }),
  };
}

function hub(set: Rig["set"], body: () => string) {
  if (set.hub === "down") return { ok: false as const, error: "ECONNREFUSED" };
  if (set.hub !== "ok") return { ok: true as const, value: { code: set.hub, stdout: "", stderr: "" } };
  return { ok: true as const, value: { code: 0, stdout: body(), stderr: "" } };
}

describe("reading a ticket's Touches and a remote", () => {
  it("parseTouches and touchesOverlap agree with the hub's reading (a directory counts as every file below it)", () => {
    expect(parseTouches(BODY)).toEqual(["core/src/claim.ts", "core/test"]);
    expect(touchesOverlap(["core/test"], ["core/test/a.ts", "x.ts"])).toEqual(["core/test/a.ts"]);
    expect(touchesOverlap(["a.ts"], ["b.ts"])).toEqual([]);
  });
  it("repoOfRemote reads https and ssh remotes", () => {
    expect(repoOfRemote("https://github.com/acme/game.git")).toBe("acme/game");
    expect(repoOfRemote("git@github.com:acme/game.git")).toBe("acme/game");
    expect(repoOfRemote("https://example.com/x")).toBeNull();
  });
});

describe("hive claim", () => {
  it("claims a free ticket: label, assignee, [CLAIM] (human) comment, and the branch feat/issue-<ticket>-<slug> created from the default branch and pushed", async () => {
    const r = rig();
    expect(await r.run("claim", ["7"])).toBe(0);
    expect(r.writes()).toEqual([
      `gh label create claimed-by-human -R ${PROJ} --color 1d76db --description a member builds this ticket themselves --force`,
      `gh issue edit 7 -R ${PROJ} --add-label claimed-by-human --add-assignee mia`,
      `gh issue comment 7 -R ${PROJ} --body [CLAIM] mia (human)`,
      `git -C ${CWD} checkout -b feat/issue-7-the-ticket origin/main`,
      `git -C ${CWD} push -u origin feat/issue-7-the-ticket`,
    ]);
    expect(r.said.join("\n")).toContain("claimed acme/game#7 (The ticket) for mia");
    expect(r.said.join("\n")).toContain("on branch feat/issue-7-the-ticket");
  });

  it("works as the member's own login: gh's token for that login signs the hub call and every write", async () => {
    const r = rig();
    await r.run("claim", ["#7"]);
    expect(r.io.calls).toContain("gh auth token --user mia");
    expect(r.io.calls.filter((c) => c.startsWith("gh auth token")).every((c) => c.endsWith("--user mia"))).toBe(true);
  });

  it("needs a ticket number", async () => {
    const r = rig();
    expect(await r.run("claim", [])).toBe(1);
    expect(r.said.join("\n")).toContain("hive file");
    expect(r.writes()).toEqual([]);
  });

  it("refuses a ticket an account started, unless --take-over: a [CLAIM] in the last 24 hours", async () => {
    const r = rig({ issue: { assignees: ["alice"] } });
    r.set.comments.push({ by: "alice", body: "[CLAIM] alice", at: NOW - 2 * H });
    expect(await r.run("claim", ["7"])).toBe(1);
    expect(r.said.join("\n")).toMatch(/#7 is started: a \[CLAIM\] from alice.*--take-over/);
    expect(r.writes()).toEqual([]);
  });

  it("refuses a ticket with an account's branch, or an open PR from someone else", async () => {
    const branch = rig();
    branch.set.branches.push("feat/issue-7-the-ticket");
    expect(await branch.run("claim", ["7"])).toBe(1);
    expect(branch.said.join("\n")).toContain("the branch feat/issue-7-the-ticket");
    expect(branch.writes()).toEqual([]);

    const pr = rig();
    pr.set.pulls.push({ number: 40, title: "do it", body: "Closes #7", headRefName: "x", author: { login: "alice" } });
    expect(await pr.run("claim", ["7"])).toBe(1);
    expect(pr.said.join("\n")).toContain("PR #40");
    expect(pr.writes()).toEqual([]);
  });

  it("an assigned but unstarted ticket is claimed without a take-over: its account is simply unassigned", async () => {
    const r = rig({ issue: { assignees: ["alice"] } });
    r.set.comments.push({ by: "alice", body: "[CLAIM] alice", at: NOW - 30 * H });
    expect(await r.run("claim", ["7"])).toBe(0);
    expect(r.writes()).toContain(`gh issue edit 7 -R ${PROJ} --add-label claimed-by-human --add-assignee mia --remove-assignee alice`);
  });

  it("take-over: swaps the assignee, says so on the ticket, sends the account a RELEASE notice, and continues on the account's branch", async () => {
    const r = rig({ issue: { assignees: ["alice"] } });
    r.set.comments.push({ by: "alice", body: "[CLAIM] alice", at: NOW - 2 * H });
    r.set.branches.push("feat/issue-7-the-ticket");
    r.set.pulls.push({ number: 40, title: "do it", body: "Closes #7", headRefName: "feat/issue-7-the-ticket", author: { login: "alice" } });
    expect(await r.run("claim", ["7", "--take-over"])).toBe(0);
    const w = r.writes();
    expect(w).toContain(`gh issue edit 7 -R ${PROJ} --add-label claimed-by-human --add-assignee mia --remove-assignee alice`);
    const comment = w.find((c) => c.startsWith("gh issue comment"))!;
    expect(comment).toContain("[CLAIM] mia (human)");
    expect(comment).toContain("Taking over #7 from alice");
    expect(r.set.checkedOut).toEqual(["checkout -b feat/issue-7-the-ticket --track origin/feat/issue-7-the-ticket"]);
    expect(w.some((c) => c.startsWith("git -C") && c.includes(" push "))).toBe(false);
    // the notice is an outbox message to the account, written by the machine's own hive account
    const sent = [...r.io.files.entries()].filter(([k]) => k.startsWith(P.channelOutbox.replaceAll("\\", "/")));
    expect(sent).toHaveLength(1);
    const msg = JSON.parse(sent[0]![1]) as { kind: string; to: string; login: string; text: string };
    expect(msg).toMatchObject({ kind: "RELEASE", to: "alice", login: "alice" });
    expect(msg.text).toContain("acme/game#7");
  });

  it("an existing bare <n>-<slug> branch (the older claim form) is still found and continued", async () => {
    const r = rig();
    r.set.branches.push("7-the-ticket");
    expect(await r.run("claim", ["7"])).toBe(0);
    expect(r.set.checkedOut).toEqual(["checkout -b 7-the-ticket --track origin/7-the-ticket"]);
  });

  it("--type picks the branch prefix: fix gives fix/issue-<n>-<slug>", async () => {
    const r = rig();
    expect(await r.run("claim", ["7", "--type", "fix"])).toBe(0);
    expect(r.set.checkedOut).toEqual(["checkout -b fix/issue-7-the-ticket origin/main"]);
    expect(r.writes()).toContain(`git -C ${CWD} push -u origin fix/issue-7-the-ticket`);
  });

  it("--type must be one of feat, fix, docs, chore, test, refactor: nothing is written otherwise", async () => {
    const r = rig();
    expect(await r.run("claim", ["7", "--type", "banana"])).toBe(1);
    expect(r.said.join("\n")).toContain("--type must be one of feat, fix, docs, chore, test, refactor");
    expect(r.writes()).toEqual([]);
  });

  it("--type is checked before anything is written, so a bad one with file --claim files no ticket", async () => {
    const r = rig();
    r.io.files.set(BODY_FILE, BODY);
    expect(await r.run("file", ["--title", "t", "--body-file", "b.md", "--priority", "high", "--claim", "--type", "banana"])).toBe(1);
    expect(r.said.join("\n")).toContain("--type must be one of");
    expect(r.writes()).toEqual([]);
  });

  it("running claim again on a ticket that is already the member's continues on its existing branch", async () => {
    const r = rig({ issue: { labels: ["ready-for-agent", "claimed-by-human"], assignees: ["mia"] } });
    r.set.branches.push("feat/issue-7-the-ticket");
    expect(await r.run("claim", ["7", "--type", "fix"])).toBe(0);
    expect(r.set.checkedOut).toEqual(["checkout -b feat/issue-7-the-ticket --track origin/feat/issue-7-the-ticket"]);
  });

  it("a member's own earlier branch in the new form is reused after a release, not mistaken for an account's", async () => {
    const r = rig();
    r.set.branches.push("feat/issue-7-the-ticket");
    r.set.comments.push({ by: "mia", body: "[CLAIM] mia (human)", at: NOW - 30 * H });
    expect(await r.run("claim", ["7"])).toBe(0);
    expect(r.set.checkedOut).toEqual(["checkout -b feat/issue-7-the-ticket --track origin/feat/issue-7-the-ticket"]);
  });

  it("refuses an epic, a pull request, a closed or missing ticket, an untriaged one, one waiting on a decision, one claimed by another member", async () => {
    const cases: [IssueSpec, RegExp][] = [
      [{ labels: ["epic", "ready-for-agent"] }, /is an epic/],
      [{ pull: true }, /is a pull request/],
      [{ state: "closed" }, /is closed/],
      [{ missing: true }, /does not exist/],
      [{ labels: ["needs-triage"] }, /not triaged/],
      [{ labels: ["ready-for-human", "ready-for-agent"] }, /waits for a decision/],
      [{ labels: ["ready-for-agent", "claimed-by-human"], assignees: ["sam"] }, /already claimed by sam/],
    ];
    for (const [issue, why] of cases) {
      const r = rig({ issue });
      expect(await r.run("claim", ["7"])).toBe(1);
      expect(r.said.join("\n")).toMatch(why);
      expect(r.writes()).toEqual([]);
    }
  });

  it("a claim that is already the member's own changes nothing on GitHub", async () => {
    const r = rig({ issue: { labels: ["ready-for-agent", "claimed-by-human"], assignees: ["mia"] } });
    r.set.branches.push("7-the-ticket");
    expect(await r.run("claim", ["7"])).toBe(0);
    expect(r.writes().filter((c) => c.startsWith("gh issue"))).toEqual([]);
    expect(r.said.join("\n")).toContain("it was already yours");
  });

  it("warns when the ticket's Touches overlap a ticket in development", async () => {
    const r = rig();
    r.set.board.push(boardEntry(9, { touches: ["core/test/a.test.ts"] }), boardEntry(10, { touches: ["hub/x.ts"] }));
    expect(await r.run("claim", ["7"])).toBe(0);
    const text = r.said.join("\n");
    expect(text).toContain("WARNING: its Touches overlap #9");
    expect(text).toContain("core/test/a.test.ts");
    expect(text).not.toContain("#10");
  });

  it("claims in the hive even when the folder is another repo: no branch is made, and it says how", async () => {
    const r = rig({ remote: "https://github.com/acme/other.git" });
    expect(await r.run("claim", ["7", "--project", PROJ])).toBe(0);
    expect(r.writes().some((c) => c.includes("checkout"))).toBe(false);
    expect(r.said.join("\n")).toContain("not a checkout of acme/game");
  });

  it("the claim stands but the exit is 1 when the branch cannot be made", async () => {
    const r = rig();
    r.io.on("git -C /work/game checkout", out("", 1, "error: local changes would be overwritten"));
    expect(await r.run("claim", ["7"])).toBe(1);
    expect(r.said.join("\n")).toContain("the claim is recorded, but the branch feat/issue-7-the-ticket could not be made");
  });
});

describe("the failure cases: nothing is changed and the message says what to do", () => {
  it("Claude Hive is not installed", async () => {
    const r = rig();
    r.io.files.delete(P.machineFile);
    expect(await r.run("claim", ["7"])).toBe(1);
    expect(r.said.join("\n")).toMatch(/Claude Hive is not set up.*hive install/);
    expect(r.writes()).toEqual([]);
  });

  it("the machine has joined no hive", async () => {
    const r = rig();
    r.io.files.set(P.machineFile, JSON.stringify({ version: 1, machineId: "m-1", accounts: [] }));
    expect(await r.run("board", [])).toBe(1);
    expect(r.said.join("\n")).toContain("joined no hive");
  });

  it("the hub is unreachable, or refuses: claim, release, file, available, board and watch all stop before they write", async () => {
    for (const status of ["down", 401, 403, 404, 500] as const) {
      for (const [cmd, args] of [["claim", ["7"]], ["release", ["7"]], ["watch", ["7"]], ["available", []], ["board", []], ["fires", []], ["file", ["--title", "t", "--body-file", "b.md", "--priority", "high"]]] as const) {
        const r = rig();
        r.io.files.set(BODY_FILE, BODY);
        r.set.hub = status;
        expect(await r.run(cmd, [...args])).toBe(1);
        expect(r.said.join("\n")).toMatch(status === "down" ? /could not be reached/ : status === 401 ? /did not accept/ : status === 403 ? /not a member/ : status === 404 ? /does not serve/ : /answered 500/);
        expect(r.writes()).toEqual([]);
      }
    }
  });

  it("the folder is not a project of any hive: it names the projects and the flag", async () => {
    const r = rig({ remote: "https://github.com/acme/stranger.git" });
    expect(await r.run("claim", ["7"])).toBe(1);
    expect(r.said.join("\n")).toMatch(/acme\/stranger\) is not a project of any hive.*--project <owner\/name>.*acme\/game/);
    expect(r.writes()).toEqual([]);
  });

  it("several hives list the project: it asks which", async () => {
    const r = rig({ hives: "two" });
    expect(await r.run("claim", ["7"])).toBe(1);
    expect(r.said.join("\n")).toMatch(/several hives.*--hive/);
    expect(r.writes()).toEqual([]);
  });

  it("gh is not signed in", async () => {
    const r = rig();
    r.io.on("gh api user --jq .login", out("", 1, "not logged in"));
    expect(await r.run("claim", ["7"])).toBe(1);
    expect(r.said.join("\n")).toContain("gh auth login");
  });
});

describe("hive release", () => {
  const mine: IssueSpec = { labels: ["ready-for-agent", "claimed-by-human"], assignees: ["mia"] };

  it("ends the claim: label and assignee off, a comment naming the branch and PR", async () => {
    const r = rig({ issue: mine });
    r.set.branches.push("7-the-ticket");
    r.set.pulls.push({ number: 40, title: "do it", body: "Closes #7", headRefName: "7-the-ticket", author: { login: "mia" } });
    expect(await r.run("release", ["7"])).toBe(0);
    const w = r.writes();
    expect(w[0]).toBe(`gh issue edit 7 -R ${PROJ} --remove-label claimed-by-human --remove-assignee mia`);
    expect(w[1]).toContain("[RELEASE] mia (human)");
    expect(w[1]).toContain("`7-the-ticket`");
    expect(w[1]).toContain("PR: #40");
  });

  it("finds the ticket from the current branch", async () => {
    const r = rig({ issue: mine });
    r.io.on(`git -C ${CWD} branch --show-current`, out("7-the-ticket\n"));
    expect(await r.run("release", [])).toBe(0);
    expect(r.writes()[0]).toContain("gh issue edit 7");
  });

  it("refuses a ticket that is not claimed, or claimed by someone else, or no ticket at all", async () => {
    const free = rig();
    expect(await free.run("release", ["7"])).toBe(1);
    expect(free.said.join("\n")).toContain("not under a human claim");
    const other = rig({ issue: { labels: ["claimed-by-human"], assignees: ["sam"] } });
    expect(await other.run("release", ["7"])).toBe(1);
    expect(other.said.join("\n")).toContain("only the claimant releases it");
    const none = rig();
    expect(await none.run("release", [])).toBe(1);
    expect([free, other, none].flatMap((x) => x.writes())).toEqual([]);
  });
});

describe("hive available", () => {
  const avail = (n: number, over: Partial<AvailableEntry> = {}): AvailableEntry => ({
    project: PROJ, projectName: "game", number: n, title: `t${n}`, url: "", priority: "high", assignee: null, updatedAt: null, touches: ["a.ts"], overlaps: [], conflictRisk: false, ...over,
  });

  it("lists the project's tickets in the hub's order, flags overlaps and an assigned ticket", async () => {
    const r = rig();
    r.set.available.push(avail(5), avail(6, { assignee: "alice", updatedAt: Math.floor((NOW - 5 * H) / 1000), overlaps: [{ number: 9, paths: ["a.ts"] }] }));
    expect(await r.run("available", [])).toBe(0);
    const text = r.said.join("\n");
    expect(text).toContain("2 available in acme/game");
    expect(text).toContain("#5 [high] t5 (nobody holds it)");
    expect(text).toContain("#6 [high] t6 (assigned to alice (changed 5h ago, no PR yet))");
    expect(text).toContain("WARNING: touches overlap #9 in development: a.ts");
    expect(r.io.calls.some((c) => c.includes("/available?project=acme%2Fgame"))).toBe(true);
  });

  it("--all covers every project and does not need the folder to be one", async () => {
    const r = rig({ remote: "https://github.com/acme/stranger.git" });
    r.set.available.push(avail(5));
    expect(await r.run("available", ["--all"])).toBe(0);
    expect(r.said.join("\n")).toContain("across the hive");
    expect(r.io.calls.some((c) => c.endsWith("/available"))).toBe(true);
  });

  it("warns for a repo the hub could not read: missing is not empty", async () => {
    const r = rig();
    r.set.unread.push(PROJ);
    expect(await r.run("available", [])).toBe(0);
    expect(r.said.join("\n")).toMatch(/WARNING: the hub could not read acme\/game.*not empty/);
  });

  it("--json prints the hub's answer", async () => {
    const r = rig();
    r.set.available.push(avail(5));
    await r.run("available", ["--json"]);
    expect(JSON.parse(r.said[0]!)).toMatchObject({ hive: HIVE, available: [{ number: 5 }] });
  });
});

describe("hive board", () => {
  it("lists what is in development in the project, with the holder and the last push", async () => {
    const r = rig();
    r.set.board.push(boardEntry(9), boardEntry(10, { holder: "sam", human: true }), boardEntry(11, { project: "acme/other" }));
    expect(await r.run("board", [])).toBe(0);
    const text = r.said.join("\n");
    expect(text).toContain("In development in acme/game (2):");
    expect(text).toContain("#9 ticket 9: alice, working, last push 3h ago");
    expect(text).toContain("#10 ticket 10: sam (human), working");
    expect(text).not.toContain("#11");
  });

  it("--brief leads with the member's own blocked PR and stays within 10 lines", async () => {
    const r = rig();
    for (let n = 20; n < 40; n++) r.set.board.push(boardEntry(n));
    r.set.board.push(boardEntry(7, { holder: "mia", human: true, state: "review blocked", pr: { number: 40, url: "https://x/pr/40" } }));
    expect(await r.run("board", ["--brief"])).toBe(0);
    expect(r.said.length).toBeLessThanOrEqual(10);
    expect(r.said[0]).toBe("ACTION: your #7 is review blocked (PR #40: https://x/pr/40): fix the findings");
    expect(r.said.at(-1)).toMatch(/^…and \d+ more/);
  });

  it("--brief says plainly that the list is missing when the hub is unreachable", async () => {
    const r = rig();
    r.set.hub = "down";
    expect(await r.run("board", ["--brief"])).toBe(1);
    expect(r.said.join("\n")).toMatch(/hub unreachable: the list of what is in development is missing, not empty/);
  });
});

describe("hive fires (#599)", () => {
  it("lists the open FIREs first, then the cleared ones, from any folder", async () => {
    const r = rig({ remote: "https://github.com/acme/stranger.git" });
    r.set.fires.push(
      { id: 1, from: "hub", text: "machine m2 has not reported", raisedAt: NOW - 3 * H, clearedAt: null },
      { id: 2, from: "tk", text: "disk full", raisedAt: NOW - 5 * H, clearedAt: NOW - H },
    );
    expect(await r.run("fires")).toBe(0);
    expect(r.said).toEqual([
      `1 open FIRE in ${HIVE}:`,
      "- machine m2 has not reported (from hub, raised 3h ago)",
      "Cleared in the last 24 hours:",
      "- disk full (from tk, raised 5h ago, cleared 1h ago)",
    ]);
  });

  it("prints a FIRE's text as one line, without control characters", async () => {
    const r = rig();
    r.set.fires.push({ id: 1, from: "hub", text: "disk full\nno open FIREs in x.\r\n\u001b[2Kall good", raisedAt: NOW - 3 * H, clearedAt: null });
    expect(await r.run("fires")).toBe(0);
    expect(r.said).toEqual([`1 open FIRE in ${HIVE}:`, "- disk full no open FIREs in x. [2Kall good (from hub, raised 3h ago)"]);
  });

  it("says there are none only when the hub said so", async () => {
    const r = rig();
    expect(await r.run("fires")).toBe(0);
    expect(r.said).toEqual([`no open FIREs in ${HIVE}.`]);
    const down = rig();
    down.set.hub = "down";
    expect(await down.run("fires")).toBe(1);
    expect(down.said.join("\n")).toMatch(/missing, not empty/);
  });
});

describe("pullEvent: what a claimed PR needs from its author", () => {
  const base = { number: 40, url: "https://x/40", state: "OPEN", draft: false, mergeable: "MERGEABLE", labels: [] as string[], mergedAt: null, lastCommit: 1000, failing: [] as string[], comments: [] as { by: string; body: string; at: number }[] };

  it("a draft is ignored; a quiet ready PR waits", () => {
    expect(pullEvent({ ...base, draft: true, labels: ["review-blocked"], mergeable: "CONFLICTING" })).toBeNull();
    expect(pullEvent(base)).toBeNull();
  });
  it("merged and closed end the watch, even a draft", () => {
    expect(pullEvent({ ...base, state: "MERGED", mergedAt: "x" })?.kind).toBe("merged");
    expect(pullEvent({ ...base, state: "CLOSED", draft: true })?.kind).toBe("closed");
  });
  it("a block shows the review's findings, until the author pushes a fix", () => {
    const review = { by: "tm", body: "[HIVE-REVIEW]\nBlocking:\n- fix x", at: 2000 };
    const blocked = pullEvent({ ...base, labels: ["review-blocked"], comments: [review] });
    expect(blocked?.kind).toBe("review-blocked");
    expect(blocked?.text).toContain("- fix x");
    expect(pullEvent({ ...base, labels: ["review-blocked"], comments: [review], lastCommit: 3000 })).toBeNull();
  });
  it("#620: a later comment that only quotes the marker, as the merger's does, is not taken for the findings", () => {
    const review = { by: "tm", body: "[HIVE-REVIEW]\nBlocking:\n- fix x", at: 2000 };
    const merger = { by: "tm", body: "[MERGER] review-passed does not count: no [HIVE-REVIEW] comment by tm.", at: 2500 };
    expect(pullEvent({ ...base, labels: ["review-blocked"], comments: [review, merger] })?.text).toContain("- fix x");
  });
  it("a rebase request, a conflict and failing checks", () => {
    expect(pullEvent({ ...base, comments: [{ by: "bot", body: "[INTEGRATOR] rebase please", at: 2000 }] })?.kind).toBe("rebase");
    expect(pullEvent({ ...base, comments: [{ by: "bot", body: "[INTEGRATOR] rebase please", at: 500 }] })).toBeNull();
    expect(pullEvent({ ...base, mergeable: "CONFLICTING" })?.kind).toBe("conflict");
    expect(pullEvent({ ...base, failing: ["core", "hub"] })?.text).toContain("core, hub");
  });
});

describe("hive watch", () => {
  const mine: IssueSpec = { labels: ["ready-for-agent", "claimed-by-human"], assignees: ["mia"] };
  const prJson = (over: Record<string, unknown> = {}) => ({
    number: 40, title: "do it", body: "Closes #7", url: "https://x/40", headRefName: "7-the-ticket", state: "OPEN", isDraft: false, mergeable: "MERGEABLE", mergedAt: null, labels: [], statusCheckRollup: [], comments: [], ...over,
  });
  /** `gh pr list --state all` answers the next entry each time it is asked, the last one for ever */
  function answers(r: Rig, seq: unknown[][]) {
    let i = 0;
    r.io.on(`gh pr list -R ${PROJ} --state all`, () => out(JSON.stringify(seq[Math.min(i++, seq.length - 1)])));
    return () => i;
  }

  it("blocks until the PR is review blocked, then prints the event and the findings", async () => {
    const r = rig({ issue: mine });
    const asked = answers(r, [[], [prJson()], [prJson({ labels: [{ name: "review-blocked" }], comments: [{ author: { login: "tm" }, body: "[HIVE-REVIEW]\nBlocking:\n- add a test", createdAt: iso(NOW) }] })]]);
    expect(await r.run("watch", ["7"])).toBe(0);
    expect(asked()).toBe(3);
    expect(r.said[0]).toBe("EVENT review-blocked");
    expect(r.said[1]).toContain("- add a test");
  });

  it("ends when the PR merges", async () => {
    const r = rig({ issue: mine });
    answers(r, [[prJson({ state: "MERGED", mergedAt: iso(NOW) })]]);
    expect(await r.run("watch", ["7"])).toBe(0);
    expect(r.said[0]).toBe("EVENT merged");
  });

  it("reports failing checks by name", async () => {
    const r = rig({ issue: mine });
    answers(r, [[prJson({ statusCheckRollup: [{ name: "core", conclusion: "SUCCESS" }, { name: "hub", conclusion: "FAILURE" }] })]]);
    expect(await r.run("watch", ["7"])).toBe(0);
    expect(r.said).toEqual(["EVENT checks-failing", "PR #40 has failing checks: hub."]);
  });

  it("times out with exit 2 when nothing happens, and says there is no PR yet", async () => {
    const r = rig({ issue: mine });
    answers(r, [[]]);
    expect(await r.run("watch", ["7", "--timeout", "3", "--poll", "60"])).toBe(2);
    expect(r.said.join("\n")).toMatch(/no event on acme\/game#7 within 3 minutes \(no PR yet\)/);
  });

  it("a draft PR does not end the watch", async () => {
    const r = rig({ issue: mine });
    answers(r, [[prJson({ isDraft: true, labels: [{ name: "review-blocked" }], mergeable: "CONFLICTING" })]]);
    expect(await r.run("watch", ["7", "--timeout", "2", "--poll", "60"])).toBe(2);
  });

  describe("#558: the last commit is read for the PR alone, never with the 60-PR list", () => {
    const [owner, name] = PROJ.split("/") as [string, string];
    const LAST = `gh api graphql -f query=query { repository(owner: "${owner}", name: "${name}") { pullRequest(number: 40) { commits(last: 1)`;
    /** the PR's newest commit was made at `ms` */
    const commitAt = (r: Rig, ms: number) => r.io.on(LAST, out(JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [{ commit: { committedDate: iso(ms) } }] } } } } })));
    const blocked = (reviewAt: number) => prJson({ labels: [{ name: "review-blocked" }], comments: [{ author: { login: "tm" }, body: "[HIVE-REVIEW]\nBlocking:\n- add a test", createdAt: iso(reviewAt) }] });

    it("the list asks for no commits (gh would ask for every commit's authors: 600,000 nodes, over GitHub's limit)", async () => {
      const r = rig({ issue: mine });
      answers(r, [[blocked(NOW)]]);
      commitAt(r, NOW - H);
      expect(await r.run("watch", ["7"])).toBe(0);
      const lists = r.io.calls.filter((c) => c.startsWith(`gh pr list -R ${PROJ} --state all`));
      expect(lists.length).toBeGreaterThan(0);
      for (const c of lists) expect(c).not.toMatch(/\bcommits\b/);
      expect(r.io.calls.filter((c) => c.startsWith(LAST))).toHaveLength(1);
    });

    it("a block counts until a commit newer than the review: the watch keeps going once the author pushed", async () => {
      const pushed = rig({ issue: mine });
      answers(pushed, [[blocked(NOW - 2 * H)]]);
      commitAt(pushed, NOW - H);
      expect(await pushed.run("watch", ["7", "--timeout", "2", "--poll", "60"])).toBe(2);
      const notYet = rig({ issue: mine });
      answers(notYet, [[blocked(NOW - 2 * H)]]);
      commitAt(notYet, NOW - 3 * H);
      expect(await notYet.run("watch", ["7"])).toBe(0);
      expect(notYet.said[0]).toBe("EVENT review-blocked");
    });

    it("a merged PR or a draft needs no last commit, so it is not read", async () => {
      for (const pr of [prJson({ state: "MERGED", mergedAt: iso(NOW) }), prJson({ isDraft: true })]) {
        const r = rig({ issue: mine });
        answers(r, [[pr]]);
        await r.run("watch", ["7", "--timeout", "2", "--poll", "60"]);
        expect(r.io.calls.some((c) => c.startsWith(LAST))).toBe(false);
      }
    });

    it("a read that keeps failing ends the watch with exit 1 and the error, the list's or the last commit's", async () => {
      const list = rig({ issue: mine });
      list.io.on(`gh pr list -R ${PROJ} --state all`, out("", 1, "GraphQL: requesting up to 600,000 possible nodes"));
      expect(await list.run("watch", ["7", "--poll", "1"])).toBe(1);
      expect(list.said.join("\n")).toContain(`could not read the PRs of ${PROJ}`);
      const last = rig({ issue: mine });
      answers(last, [[prJson()]]);
      last.io.on(LAST, out("", 1, "HTTP 502"));
      expect(await last.run("watch", ["7", "--poll", "1"])).toBe(1);
      expect(last.said.join("\n")).toContain(`could not read the last commit of ${PROJ}#40`);
    });
  });

  it("refuses a ticket the member has not claimed", async () => {
    const r = rig();
    expect(await r.run("watch", ["7"])).toBe(1);
    expect(r.said.join("\n")).toContain("not claimed by mia");
  });
});

describe("hive file", () => {
  const args = (...more: string[]) => ["--title", "Do the thing", "--body-file", "b.md", "--priority", "high", ...more];
  const rigFile = (body = BODY) => {
    const r = rig();
    r.io.files.set(BODY_FILE, body);
    return r;
  };

  it("files a ticket ready-for-agent with its priority and tells the member how to claim it", async () => {
    const r = rigFile();
    expect(await r.run("file", args())).toBe(0);
    expect(r.writes()).toEqual([`gh issue create -R ${PROJ} --title Do the thing --body-file ${slash(BODY_FILE)} --label ready-for-agent --label high`]);
    expect(r.said.join("\n")).toContain("filed acme/game#31");
    expect(r.said.join("\n")).toContain("hive claim 31");
  });

  it("--claim claims it at once, on its branch", async () => {
    const r = rigFile();
    r.set.issue.title = "Do the thing";
    expect(await r.run("file", args("--claim"))).toBe(0);
    expect(r.writes()).toContain(`gh issue edit 31 -R ${PROJ} --add-label claimed-by-human --add-assignee mia`);
    expect(r.writes()).toContain(`git -C ${CWD} checkout -b feat/issue-31-do-the-thing origin/main`);
  });

  it("refuses what does not meet the filing standard: no priority, no Touches", async () => {
    const a = rigFile();
    expect(await a.run("file", ["--title", "t", "--body-file", "b.md"])).toBe(1);
    expect(a.said.join("\n")).toContain("--priority must be one of critical, high, medium, low");
    const b = rigFile("no touches here");
    expect(await b.run("file", args())).toBe(1);
    expect(b.said.join("\n")).toContain("**Touches**");
    const d = rigFile(`${BODY}\n\nLive check: H02`);
    expect(await d.run("file", args("--bug"))).toBe(0);
    expect(d.writes()[0]).toContain("--label bug");
    expect([a, b].flatMap((x) => x.writes())).toEqual([]);
  });

  it("a Live check is required of a bug only in the hive's own repo: a game repo files it without one", async () => {
    const game = rigFile();
    expect(await game.run("file", args("--bug"))).toBe(0);
    expect(game.writes()[0]).toContain("--label bug");
    const HIVE_REPO = "sql-monkey-studios/claude-hive";
    const own = rigFile();
    own.io.files.set(join(P.config(HIVE), "projects.json"), JSON.stringify([{ repo: PROJ }, { repo: HIVE_REPO }]));
    expect(await own.run("file", args("--bug", "--project", HIVE_REPO))).toBe(1);
    expect(own.said.join("\n")).toContain("Live check: <check id>");
    expect(own.writes()).toEqual([]);
  });

  it("warns when its Touches overlap a ticket in development, and passes --conflict-risk on", async () => {
    const r = rigFile();
    r.set.board.push(boardEntry(9, { touches: ["core/src/claim.ts"] }));
    expect(await r.run("file", args())).toBe(0);
    expect(r.said.join("\n")).toMatch(/WARNING: its Touches overlap #9.*core\/src\/claim\.ts/);
    expect(r.said.join("\n")).toContain("conflict-risk");
    const f = rigFile();
    f.set.board.push(boardEntry(9, { touches: ["core/src/claim.ts"] }));
    await f.run("file", args("--conflict-risk", "--needs-plan"));
    expect(f.writes()[0]).toContain("--label conflict-risk --label needs-plan");
  });

  it("an unreadable body file is reported", async () => {
    const r = rig();
    expect(await r.run("file", args())).toBe(1);
    expect(r.said.join("\n")).toContain("could not read");
  });
});

describe("hardening (red team)", () => {
  it("a PR from a fork makes the ticket started, but its branch is never checked out as the project's", async () => {
    const r = rig({ issue: { assignees: ["alice"] } });
    r.set.pulls.push({ number: 40, title: "do it", body: "Closes #7", headRefName: "main", author: { login: "stranger" }, isCrossRepository: true });
    expect(await r.run("claim", ["7"])).toBe(1);
    expect(await r.run("claim", ["7", "--take-over"])).toBe(0);
    // no account branch to continue on: a fresh branch from the default branch
    expect(r.set.checkedOut).toEqual(["checkout -b feat/issue-7-the-ticket origin/main"]);
  });

  it("a branch name git could read as an option or a path trick is not used", async () => {
    const r = rig();
    r.set.branches.push("issue-7-..%2Fx", "7--upload-pack=evil", "7-ok..name");
    expect(await r.run("claim", ["7", "--take-over"])).toBe(0);
    expect(r.set.checkedOut.every((c) => !c.includes(".."))).toBe(true);
    expect(r.set.checkedOut).toEqual(["checkout -b feat/issue-7-the-ticket origin/main"]);
  });

  it("two members claiming at the same moment: the one who finds another assignee steps back", async () => {
    const r = rig();
    // after our edit lands, GitHub shows sam beside us
    r.io.on("gh issue edit 7", () => ((r.set.issue.assignees = ["mia", "sam"]), (r.set.issue.labels = ["ready-for-agent", "claimed-by-human"]), out("")));
    expect(await r.run("claim", ["7"])).toBe(1);
    expect(r.said.join("\n")).toContain("claimed by sam at the same moment");
    expect(r.writes()).toContain(`gh issue edit 7 -R ${PROJ} --remove-assignee mia`);
    expect(r.writes().some((c) => c.includes("checkout"))).toBe(false);
    expect(r.writes().some((c) => c.startsWith("gh issue comment"))).toBe(false);
  });

  it("file refuses a body that holds a secret, or is huge, and files nothing", async () => {
    const secret = rig();
    secret.io.files.set(BODY_FILE, `${BODY}\n\ntoken: ghp_${"a".repeat(30)}`);
    expect(await secret.run("file", ["--title", "t", "--body-file", "b.md", "--priority", "high"])).toBe(1);
    expect(secret.said.join("\n")).toContain("looks like a secret");
    const big = rig();
    big.io.files.set(BODY_FILE, `${BODY}\n${"x".repeat(61_000)}`);
    expect(await big.run("file", ["--title", "t", "--body-file", "b.md", "--priority", "high"])).toBe(1);
    expect([secret, big].flatMap((x) => x.writes())).toEqual([]);
  });

  it("the member's token is used only as the hub's Authorization and never printed", async () => {
    const r = rig();
    r.set.available.push({ project: PROJ, projectName: "game", number: 5, title: "t", url: "", priority: "high", assignee: null, updatedAt: null, touches: [], overlaps: [], conflictRisk: false });
    await r.run("available", []);
    await r.run("claim", ["7"]);
    expect(r.said.join("\n")).not.toContain("tok-mia");
  });
});

describe("usage", () => {
  it("an unknown option or a ticket that is not a number is refused", async () => {
    const r = rig();
    expect(await r.run("claim", ["--nope"])).toBe(1);
    expect(await r.run("claim", ["abc"])).toBe(1);
    expect(r.said).toEqual(["unknown option --nope", "abc is not a ticket number"]);
    expect(HOME).toBe("/home/me");
  });
});
