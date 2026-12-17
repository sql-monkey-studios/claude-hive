// The hub's recorder for the settled decisions log (#565, TD4 and TD9): every answer given through HubStore.decide to a
// question becomes one confirmed entry in the config repo's decisions/<scope>.json, committed as the member. Driven through
// HubStore.decide with a fake GitHub for the project (issues, comments) and a fake config repo behind the real HiveGitHub.
// Synthetic fixtures only: acme/game and the hive scope.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HubDb } from "../src/server/db.js";
import type { Account, GhIssue, GitHub } from "../src/server/github.js";
import { HiveGitHub, Membership } from "../src/server/hives/github.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { HiveProtocol } from "../src/server/hives/protocol.js";
import { Recorder } from "../src/server/settled.js";
import { HubStore, type Decision } from "../src/server/store.js";
import {
  SETTLED_README_OLD, SETTLED_README_TEXT, MAX_SETTLED_BYTES, allEntries, parseSettledFile, record, serializeSettledFile, settledBytes,
  type EntryInput, type SettledFile,
} from "../src/shared/core/settled.js";

const HIVE = "acme/acme-hive";
const GAME_FILE = "decisions/acme__game.json";
const HIVE_FILE = "decisions/hive-wide.json";
const START = new Date("2026-12-10T09:00:00.000Z");

/** an in-memory config repo behind the contents API: files with blob shas, and the ways a PUT can go wrong */
class FakeConfigRepo {
  files = new Map<string, string>();
  shas = new Map<string, number>();
  commits: { path: string; message: string; author: { name: string; email: string } }[] = [];
  /** the next PUTs: a status to answer instead of committing, or null to let one through */
  failPuts: (number | null)[] = [];
  /** the next PUT lands and then answers 502 (the reply is lost) */
  loseReply = 0;
  /** someone else commits to this path just before the next PUT lands */
  raceOn: string | null = null;
  private n = 1;

  set(path: string, text: string) {
    this.files.set(path, text);
    this.shas.set(path, this.n++);
  }
  seed(path: string, file: SettledFile) {
    this.set(path, serializeSettledFile(file));
  }
  settled(path: string): SettledFile {
    const p = parseSettledFile(this.files.get(path) ?? "");
    if (!p.ok) throw new Error(`${path}: ${p.error}`);
    return p.value;
  }

  fetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = decodeURIComponent(new URL(String(input)).pathname);
    let m = /^\/repos\/acme\/acme-hive\/contents\/(.+)$/.exec(path);
    if (m) {
      const p = m[1]!;
      if ((init?.method ?? "GET") === "PUT") {
        const fail = this.failPuts.shift();
        if (fail) return new Response(JSON.stringify({ message: "nope" }), { status: fail });
        if (this.raceOn === p) {
          this.raceOn = null;
          this.set(p, this.files.get(p) ?? "{}");
        }
        const body = JSON.parse(String(init!.body)) as { message: string; content: string; sha?: string; author: { name: string; email: string } };
        const cur = this.shas.get(p);
        if ((cur !== undefined && body.sha !== String(cur)) || (cur === undefined && body.sha)) return new Response("{}", { status: 409 });
        this.set(p, Buffer.from(body.content, "base64").toString("utf8"));
        this.commits.push({ path: p, message: body.message, author: body.author });
        if (this.loseReply > 0) {
          this.loseReply--;
          return new Response("{}", { status: 502 });
        }
        return new Response(JSON.stringify({ content: { sha: String(this.shas.get(p)) } }), { status: 201 });
      }
      const text = this.files.get(p);
      if (text === undefined) return new Response("", { status: 404 });
      return Response.json({ content: Buffer.from(text, "utf8").toString("base64"), sha: String(this.shas.get(p)), encoding: "base64" });
    }
    m = /^\/users\/(.+)$/.exec(path);
    if (m) return Response.json({ login: m[1], id: 1000 + m[1]!.length });
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
}

const accounts: Account[] = ["tk", "ann"].map((handle, i) => ({ handle, displayName: handle, rank: i + 1 }));
const blockText = (q: string, o: { ctx?: string; rec?: string; options?: string[] } = {}) =>
  ["<!-- hive-decision -->", `**Question:** ${q}`, "**Context:**", o.ctx ?? "Some context.", "**Options:**", ...(o.options ?? ["Option A", "Option B"]).map((x) => `- ${x}`), `**Recommended:** ${o.rec ?? "Go with A."}`].join("\n");
const issueUrl = (n: number) => `https://github.com/acme/game/issues/${n}`;

let repo: FakeConfigRepo;
let clock: Date;
let issues: Map<number, GhIssue>;
let comments: Map<number, { body: string; user: { login: string }; created_at: string }[]>;
let posted: string[];
let store: HubStore;
let recorder: Recorder;
let live: LiveStore;
let stores: HubStore[] = [];
let dbs: HubDb[] = [];

const question = (n: number, body: string | null = "Which way?", labels = ["ready-for-human"]): GhIssue => ({
  number: n, title: `Title ${n}`, html_url: issueUrl(n), body, labels: labels.map((name) => ({ name })), assignees: [], user: { login: "tk" }, state: "open",
  created_at: "2026-12-09T08:00:00Z", updated_at: "2026-12-09T08:00:00Z",
});
/** a question whose newest block (by a member, an hour before the answer) is on a comment */
const ask = (n: number, q: string, o?: Parameters<typeof blockText>[1], by = "tk") => {
  issues.set(n, question(n));
  comments.set(n, [{ body: blockText(q, o), user: { login: by }, created_at: "2026-12-10T08:00:00Z" }]);
};

function build(opts: { recorderDb?: HubDb } = {}) {
  const db = new HubDb(":memory:");
  dbs.push(db);
  live = new LiveStore(db.raw);
  const github = new HiveGitHub("t", repo.fetch);
  const membership = new Membership(github);
  const protocol = new HiveProtocol({ hives: [HIVE], store: live, now: () => Date.now(), membership, decisions: { get: async () => ({ decisions: null, error: "none" }) } });
  const gh = {
    roster: async () => accounts, openIssues: async () => [...issues.values()], epics: async () => [], recentMerges: async () => [], file: async () => null,
    issue: async (_r: string, n: number) => issues.get(n) ?? null,
    issueComments: async (_r: string, n: number) => comments.get(n) ?? [],
    setLabels: async () => {},
    comment: async (_r: string, n: number, text: string) => void posted.push(`#${n} ${text}`),
    closeNotPlanned: async () => {},
  } as unknown as GitHub;
  store = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "game", name: "Game", repo: "acme/game", topicEnv: "T" }] }, db, github: gh, topics: {} });
  stores.push(store);
  recorder = new Recorder({
    db: (opts.recorderDb ?? db).raw,
    hive: HIVE,
    gh: github,
    membership,
    github: gh,
    repoOf: (project) => store.projects().find((p) => p.id === project)?.repo ?? null,
    members: () => new Set(accounts.map((a) => a.handle)),
    fire: { raise: (h, path, login, error) => protocol.writeFailed(h, path, login, error), clear: (h, path) => protocol.writeSucceeded(h, path) },
    now: () => new Date(clock),
    log: () => {},
  });
  store.onDecision((d) => recorder.onDecision(d));
}

beforeEach(async () => {
  repo = new FakeConfigRepo();
  clock = new Date(START);
  issues = new Map();
  comments = new Map();
  posted = [];
  build();
});
afterEach(() => {
  for (const s of stores) s.stop();
  stores = [];
  dbs = [];
});

/** answer through the store, as the panel and `hive decide` do, then let the recorder's own flush finish */
async function answer(login: string, n: number, verdict: "approve" | "deny", text: string | null = null, option: number | null = null) {
  await store.refreshGitHub("game", true);
  await store.decide(login, "game", n, verdict, text, option);
  await recorder.idle();
}
const entriesOf = (path = GAME_FILE) => repo.settled(path).entries;
const fires = () => live.openFires(HIVE).map((f) => f.key);
const seedEntry = (scope: string, over: Partial<EntryInput> = {}): SettledFile => {
  const f: SettledFile = { version: 1, scope, entries: [] };
  return record(f, { decidedOn: "2026-11-01", question: "What is the launch price for the game?", answer: "Five dollars.", decidedBy: ["tk"], via: "hub", sources: ["acme/game#1"], recordedBy: "tk", confirmedBy: "tk", ...over }, new Date("2026-11-01T10:00:00Z")).file;
};

describe("the recorder: every answer through the store becomes one confirmed entry", () => {
  it("records Yes, an option, the member's words and a decline, each once, as the member who gave it", async () => {
    ask(10, "Which port does the dev server use?", { rec: "Use 3000: it is free." });
    ask(11, "Which engine do we ship on?", { options: ["Engine one", "Engine two"] });
    ask(12, "What is the price?");
    ask(13, "Do we add a soundtrack?");
    ask(14, "Do we add a second map?");
    await answer("tk", 10, "approve");
    await answer("tk", 11, "approve", null, 1);
    await answer("tk", 12, "approve", "Five dollars,\nno discount.");
    await answer("tk", 13, "deny", "not this year");
    await answer("tk", 14, "deny");

    const e = entriesOf();
    expect(e.map((x) => [x.id, x.question, x.answer, x.tags ?? []])).toEqual([
      ["D1", "Which port does the dev server use?", "Use 3000: it is free.", ["accepted-recommendation"]],
      ["D2", "Which engine do we ship on?", "Engine two", []],
      ["D3", "What is the price?", "Five dollars,\nno discount.", []],
      ["D4", "Do we add a soundtrack?", "Declined: not this year", []],
      ["D5", "Do we add a second map?", "Declined, no reason given", []],
    ]);
    expect(e[0]).toMatchObject({
      decidedOn: "2026-12-10", recordedAt: "2026-12-10T09:00:00.000Z", decidedBy: ["tk"], via: "hub", sources: [issueUrl(10)], recordedBy: "tk", confirmedBy: "tk",
      supersedes: [], supersededBy: null, related: [], retracted: null, origin: "acme/game#10@2026-12-10T09:00:00.000Z",
    });
    expect(repo.commits.map((c) => c.message)).toEqual([10, 11, 12, 13, 14].map((n) => `hub: tk recorded the answer to acme/game#${n}`));
    expect(recorder.pending()).toEqual([]);
    expect(fires()).toEqual([]);
  });

  it("pairs the answer with the newest member block before it, whatever the panel's cache held", async () => {
    issues.set(20, question(20));
    comments.set(20, [{ body: blockText("Old question?"), user: { login: "tk" }, created_at: "2026-12-10T07:00:00Z" }]);
    await store.refreshGitHub("game", true);
    expect(store.state("game")!.decisions[0]!.block?.question).toBe("Old question?");
    // after the panel read: a newer member block, a stranger's block, and a member's block written after the answer
    comments.get(20)!.push(
      { body: blockText("New question?"), user: { login: "ann" }, created_at: "2026-12-10T08:00:00Z" },
      { body: blockText("Stranger question?"), user: { login: "mallory" }, created_at: "2026-12-10T08:30:00Z" },
      { body: blockText("After question?"), user: { login: "tk" }, created_at: "2026-12-10T10:00:00Z" },
    );
    await store.decide("tk", "game", 20, "approve", "Use X.");
    await recorder.idle();
    expect(entriesOf().map((x) => [x.question, x.answer])).toEqual([["New question?", "Use X."]]);
  });

  it("records a call item as via call, with the notes URL beside the issue", async () => {
    const body = [
      "Call notes: acme/notes#100",
      "Source: tommy in #dev-call, https://github.com/acme/notes/issues/100",
      "From the call:\n\n~~~text\n[01:05] tommy: The boss should roll damage at random.\n~~~",
      "A decision the triagemaster proposed from a recorded dev call. Answer it in the hive site's Decisions panel.",
      blockText("Should the boss roll damage at random?", { options: ["Yes, at random", "No, keep it fixed"], rec: "Yes, at random." }),
    ].join("\n\n");
    issues.set(30, { ...question(30, body, ["needs-triage"]), user: { login: "hub-bot" } });
    await answer("tk", 30, "approve", null, 1);
    expect(entriesOf()).toMatchObject([
      { question: "Should the boss roll damage at random?", answer: "No, keep it fixed", via: "call", sources: [issueUrl(30), "https://github.com/acme/notes/issues/100"], confirmedBy: "tk" },
    ]);
  });

  it("records nothing for a suggestion (a ticket approval)", async () => {
    issues.set(31, question(31, "Discord message: 123456789012\nSource: pat in #bugs\n\n\"The game crashes when I jump twice\"", ["needs-triage"]));
    await answer("tk", 31, "approve");
    expect(posted).toHaveLength(1);
    expect(recorder.pending()).toEqual([]);
    expect(repo.commits).toEqual([]);
  });

  it("never lets the recorder break the answer: a broken outbox still returns, and the next listener still runs", async () => {
    const closed = new HubDb(":memory:");
    closed.close();
    build({ recorderDb: closed });
    const later: Decision[] = [];
    store.onDecision((d) => later.push(d));
    ask(40, "Which way?");
    await store.refreshGitHub("game", true);
    await expect(store.decide("tk", "game", 40, "approve", "That way.")).resolves.toBeUndefined();
    expect(posted).toEqual(["#40 Decision (via site, tk): That way."]);
    expect(later.map((d) => d.item.number)).toEqual([40]);
    expect(repo.commits).toEqual([]);
  });
});

describe("prior decisions", () => {
  it("supersedes a cited entry only when it is current, in this scope and about the same question; otherwise it is related", async () => {
    repo.seed(GAME_FILE, seedEntry("acme/game"));
    ask(50, "Which port does the dev server use?", { ctx: "Prior decision: acme/game:D1" });
    await answer("tk", 50, "approve", "Port 3000.");
    ask(51, "What should the launch price be?", { ctx: "Prior decision: acme/game:D1" });
    await answer("tk", 51, "approve", "Six dollars.");
    const e = entriesOf();
    expect(e[1]).toMatchObject({ id: "D2", supersedes: [], related: ["acme/game:D1"] });
    expect(e[2]).toMatchObject({ id: "D3", supersedes: ["acme/game:D1"], related: [] });
    expect(e[0]!.supersededBy).toBe("acme/game:D3");
    expect(allEntries([repo.settled(GAME_FILE)]).filter((i) => i.status === "current").map((i) => i.ref)).toEqual(["acme/game:D2", "acme/game:D3"]);
  });

  it("takes the answer of an entry the member chose with `Same as <ref>`, and supersedes it", async () => {
    repo.seed(GAME_FILE, seedEntry("acme/game"));
    ask(52, "What do we charge at launch?");
    await answer("tk", 52, "approve", "Same as acme/game:D1");
    const e = entriesOf();
    expect(e[1]).toMatchObject({ id: "D2", question: "What do we charge at launch?", answer: "Five dollars.", supersedes: ["acme/game:D1"] });
    expect(e[0]!.supersededBy).toBe("acme/game:D2");
  });

  it("keeps the row until the second commit when the replaced entry is in another file", async () => {
    repo.seed(HIVE_FILE, seedEntry("hive", { question: "Do we answer players in English?", answer: "Yes, English only." }));
    ask(53, "Which languages do we support?");
    repo.failPuts = [null, 502];
    await answer("tk", 53, "approve", "Same as hive:D1");
    expect(entriesOf()).toMatchObject([{ id: "D1", answer: "Yes, English only.", supersedes: ["hive:D1"] }]);
    expect(repo.settled(HIVE_FILE).entries[0]!.supersededBy).toBeNull();
    expect(recorder.pending()).toMatchObject([{ phase: "link", dead: false }]);
    // between the two commits the old answer already reads as replaced
    expect(allEntries([repo.settled(GAME_FILE), repo.settled(HIVE_FILE)]).find((i) => i.ref === "hive:D1")).toMatchObject({ status: "superseded", replacedBy: "acme/game:D1" });

    await recorder.flush();
    expect(repo.settled(HIVE_FILE).entries[0]!.supersededBy).toBe("acme/game:D1");
    expect(recorder.pending()).toEqual([]);
    expect(entriesOf()).toHaveLength(1);
  });
});

describe("the write path never loses, doubles or jams an answer", () => {
  it("keeps the row when the commit fails, raises the FIRE only after 15 minutes, and clears it with the next good commit", async () => {
    ask(60, "Which way?");
    repo.failPuts = [502, 502];
    await answer("tk", 60, "approve", "That way.");
    expect(recorder.pending()).toMatchObject([{ phase: "record", tries: 1, dead: false }]);
    expect(fires()).toEqual([]);
    expect(repo.commits).toEqual([]);

    clock = new Date(START.getTime() + 14 * 60_000);
    repo.failPuts = [502];
    await recorder.flush();
    expect(fires()).toEqual([]);

    clock = new Date(START.getTime() + 16 * 60_000);
    repo.failPuts = [502];
    await recorder.flush();
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    expect(live.openFires(HIVE)[0]!.text).toMatch(/acme\/game#60/);

    await recorder.flush();
    expect(fires()).toEqual([]);
    expect(recorder.pending()).toEqual([]);
    expect(entriesOf()).toMatchObject([{ answer: "That way.", recordedAt: "2026-12-10T09:16:00.000Z" }]);
  });

  it("adds nothing when a commit landed but its reply was lost and the row is retried", async () => {
    ask(61, "Which way?");
    repo.loseReply = 1;
    await answer("tk", 61, "approve", "That way.");
    expect(recorder.pending()).toHaveLength(1);
    expect(entriesOf()).toHaveLength(1);
    await recorder.flush();
    expect(recorder.pending()).toEqual([]);
    expect(entriesOf()).toHaveLength(1);
    expect(repo.commits).toHaveLength(1);
  });

  it("lands once when someone else commits to the file between the read and the write", async () => {
    repo.seed(GAME_FILE, seedEntry("acme/game"));
    repo.raceOn = GAME_FILE;
    ask(62, "Which way?");
    await answer("tk", 62, "approve", "That way.");
    expect(entriesOf().map((x) => x.id)).toEqual(["D1", "D2"]);
    expect(entriesOf()[1]!.answer).toBe("That way.");
    expect(repo.commits).toHaveLength(1);
    expect(recorder.pending()).toEqual([]);
  });

  it("clips a 400-character question and a 2,500-character answer, and records them", async () => {
    const q = `${"What ".repeat(79)}now?`;
    expect(q.length).toBeGreaterThan(300);
    const long = "word ".repeat(500).trim();
    expect(long.length).toBeGreaterThan(2400);
    ask(63, q, { rec: long, options: [long] });
    ask(64, "Which way?", { options: [long] });
    await answer("tk", 63, "approve");
    await answer("tk", 64, "approve", null, 0);
    for (const e of entriesOf()) {
      expect(e.answer.length).toBeLessThanOrEqual(2000);
      expect(e.answer.endsWith(`… (full answer on ${issueUrl(e.id === "D1" ? 63 : 64)})`)).toBe(true);
    }
    const first = entriesOf()[0]!;
    expect(first.question.length).toBeLessThanOrEqual(300);
    expect(first.question.endsWith("…")).toBe(true);
    expect(first.question.startsWith("What What")).toBe(true);
    expect(recorder.pending()).toEqual([]);
  });

  it("marks a row the parser rejects dead, still lands the rows behind it, keeps the FIRE while it is dead, and tries it again on start", async () => {
    // a block citing 51 refs: more than an entry may relate (50), so the parser refuses this one row and no other
    const cited = Array.from({ length: 51 }, (_, i) => `acme/game:D${i + 1}`).join(", ");
    ask(65, "Which way?", { ctx: `Prior decision: ${cited}` });
    ask(66, "What is the price?");
    ask(67, "Do we add a soundtrack?");
    await answer("tk", 65, "approve", "That way.");
    expect(recorder.pending()).toMatchObject([{ dead: true, lastError: expect.stringMatching(/related must hold 0 to 50/) }]);
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    await answer("tk", 66, "approve", "The other way.");
    expect(entriesOf().map((e) => e.answer)).toEqual(["The other way."]);
    // a good commit does not clear the FIRE while a row is dead
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    await recorder.retryDead();
    expect(recorder.pending()).toMatchObject([{ dead: true, tries: 1 }]);
    await answer("tk", 67, "approve", "A third way.");
    expect(entriesOf()).toHaveLength(2);
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
  });

  it("makes two commits for two members' answers, each authored by its member", async () => {
    ask(68, "Which way?");
    ask(69, "Which other way?");
    await store.refreshGitHub("game", true);
    await store.decide("tk", "game", 68, "approve", "That way.");
    await store.decide("ann", "game", 69, "approve", "The other way.");
    await recorder.idle();
    await recorder.flush();
    expect(repo.commits).toEqual([
      { path: GAME_FILE, message: "hub: tk recorded the answer to acme/game#68", author: { name: "tk", email: "1002+tk@users.noreply.github.com" } },
      { path: GAME_FILE, message: "hub: ann recorded the answer to acme/game#69", author: { name: "ann", email: "1003+ann@users.noreply.github.com" } },
    ]);
    expect(entriesOf().map((e) => [e.decidedBy, e.recordedBy, e.confirmedBy])).toEqual([[["tk"], "tk", "tk"], [["ann"], "ann", "ann"]]);
  });

  it("refuses a write past the size limit with a FIRE at once, and every row for the file waits until the file is fixed", async () => {
    const big = seedEntry("acme/game");
    let file = big;
    const filler = "x".repeat(2000);
    while (settledBytes(file) < MAX_SETTLED_BYTES - 6000) file = { ...file, entries: [...file.entries, { ...big.entries[0]!, id: `D${file.entries.length + 1}`, answer: filler }] };
    while (settledBytes(file) < MAX_SETTLED_BYTES - 1500) file = { ...file, entries: [...file.entries, { ...big.entries[0]!, id: `D${file.entries.length + 1}`, answer: "y" }] };
    repo.seed(GAME_FILE, file);
    const before = repo.files.get(GAME_FILE);
    ask(70, "Which way?");
    ask(71, "Which other way?");
    const words = "a long answer ".repeat(125).trim();
    await store.refreshGitHub("game", true);
    await store.decide("tk", "game", 70, "approve", words);
    await store.decide("ann", "game", 71, "approve", words);
    await recorder.idle();
    expect(repo.files.get(GAME_FILE)).toBe(before);
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    expect(live.openFires(HIVE)[0]!.text).toMatch(/size limit/);
    expect(recorder.pending()).toMatchObject([{ dead: false }, { dead: false }]);

    repo.seed(GAME_FILE, seedEntry("acme/game"));
    await recorder.flush();
    expect(entriesOf().map((e) => e.answer)).toEqual(["Five dollars.", words, words]);
    expect(fires()).toEqual([]);
    expect(recorder.pending()).toEqual([]);
  });

  it("holds the rows for a file that no longer parses, with a FIRE at once, and lands them once it is fixed", async () => {
    repo.set(GAME_FILE, "{ not json");
    ask(72, "Which way?");
    await answer("tk", 72, "approve", "That way.");
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    expect(recorder.pending()).toMatchObject([{ dead: false }]);
    expect(repo.commits).toEqual([]);
    repo.set(GAME_FILE, serializeSettledFile({ version: 1, scope: "acme/game", entries: [] }));
    await recorder.flush();
    expect(entriesOf().map((e) => e.answer)).toEqual(["That way."]);
    expect(fires()).toEqual([]);
  });
});

describe("decisions/README.md (TD9)", () => {
  it("is replaced on the first commit when it is exactly the old seed, once, as the member", async () => {
    repo.set("decisions/README.md", SETTLED_README_OLD);
    ask(80, "Which way?");
    ask(81, "Which other way?");
    await answer("tk", 80, "approve", "That way.");
    await answer("ann", 81, "approve", "The other way.");
    expect(repo.files.get("decisions/README.md")).toBe(SETTLED_README_TEXT);
    expect(repo.commits.map((c) => [c.path, c.author.name])).toEqual([[GAME_FILE, "tk"], ["decisions/README.md", "tk"], [GAME_FILE, "ann"]]);
  });

  it("is left alone when it is anything else", async () => {
    repo.set("decisions/README.md", `${SETTLED_README_OLD}We also keep our grill notes here.\n`);
    ask(82, "Which way?");
    await answer("tk", 82, "approve", "That way.");
    expect(repo.files.get("decisions/README.md")).toBe(`${SETTLED_README_OLD}We also keep our grill notes here.\n`);
    expect(repo.commits.map((c) => c.path)).toEqual([GAME_FILE]);
  });
});
