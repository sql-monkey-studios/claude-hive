// The hub's recorder for the settled decisions log (#565, TD4 and TD9): every answer given through HubStore.decide to a
// question becomes one confirmed entry in the config repo's decisions/<scope>.json, committed as the member. Driven through
// HubStore.decide with a fake GitHub for the project (issues, comments) and a fake config repo behind the real HiveGitHub.
// Synthetic fixtures only: acme/game and the hive scope.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type StoreView, type VoiceView } from "../src/server/app.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { CallerAuth } from "../src/server/hives/caller.js";
import type { Parsed } from "../src/shared/core/protocol.js";
import { HubDb } from "../src/server/db.js";
import type { Account, GhIssue, GitHub } from "../src/server/github.js";
import { HiveGitHub, Membership } from "../src/server/hives/github.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { HiveProtocol } from "../src/server/hives/protocol.js";
import { QUIET_QUESTION } from "../src/server/quietclock.js";
import { newestDecision } from "../src/server/decision-block.js";
import { Recorder } from "../src/server/settled.js";
import { SETTLED_CACHE_MS, SettledReader, hiveWideHome, SettledSite } from "../src/server/settled-site.js";
import { signSession } from "../src/server/auth.js";
import { loadEnv } from "../src/server/config.js";
import type { SettledReply } from "../src/shared/types.js";
import { VERIFYING_QUESTION } from "../src/server/verifying.js";
import { decisionItems } from "../src/server/state.js";
import { HubStore, type Decision } from "../src/server/store.js";
import {
  SETTLED_README_OLD, SETTLED_README_TEXT, MAX_SETTLED_BYTES, HUB_RAISED_MARK, allEntries, currentEntries, parseSettledFile, record, search, serializeSettledFile, settledBytes,
  type EntryInput, type SettledFile, type SettledItem,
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
  /** the next GETs of a file or folder answer 500 */
  failGets = 0;
  /** the next PUT lands and then answers 502 (the reply is lost) */
  loseReply = 0;
  /** someone else commits to this path just before the next PUT lands */
  raceOn: string | null = null;
  /** how many PUTs of `raceOn` find someone else's commit first (a second one is what makes the writer give up) */
  races = 1;
  /** the contents-API paths read with GET, in order (a directory listing is the folder's path) */
  reads: string[] = [];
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
          if (--this.races <= 0) this.raceOn = null;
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
      if (this.failGets > 0) {
        this.failGets--;
        return new Response("{}", { status: 500 });
      }
      this.reads.push(p);
      const text = this.files.get(p);
      if (text === undefined) {
        // a folder: the files directly under it
        const names = [...this.files.keys()].filter((k) => k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes("/")).map((k) => k.slice(p.length + 1));
        if (names.length) return Response.json(names.map((name) => ({ type: "file", name })));
        return new Response("", { status: 404 });
      }
      if (String((init?.headers as Record<string, string> | undefined)?.Accept).includes("raw")) return new Response(text);
      return Response.json({ content: Buffer.from(text, "utf8").toString("base64"), sha: String(this.shas.get(p)), encoding: "base64" });
    }
    if (path === "/user") return Response.json({ login: "tkneeland" });
    m = /^\/users\/(.+)$/.exec(path);
    if (m) return Response.json({ login: m[1], id: 1000 + m[1]!.length });
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
}

const accounts: Account[] = ["tk", "ann", "tkneeland"].map((handle, i) => ({ handle, displayName: handle, rank: i + 1 }));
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
let site: SettledSite | undefined;
let live: LiveStore;
let protocol: HiveProtocol;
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

function build(opts: { recorderDb?: HubDb; settled?: () => SettledItem[]; log?: (line: string) => void } = {}) {
  const db = new HubDb(":memory:");
  dbs.push(db);
  live = new LiveStore(db.raw);
  const github = new HiveGitHub("t", repo.fetch);
  const membership = new Membership(github);
  protocol = new HiveProtocol({ hives: [HIVE], store: live, now: () => Date.now(), membership, decisions: { get: async () => ({ decisions: null, error: "none" }) } });
  const gh = {
    roster: async () => accounts, openIssues: async () => [...issues.values()], epics: async () => [], recentMerges: async () => [], file: async () => null,
    issue: async (_r: string, n: number) => issues.get(n) ?? null,
    issueComments: async (_r: string, n: number) => comments.get(n) ?? [],
    setLabels: async () => {},
    comment: async (_r: string, n: number, text: string) => void posted.push(`#${n} ${text}`),
    closeNotPlanned: async () => {},
  } as unknown as GitHub;
  store = new HubStore({ config: { hiveName: "h", studioName: "s", projects: [{ id: "game", name: "Game", repo: "acme/game", topicEnv: "T" }] }, db, github: gh, topics: {}, ...(opts.settled ? { settled: opts.settled } : {}), ...(opts.log ? { log: opts.log } : {}) });
  stores.push(store);
  recorder = new Recorder({
    db: (opts.recorderDb ?? db).raw,
    hive: HIVE,
    gh: github,
    membership,
    github: gh,
    hubLogin: () => github.login(),
    repoOf: (project) => store.projects().find((p) => p.id === project)?.repo ?? null,
    members: () => new Set(accounts.map((a) => a.handle)),
    fire: { raise: (h, path, login, error) => protocol.writeFailed(h, path, login, error), clear: (h, path) => protocol.writeSucceeded(h, path) },
    written: () => site?.invalidate(),
    now: () => new Date(clock),
    log: () => {},
  });
  store.onDecision((d) => recorder.onDecision(d));
}

beforeEach(async () => {
  site = undefined;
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

  it("tags an answer given without a prompt as `unprompted` (#642), beside any tag it already has", async () => {
    ask(15, "Which port does the dev server use?");
    ask(16, "What is the price?", { rec: "Five dollars." });
    await store.refreshGitHub("game", true);
    await store.decide("tk", "game", 15, "approve", "Port 3000.", null, null, true);
    await store.decide("tk", "game", 16, "approve", null, null, null, true);
    await recorder.idle();
    expect(entriesOf().map((x) => [x.answer, x.tags])).toEqual([
      ["Port 3000.", ["unprompted"]],
      ["Five dollars.", ["accepted-recommendation", "unprompted"]],
    ]);
  });

  it("records through an outbox made before the unprompted column (#642)", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "hub-outbox-")), "hub.db");
    const made = new HubDb(path);
    made.raw.exec("ALTER TABLE settled_outbox DROP COLUMN unprompted");
    made.close();
    const old = new HubDb(path);
    build({ recorderDb: old });
    ask(17, "Which way?");
    await store.refreshGitHub("game", true);
    await store.decide("tk", "game", 17, "approve", "That way.", null, null, true);
    await recorder.idle();
    expect(entriesOf().map((x) => [x.answer, x.tags])).toEqual([["That way.", ["unprompted"]]]);
    old.close();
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
});

/** a file where D1 was replaced by a confirmed D2 (both about the launch price), so only D2 is current */
const replacedChain = (scope: string): SettledFile => {
  const f = seedEntry(scope);
  return record(f, { decidedOn: "2026-11-20", question: "What is the launch price for the game?", answer: "Six dollars.", decidedBy: ["ann"], via: "hub", sources: ["acme/game#2"], recordedBy: "ann", confirmedBy: "ann", supersedes: [`${scope}:D1`] }, new Date("2026-11-20T10:00:00Z")).file;
};
const currentRefs = (...paths: string[]) => currentEntries(paths.map((p) => repo.settled(p))).map((i) => i.ref);

describe("`Same as <ref>` from the panel's button (B2, F2)", () => {
  it("takes a current other-scope entry's answer as a confirmed entry with the ref in related, and leaves that entry current", async () => {
    repo.seed(HIVE_FILE, seedEntry("hive", { question: "Do we answer players in English?", answer: "Yes, English only." }));
    const before = repo.files.get(HIVE_FILE);
    ask(53, "Which languages do we support?");
    await answer("tk", 53, "approve", "Same as hive:D1");
    expect(entriesOf()).toMatchObject([{ id: "D1", answer: "Yes, English only.", supersedes: [], related: ["hive:D1"], confirmedBy: "tk", recordedBy: "tk" }]);
    expect(entriesOf()[0]!.tags ?? []).toEqual([]);
    expect(repo.files.get(HIVE_FILE)).toBe(before);
    expect(currentRefs(GAME_FILE, HIVE_FILE)).toEqual(["acme/game:D1", "hive:D1"]);
    expect(repo.commits.map((c) => c.path)).toEqual([GAME_FILE]);
    expect(recorder.pending()).toEqual([]);
  });

  it("records a not-current same-scope ref unconfirmed with same-as-not-current, so the newer confirmed answer still ranks first", async () => {
    repo.seed(GAME_FILE, replacedChain("acme/game"));
    ask(54, "What is the launch price for the game?");
    await answer("ann", 54, "approve", "Same as acme/game:D1");
    expect(entriesOf()[2]).toMatchObject({
      id: "D3", answer: "Five dollars.", supersedes: [], related: ["acme/game:D1"], tags: ["same-as-not-current"], confirmedBy: null, recordedBy: "ann", decidedBy: ["ann"],
    });
    const hits = search(currentEntries([repo.settled(GAME_FILE)]), ["launch", "price"]);
    expect(hits.hits.map((h) => h.ref)).toEqual(["acme/game:D2", "acme/game:D3"]);
    expect(hits.groups).toEqual([{ lead: "acme/game:D2", also: [{ ref: "acme/game:D3", kind: "unconfirmed" }] }]);
    expect(currentRefs(GAME_FILE)).toEqual(["acme/game:D2", "acme/game:D3"]);
  });

  it("records a not-current ref in another scope unconfirmed too, and does not displace the confirmed current entry there", async () => {
    repo.seed(HIVE_FILE, replacedChain("hive"));
    const before = repo.files.get(HIVE_FILE);
    ask(55, "What is the launch price for the game?");
    await answer("tk", 55, "approve", "Same as hive:D1");
    expect(entriesOf()).toMatchObject([{ id: "D1", answer: "Five dollars.", supersedes: [], related: ["hive:D1"], tags: ["same-as-not-current"], confirmedBy: null, recordedBy: "tk" }]);
    expect(repo.files.get(HIVE_FILE)).toBe(before);
    expect(currentRefs(HIVE_FILE)).toEqual(["hive:D2"]);
    expect(repo.settled(HIVE_FILE).entries[1]!.confirmedBy).toBe("ann");
  });

  it("records the literal words, confirmed, when the ref names nothing", async () => {
    repo.seed(GAME_FILE, seedEntry("acme/game"));
    ask(56, "What do we charge at launch?");
    await answer("tk", 56, "approve", "Same as acme/game:D9");
    expect(entriesOf()[1]).toMatchObject({ id: "D2", answer: "Same as acme/game:D9", supersedes: [], related: [], confirmedBy: "tk" });
    expect(entriesOf()[1]!.tags ?? []).toEqual([]);
    expect(entriesOf()[0]!.supersededBy).toBeNull();
  });

  it("does not resolve a `Same as <ref>` option of the block the member picked: strict similarity decides, and the answer is the option as written", async () => {
    repo.seed(GAME_FILE, seedEntry("acme/game"));
    ask(57, "Which port does the dev server use?", { options: ["Same as acme/game:D1", "Port 3000"] });
    ask(58, "What launch price do we set for the game?", { options: ["Same as acme/game:D1", "Six dollars"] });
    await answer("tk", 57, "approve", null, 0);
    expect(entriesOf()[1]).toMatchObject({ id: "D2", answer: "Same as acme/game:D1", supersedes: [], related: ["acme/game:D1"], confirmedBy: "tk" });
    expect(entriesOf()[1]!.tags ?? []).toEqual([]);
    expect(entriesOf()[0]!.supersededBy).toBeNull();
    await answer("tk", 58, "approve", null, 0);
    expect(entriesOf()[2]).toMatchObject({ id: "D3", answer: "Same as acme/game:D1", supersedes: ["acme/game:D1"], related: [] });
    expect(entriesOf()[0]!.supersededBy).toBe("acme/game:D3");
  });
});

describe("the same question answered again", () => {
  const Q = "Should the hive build this now?";
  it("replaces every current answer on the same ticket, whatever the owner's name, and leaves the same words on another ticket", async () => {
    const [e] = seedEntry("acme/game").entries;
    const at = (id: string, url: string) => ({ ...e!, id, question: Q, sources: [url], confirmedBy: null });
    repo.seed(GAME_FILE, { version: 1, scope: "acme/game", entries: [
      at("D1", issueUrl(59)), at("D2", "https://github.com/old-owner/game/issues/59#issuecomment-1"), at("D3", issueUrl(60)),
    ] });
    ask(59, Q);
    await answer("tk", 59, "approve", "Yes, wave 1 only.");
    expect(entriesOf()[3]!.supersedes).toEqual(["acme/game:D1", "acme/game:D2"]);
    expect(currentRefs(GAME_FILE)).toEqual(["acme/game:D3", "acme/game:D4"]);
  });

  it("records an answer that lands late as already replaced by the newer one, which stays current", async () => {
    // the older answer waits (its commit fails) while a newer one on the same ticket lands
    repo.seed(GAME_FILE, { version: 1, scope: "acme/game", entries: [] });
    ask(59, Q);
    repo.failPuts = [502];
    await answer("tk", 59, "approve", "Yes.");
    expect(recorder.pending()).toHaveLength(1);
    const [e] = seedEntry("acme/game").entries;
    const at = (id: string, time: string) => ({ ...e!, id, question: Q, answer: `At ${time}`, sources: [issueUrl(59)], decidedOn: "2026-12-10", origin: `acme/game#59@2026-12-10T${time}:00.000Z` });
    repo.seed(GAME_FILE, { version: 1, scope: "acme/game", entries: [at("D1", "08:30"), at("D2", "09:05")] });
    clock = new Date(START.getTime() + 10 * 60_000);
    await recorder.flush();
    expect(recorder.pending()).toEqual([]);
    expect(entriesOf()[2]).toMatchObject({ answer: "Yes.", supersedes: ["acme/game:D1"], supersededBy: "acme/game:D2" });
    expect(currentRefs(GAME_FILE)).toEqual(["acme/game:D2"]);
  });
});

describe("`Prior decision:` in a block (B2)", () => {
  it.each([
    ["a plain line", "Prior decision: acme/game:D1"],
    ["a bullet with bold", "- **Prior decision:** acme/game:D1."],
    ["backticks", "Prior decision: `acme/game:D1`, see the launch thread"],
  ])("supersedes a current same-scope entry about the same question (%s)", async (_name, line) => {
    repo.seed(GAME_FILE, seedEntry("acme/game"));
    ask(59, "What launch price do we set for the game?", { ctx: line });
    await answer("tk", 59, "approve", "Six dollars.");
    expect(entriesOf()[1]).toMatchObject({ supersedes: ["acme/game:D1"], related: [] });
    expect(entriesOf()[0]!.supersededBy).toBe("acme/game:D2");
  });

  it("leaves another scope's current entry current and records the ref in related, however alike the question", async () => {
    repo.seed(HIVE_FILE, seedEntry("hive"));
    const before = repo.files.get(HIVE_FILE);
    ask(91, "What launch price do we set for the game?", { ctx: "Prior decision: hive:D1" });
    await answer("tk", 91, "approve", "Six dollars.");
    expect(entriesOf()).toMatchObject([{ supersedes: [], related: ["hive:D1"] }]);
    expect(repo.files.get(HIVE_FILE)).toBe(before);
    expect(recorder.pending()).toEqual([]);
  });

  it("records a not-current cited entry in related and leaves the chain as it was", async () => {
    repo.seed(GAME_FILE, replacedChain("acme/game"));
    ask(92, "What launch price do we set for the game?", { ctx: "Prior decision: acme/game:D1" });
    await answer("tk", 92, "approve", "Seven dollars.");
    expect(entriesOf()[2]).toMatchObject({ id: "D3", supersedes: [], related: ["acme/game:D1"], confirmedBy: "tk" });
    expect(entriesOf()[0]!.supersededBy).toBe("acme/game:D2");
  });
});

describe("what the recorder skips (W2, F1): by what a block is, never by who posted it", () => {
  // the blocks posted before the marker existed named the ticket by number; the marked ones name it by title (#595)
  const quiet = (marker: boolean) => blockWith(marker ? QUIET_QUESTION("mia", "Keep the loot") : "mia, are you still working on #12?", marker, ["Keep it: I am still working on it", "Release it: let the hive take it back"], "Keep it if you are still on it.");
  const verifying = (marker: boolean) => blockWith(marker ? VERIFYING_QUESTION("Keep the loot") : "Is #9 done: can it be closed, or what work is left?", marker, ["Close it: the fix works", "Keep it open and say what is left"], "Close it if you have seen the fix working.");
  /** a hub-raised block as quietclock.ts and verifying.ts post it: the marker line (or, as posted before it existed, none) under the decision marker */
  function blockWith(q: string, marker: boolean, options: string[], rec: string): string {
    const text = blockText(q, { options, rec });
    return marker ? text.replace("<!-- hive-decision -->\n", `<!-- hive-decision -->\n${HUB_RAISED_MARK}\n`) : text;
  }

  it.each([
    ["the quiet clock's block with the marker", quiet(true)],
    ["the quiet clock's block as posted before the marker", quiet(false)],
    ["the verifying escalation with the marker", verifying(true)],
    ["the verifying escalation as posted before the marker", verifying(false)],
  ])("records nothing for %s, whoever posted it", async (_name, body) => {
    for (const [i, by] of ["tkneeland", "tk"].entries()) {
      const n = 100 + i;
      issues.set(n, question(n));
      comments.set(n, [{ body, user: { login: by }, created_at: "2026-12-10T08:00:00Z" }]);
      await answer("ann", n, "approve", null, 0);
    }
    expect(repo.commits).toEqual([]);
    expect(recorder.pending()).toEqual([]);
    expect(fires()).toEqual([]);
  });

  it("records nothing for an `Approve? ...` ticket", async () => {
    issues.set(102, { ...question(102), title: "Approve? Ship the launch trailer" });
    comments.set(102, [{ body: blockText("Ship the launch trailer?"), user: { login: "tk" }, created_at: "2026-12-10T08:00:00Z" }]);
    await answer("tk", 102, "approve");
    expect(repo.commits).toEqual([]);
    expect(recorder.pending()).toEqual([]);
  });

  it("records a normal question block posted as a comment by the hub's own login", async () => {
    ask(103, "What should the launch price be?", { rec: "Five dollars." }, "tkneeland");
    await answer("tk", 103, "approve", "Six dollars, and the demo stays free.");
    expect(entriesOf()).toMatchObject([{ question: "What should the launch price be?", answer: "Six dollars, and the demo stays free.", confirmedBy: "tk", recordedBy: "tk" }]);
  });

  it("records a block whose question merely mentions the quiet clock's words, or whose Context quotes the marker", async () => {
    ask(104, "Should we nag claimants who are you still working on style reminders?");
    ask(105, "Which way?", { ctx: `The hub puts this line under the marker:\n${HUB_RAISED_MARK}` });
    await answer("tk", 104, "approve", "No.");
    await answer("tk", 105, "approve", "That way.");
    expect(entriesOf().map((e) => e.answer)).toEqual(["No.", "That way."]);
  });

  it("gives the hub's login to a caller that needs it (GET /user), and uses it for nothing else", async () => {
    await expect(recorder.hubLogin()).resolves.toEqual({ ok: true, value: "tkneeland" });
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

  it("keeps the FIRE while an overdue row for the file waits, whatever else lands, and clears it when the last one lands (W4)", async () => {
    ask(93, "Which way?");
    ask(94, "Which other way?");
    repo.failPuts = [502];
    await answer("tk", 93, "approve", "That way.");
    clock = new Date(START.getTime() + 16 * 60_000);
    // the next flush: the old row fails again and is overdue, the newer one lands
    repo.failPuts = [502];
    await answer("ann", 94, "approve", "The other way.");
    expect(entriesOf().map((e) => e.answer)).toEqual(["The other way."]);
    expect(recorder.pending()).toMatchObject([{ dead: false, tries: 2 }]);
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    // a commit to the file by someone else (the token route) does not clear it either
    recorder.settledCommitted(GAME_FILE);
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    await recorder.flush();
    expect(entriesOf().map((e) => e.answer)).toEqual(["The other way.", "That way."]);
    expect(fires()).toEqual([]);
  });

  it("keeps the FIRE after a token-route commit while a row is dead (W4)", async () => {
    const cited = Array.from({ length: 51 }, (_, i) => `acme/game:D${i + 1}`).join(", ");
    ask(95, "Which way?", { ctx: `Prior decision: ${cited}` });
    await answer("tk", 95, "approve", "That way.");
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    recorder.settledCommitted(GAME_FILE);
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    // another file's commit is no business of this file's FIRE
    recorder.settledCommitted(HIVE_FILE);
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
  });

  it("clears the FIRE of a file at a token-route commit when nothing dead or overdue waits on it (W4)", async () => {
    repo.set(GAME_FILE, "{ not json");
    ask(96, "Which way?");
    await answer("tk", 96, "approve", "That way.");
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    // someone repairs the file with a commit of their own, and the route tells the recorder
    repo.set(GAME_FILE, serializeSettledFile({ version: 1, scope: "acme/game", entries: [] }));
    recorder.settledCommitted(GAME_FILE);
    expect(fires()).toEqual([]);
    expect(recorder.pending()).toMatchObject([{ dead: false }]);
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

// ---- the token route (TD5): everything that is not an answer through the store reaches the log here, always unconfirmed ----

const config: HubConfig = { hiveName: "the hive", studioName: "S", projects: [], hives: [HIVE] };
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true, voiceToken: null,
};
const ROUTE = `/hives/${HIVE}/settled`;
const asAnn = { Authorization: "GitHub tok-ann" };
const send = (body: unknown, headers: Record<string, string> = asAnn) => ({
  method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body),
});
/** a request entry as `hive settled add` sends it: no recordedBy, confirmedBy, recordedAt, id or origin */
const item = (over: Record<string, unknown> = {}) => ({
  decidedOn: "2026-12-01", question: "What is the launch price for the game?", answer: "Five dollars.", decidedBy: ["tk"], via: "issue",
  sources: ["acme/game#7"], scope: "acme/game", ...over,
});
const isoNow = () => new Date(clock).toISOString();

function routeApp(opts: { members?: string[] } = {}) {
  const members = new Set(opts.members ?? ["ann", "tk"]);
  const hiveCaller = new CallerAuth({
    verify: async (t) => (t === "bad" ? null : t.replace(/^tok-/, "")),
    isMember: async (login): Promise<Parsed<boolean>> => ({ ok: true, value: members.has(login) }),
  });
  const view = { allowedHandles: () => new Set<string>(), projects: () => store.projects() } as unknown as StoreView;
  return createApp({ config, env, store: view, voice: {} as VoiceView, siteHive: HIVE, hives: { membership: { isMember: async () => ({ ok: true, value: true }) } }, hiveCaller, settled: recorder });
}
async function importAs(app: ReturnType<typeof createApp>, body: unknown, headers?: Record<string, string>) {
  const r = await app.request(ROUTE, send(body, headers));
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}
const commitsTo = (path: string) => repo.commits.filter((c) => c.path === path);

describe("the token route: who may call it", () => {
  it("answers 401 without a good token, 403 to a non-member and 404 for another hive, for the import and for the info", async () => {
    const app = routeApp();
    for (const path of [ROUTE, `${ROUTE}/info`]) {
      const init = (h?: Record<string, string>) => (path === ROUTE ? send({ entries: [item()] }, h ?? {}) : { headers: h ?? {} });
      expect((await app.request(path, init())).status).toBe(401);
      expect((await app.request(path, init({ Authorization: "GitHub bad" }))).status).toBe(401);
      expect((await app.request(path, init({ Authorization: "GitHub tok-mallory" }))).status).toBe(403);
    }
    const other = await app.request(`/hives/other/hive/settled`, send({ entries: [item()] }));
    expect(other.status).toBe(404);
    expect(repo.commits).toEqual([]);
  });

  it("GET settled/info answers the login of the hub's GitHub token", async () => {
    const r = await routeApp().request(`${ROUTE}/info`, { headers: asAnn });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ hubLogin: "tkneeland" });
  });
});

describe("the token route: what it writes", () => {
  it("records one unconfirmed entry as the caller, whatever the body says about who recorded or confirmed it", async () => {
    const r = await importAs(routeApp(), {
      entries: [item({ decidedBy: ["ann", "tk"], recordedBy: "tk", confirmedBy: "tk", recordedAt: "2020-01-01T00:00:00Z", id: "D99", origin: "acme/game#7@x", sources: [issueUrl(7)] })],
    });
    expect(r.status).toBe(200);
    expect(r.json.refs).toEqual(["acme/game:D1"]);
    expect(r.json.skipped).toEqual([]);
    expect(typeof r.json.batch).toBe("string");
    expect(entriesOf()[0]).toMatchObject({
      id: "D1", question: "What is the launch price for the game?", answer: "Five dollars.", decidedBy: ["ann", "tk"], via: "issue", sources: [issueUrl(7)],
      recordedBy: "ann", confirmedBy: null, recordedAt: isoNow(), supersedes: [], supersededBy: null, batch: r.json.batch,
    });
    expect(entriesOf()[0]!.origin).toBeUndefined();
    expect(commitsTo(GAME_FILE).map((c) => [c.message, c.author.name])).toEqual([["hub: ann recorded 1 settled decision(s)", "ann"]]);
  });

  it("is unconfirmed even when the caller is the decider and the source is a comment by the hub's own login", async () => {
    const r = await importAs(routeApp(), { entries: [item({ decidedBy: ["ann"], sources: [`${issueUrl(7)}#issuecomment-5`], confirmedBy: "ann" })] });
    expect(r.status).toBe(200);
    expect(entriesOf()[0]).toMatchObject({ recordedBy: "ann", confirmedBy: null });
  });

  it("writes a hive-scope entry to hive-wide.json and a project's under the listed spelling, however the caller spells it", async () => {
    const r = await importAs(routeApp(), {
      entries: [item({ scope: "hive", answer: "Hive-wide answer.", sources: ["https://example.com/doc"] }), item({ scope: "oldco/Game", question: "Which engine do we ship on?", answer: "Engine one.", sources: ["acme/game#8"] })],
    });
    expect(r.status).toBe(200);
    expect(r.json.refs).toEqual(["hive:D1", "acme/game:D1"]);
    expect(repo.settled(HIVE_FILE).scope).toBe("hive");
    expect(repo.settled(GAME_FILE).scope).toBe("acme/game");
    expect(repo.commits.map((c) => c.path).sort()).toEqual([GAME_FILE, HIVE_FILE]);
  });

  it("scrubs the question and the answer", async () => {
    await importAs(routeApp(), { entries: [item({ question: "What is the tax id 12-3456789 for the game?", answer: "Use ghp_abcdefghijklmnopqrstuvwxyz0123456789 to log in." })] });
    const e = entriesOf()[0]!;
    expect(e.question).not.toContain("12-3456789");
    expect(e.answer).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("scrubs a token in a tag, in a source URL's query string and in a backfill entry's decidedBy, and still lands the entry", async () => {
    const tok = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const r = await importAs(routeApp(), {
      entries: [item({ via: "backfill", decidedBy: [`owner:${tok}`], tags: ["pricing", `token=${tok}`], sources: [`https://example.com/doc?access_token=${tok}&x=1`, "acme/game#7"] })],
    });
    expect(r.status).toBe(200);
    const e = entriesOf()[0]!;
    expect(e.decidedBy).toEqual(["owner:[redacted]"]);
    expect(e.tags).toEqual(["pricing", "token=[redacted]"]);
    expect(e.sources).toEqual(["https://example.com/doc?access_token=[redacted]&x=1", "acme/game#7"]);
    expect(JSON.stringify(repo.settled(GAME_FILE))).not.toContain(tok);
  });

  it("commits a clean entry's tags, sources and decidedBy unchanged", async () => {
    await importAs(routeApp(), { entries: [item({ via: "backfill", decidedBy: ["owner"], tags: ["pricing", "launch"], sources: ["https://example.com/doc?page=2"] })] });
    expect(entriesOf()[0]).toMatchObject({ decidedBy: ["owner"], tags: ["pricing", "launch"], sources: ["https://example.com/doc?page=2"] });
  });

  it("ends the file's FIRE after its commit (W4)", async () => {
    await protocol.writeFailed(HIVE, GAME_FILE, "tk", "earlier failure");
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    await importAs(routeApp(), { entries: [item()] });
    expect(fires()).toEqual([]);
  });

  it("skips an answer already there, lists it, and writes nothing on a re-run", async () => {
    const app = routeApp();
    const first = await importAs(app, { entries: [item()] });
    const again = await importAs(app, { entries: [item()] });
    expect(again.status).toBe(200);
    expect(again.json.refs).toEqual([]);
    expect(again.json.skipped).toEqual([{ entry: 1, ref: first.json.refs[0] }]);
    expect(commitsTo(GAME_FILE)).toHaveLength(1);
    expect(entriesOf()).toHaveLength(1);
  });

  it("says a ref it hands back is not current, and records going back to that answer when it is given now (#588)", async () => {
    const app = routeApp();
    await importAs(app, { entries: [item({ answer: "Five.", decidedOn: "2026-12-01" })] });
    await importAs(app, { entries: [item({ answer: "Six.", decidedOn: "2026-12-02" })] });
    const again = await importAs(app, { entries: [item({ answer: "Five.", decidedOn: "2026-12-03" })] });
    expect(again.json.skipped).toEqual([{ entry: 1, ref: "acme/game:D1" }]);
    expect(again.json.notes).toEqual(["entry 1: acme/game:D1 is not current (superseded by acme/game:D2)"]);
    expect(entriesOf()).toHaveLength(2);
    const back = await importAs(app, { entries: [item({ answer: "Five.", decidedOn: "2026-12-03", answeredNow: true })] });
    expect(back.json.refs).toEqual(["acme/game:D3"]);
    expect(back.json.notes).toBeUndefined();
  });

  it("keeps two different questions answered the same from one file URL, and skips the same question twice (W7)", async () => {
    const url = "https://example.com/notes.md#L10";
    const r = await importAs(routeApp(), {
      entries: [
        item({ question: "Which port does the dev server use?", answer: "Use 3000.", sources: [url] }),
        item({ question: "Which port does the preview server use?", answer: "Use 3000.", sources: [url] }),
        item({ question: "Which port does the dev server use?", answer: "Use 3000.", sources: [url] }),
      ],
    });
    expect(r.json.refs).toEqual(["acme/game:D1", "acme/game:D2"]);
    expect(r.json.skipped).toEqual([{ entry: 3, ref: "acme/game:D1" }]);
  });
});

describe("the token route: what it refuses, changing nothing", () => {
  const bad = async (entries: unknown[], opts: { raw?: unknown } = {}) => {
    const r = await importAs(routeApp(), opts.raw ?? { entries });
    expect(r.status).toBe(400);
    expect(repo.commits).toEqual([]);
    return r.json.error as string;
  };

  it("refuses via hub and via call (the recorder's), naming the entry", async () => {
    expect(await bad([item(), item({ via: "hub", answer: "other" })])).toMatch(/entry 2.*via/);
    expect(await bad([item({ via: "call" })])).toMatch(/entry 1.*via/);
  });

  it("refuses a scope that is not the hive or one of its projects", async () => {
    expect(await bad([item({ scope: "acme/nope" })])).toMatch(/entry 1.*scope/);
    expect(await bad([item({ scope: "nonsense" })])).toMatch(/entry 1.*scope/);
    expect(await bad([item({ scope: undefined })])).toMatch(/entry 1.*scope/);
  });

  it("refuses a body that is not 1 to 200 entries, and an entry that would not parse", async () => {
    await bad([]);
    await bad(Array.from({ length: 201 }, (_, i) => item({ answer: `answer ${i}` })));
    await bad([], { raw: "not json" });
    await bad([], { raw: { entries: "x" } });
    expect(await bad([item({ question: "two\nlines" })])).toMatch(/entry 1.*question/);
    expect(await bad([item({ decidedOn: "yesterday" })])).toMatch(/entry 1.*decidedOn/);
  });

  it("answers 413 above 256 KB", async () => {
    const r = await routeApp().request(ROUTE, send({ entries: [item({ answer: "x".repeat(300 * 1024) })] }));
    expect(r.status).toBe(413);
    expect(repo.commits).toEqual([]);
  });
});

describe("the token route: superseding", () => {
  it("replaces an unconfirmed entry and marks it superseded in the same commit", async () => {
    repo.seed(GAME_FILE, seedEntry("acme/game", { confirmedBy: null }));
    const r = await importAs(routeApp(), { entries: [item({ answer: "Six dollars.", supersedes: ["acme/game:D1"] })] });
    expect(r.status).toBe(200);
    expect(entriesOf().map((e) => [e.id, e.supersedes, e.supersededBy])).toEqual([["D1", [], "acme/game:D2"], ["D2", ["acme/game:D1"], null]]);
    expect(commitsTo(GAME_FILE)).toHaveLength(1);
  });

  it("refuses to supersede a confirmed entry", async () => {
    repo.seed(GAME_FILE, seedEntry("acme/game"));
    const before = repo.files.get(GAME_FILE);
    const r = await importAs(routeApp(), { entries: [item({ answer: "Six dollars.", supersedes: ["acme/game:D1"] })] });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/entry 1.*acme\/game:D1.*confirmed/);
    expect(repo.files.get(GAME_FILE)).toBe(before);
    expect(repo.commits).toEqual([]);
  });

  it("refuses a ref that names no entry, or one in another scope", async () => {
    repo.seed(GAME_FILE, seedEntry("acme/game", { confirmedBy: null }));
    for (const ref of ["acme/game:D9", "hive:D1"]) {
      const r = await importAs(routeApp(), { entries: [item({ answer: "Six dollars.", supersedes: [ref] })] });
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(new RegExp(`entry 1.*${ref}`));
    }
    expect(repo.commits).toEqual([]);
  });
});

describe("the token route: batch-local keys (B3)", () => {
  const old = { key: "old", answer: "Five dollars.", question: "What is the launch price for the game?", sources: ["acme/game#7"] };
  const next = { key: "new", answer: "Six dollars.", question: "What is the launch price for the game?", sources: ["acme/game#9"], supersedes: ["#old"] };

  it("lands a pair in one commit with the older entry already superseded, in either order, with one batch id", async () => {
    for (const order of [[old, next], [next, old]]) {
      repo = new FakeConfigRepo();
      build();
      const r = await importAs(routeApp(), { entries: order.map((o) => item(o)) });
      expect(r.status).toBe(200);
      const byAnswer = new Map(entriesOf().map((e) => [e.answer, e]));
      const o = byAnswer.get("Five dollars.")!;
      const n = byAnswer.get("Six dollars.")!;
      expect(o.supersededBy).toBe(`acme/game:${n.id}`);
      expect(n.supersedes).toEqual([`acme/game:${o.id}`]);
      expect(commitsTo(GAME_FILE)).toHaveLength(1);
      expect(new Set(entriesOf().map((e) => e.batch))).toEqual(new Set([r.json.batch]));
      expect(JSON.stringify(entriesOf())).not.toContain('"key"');
    }
  });

  it("refuses an unknown key, a cycle and a key across scopes", async () => {
    const app = routeApp();
    const cases: [unknown[], RegExp][] = [
      [[item({ ...next, supersedes: ["#nope"] })], /nope/],
      [[item({ ...old, supersedes: ["#new"] }), item(next)], /cycle/],
      [[item({ ...old, scope: "hive", sources: ["https://example.com/d"] }), item(next)], /scope/],
    ];
    for (const [entries, why] of cases) {
      const r = await importAs(app, { entries });
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(why);
    }
    expect(repo.commits).toEqual([]);
  });

  it("resolves a #key naming an entry skipped as sameAnswer to the existing ref", async () => {
    repo.seed(GAME_FILE, seedEntry("acme/game", { confirmedBy: null, sources: ["acme/game#7"], answer: "Five dollars." }));
    const r = await importAs(routeApp(), { entries: [item(old), item(next)] });
    expect(r.status).toBe(200);
    expect(r.json.skipped).toEqual([{ entry: 1, ref: "acme/game:D1" }]);
    expect(entriesOf().map((e) => [e.id, e.supersededBy])).toEqual([["D1", "acme/game:D2"], ["D2", null]]);
  });
});

describe("the token route: when GitHub fails", () => {
  it("answers 502 and records nothing when no file landed", async () => {
    repo.failPuts = [500, 500, 500];
    const r = await importAs(routeApp(), { entries: [item()] });
    expect(r.status).toBe(502);
    expect(repo.commits).toEqual([]);
  });

  it("answers 200 with what landed and what failed when the second file's commit fails", async () => {
    repo.failPuts = [null, 500];
    const r = await importAs(routeApp(), {
      entries: [item({ scope: "hive", sources: ["https://example.com/doc"], answer: "Hive-wide answer." }), item({ question: "Which engine do we ship on?", answer: "Engine one.", sources: ["acme/game#8"] })],
    });
    expect(r.status).toBe(200);
    expect(r.json.refs).toEqual(["hive:D1"]);
    expect(r.json.failed).toEqual([{ file: GAME_FILE, error: expect.any(String) }]);
    expect(repo.settled(HIVE_FILE).entries).toHaveLength(1);
    expect(repo.files.has(GAME_FILE)).toBe(false);
  });

  it("names a file that is not valid as failed, and writes the others", async () => {
    repo.set(GAME_FILE, "not json");
    const r = await importAs(routeApp(), {
      entries: [item({ scope: "hive", sources: ["https://example.com/doc"], answer: "Hive-wide answer." }), item({ question: "Which engine do we ship on?", answer: "Engine one.", sources: ["acme/game#8"] })],
    });
    expect(r.status).toBe(200);
    expect(r.json.refs).toEqual(["hive:D1"]);
    expect(r.json.failed).toEqual([{ file: GAME_FILE, error: expect.stringContaining("not a valid settled file") }]);
    expect(repo.files.get(GAME_FILE)).toBe("not json");
  });
});

// ---- the panel's guard (TD10, V13): `DecisionItem.prior` and `priorShown` ----

describe("the panel's guard: DecisionItem.prior (V13)", () => {
  const launch = (scope: string, over: Partial<EntryInput> = {}) => seedEntry(scope, { question: "What is the launch date?", answer: "The first of March.", ...over });
  const settled = (files: SettledFile[]) => allEntries(files);
  /** one question item whose block asks `q` (with `ctx` as its Context) */
  const itemFor = (q: string, files: SettledFile[], ctx = "", repoName: string | undefined = "acme/game") => {
    const read = { block: { question: q, context: ctx, options: [], recommended: "Go with A." }, at: 1_800_000_000 };
    return decisionItems([question(7)], { repo: repoName, reads: new Map([[7, read]]), settled: settled(files) })[0]!;
  };

  // #595: the hub's own questions now carry ticket titles, whose words must not pull up a product decision
  it("#595: gives the hub's own question no hint, whatever words its ticket title shares with an entry", () => {
    const text = ["<!-- hive-decision -->", HUB_RAISED_MARK, `**Question:** ${QUIET_QUESTION("mia", "Pick the launch date")}`, "**Recommended:** Keep it."].join("\n");
    const read = newestDecision([{ text, by: "tk", at: 1 }], new Set(["tk"]));
    expect(read.block).not.toBeNull();
    const shown = decisionItems([question(7)], { repo: "acme/game", reads: new Map([[7, read]]), settled: settled([launch("acme/game")]) })[0]!;
    expect(shown).not.toHaveProperty("prior");
  });

  it("hints a current entry of the project for each way of asking about the launch date, with the entry's ref, date, question and answer", () => {
    const files = [launch("acme/game")];
    for (const q of ["When do we launch?", "When does the game launch?", "What date does it launch?", "Launch date?", "What is the launch price?"]) {
      expect(itemFor(q, files).prior, q).toEqual({ ref: "acme/game:D1", date: "2026-11-01", question: "What is the launch date?", answer: "The first of March.", current: true });
    }
    expect(itemFor("What is the soundtrack price?", files).prior).toBeUndefined();
  });

  it("hints a hive-wide entry too, but never another project's", () => {
    expect(itemFor("When do we launch?", [launch("hive")]).prior).toMatchObject({ ref: "hive:D1" });
    expect(itemFor("When do we launch?", [launch("acme/tool")]).prior).toBeUndefined();
    expect(itemFor("When do we launch?", [launch("Acme/Game")]).prior).toMatchObject({ ref: "Acme/Game:D1" });
  });

  it("hints only the closest match", () => {
    const files = [launch("acme/game"), record(launch("hive"), { decidedOn: "2026-11-02", question: "Is the launch date public?", answer: "Yes.", decidedBy: ["tk"], via: "hub", sources: ["acme/game#1"], recordedBy: "tk", confirmedBy: "tk" }, new Date("2026-11-02T10:00:00Z")).file];
    expect(itemFor("What is the launch date?", files).prior).toMatchObject({ ref: "acme/game:D1" });
  });

  it("never hints an entry that is retracted or replaced", () => {
    const retracted: SettledFile = { ...launch("acme/game"), entries: [{ ...launch("acme/game").entries[0]!, retracted: { by: "ann", at: "2026-11-05T00:00:00Z", why: "wrong" } }] };
    expect(itemFor("When do we launch?", [retracted]).prior).toBeUndefined();
    const replaced = record(launch("acme/game"), { decidedOn: "2026-11-20", question: "What is the release month?", answer: "April.", decidedBy: ["ann"], via: "hub", sources: ["acme/game:D1"], recordedBy: "ann", confirmedBy: "ann", supersedes: ["acme/game:D1"] }, new Date("2026-11-20T10:00:00Z")).file;
    expect(itemFor("When do we launch?", [replaced]).prior).toBeUndefined();
  });

  it("gives a block that carries `Prior decision:` no hint, and shows the cited entry as priorShown", () => {
    const files = [launch("acme/game")];
    const it1 = itemFor("When do we launch?", files, "The date moved.\nPrior decision: acme/game:D1, the old date.");
    expect(it1.prior).toBeUndefined();
    expect(it1.priorShown).toEqual({ ref: "acme/game:D1", date: "2026-11-01", question: "What is the launch date?", answer: "The first of March.", current: true });
    // the line counts even when the ref names nothing
    const none = itemFor("When do we launch?", files, "Prior decision: acme/game:D9");
    expect(none.prior).toBeUndefined();
    expect(none.priorShown).toBeUndefined();
    // a cited entry that is no longer current is still shown, marked not current
    const replaced = record(files[0]!, { decidedOn: "2026-11-20", question: "What is the release month?", answer: "April.", decidedBy: ["ann"], via: "hub", sources: ["acme/game:D1"], recordedBy: "ann", confirmedBy: "ann", supersedes: ["acme/game:D1"] }, new Date("2026-11-20T10:00:00Z")).file;
    expect(itemFor("When do we launch?", [replaced], "Prior decision: acme/game:D1").priorShown).toMatchObject({ ref: "acme/game:D1", current: false });
  });

  it("gives neither field to an item with no block, a suggestion, or when no settled log was given", () => {
    const files = [launch("acme/game")];
    expect(decisionItems([question(8)], { repo: "acme/game", settled: settled(files) })[0]).not.toHaveProperty("prior");
    expect(decisionItems([question(7)], { repo: "acme/game", reads: new Map([[7, { block: { question: "When do we launch?", context: "", options: [], recommended: "x" }, at: 1 }]]) })[0]).not.toHaveProperty("prior");
    const sugg = decisionItems([question(9, 'Owner: "When do we launch?"\n\nSource: pat in #bugs, Discord message: 123456789012', ["needs-triage"])], { repo: "acme/game", settled: settled(files) })[0]!;
    expect(sugg.kind).toBe("suggestion");
    expect(sugg).not.toHaveProperty("prior");
  });
});

describe("the panel's guard in the store's state", () => {
  it("puts the hint on the open question and logs each hint once per item", async () => {
    const logs: string[] = [];
    build({ settled: () => allEntries([seedEntry("acme/game", { question: "What is the launch date?", answer: "The first of March." })]), log: (l) => logs.push(l) });
    ask(60, "When do we launch?");
    ask(61, "Which colour is the logo?");
    ask(62, "When do we launch?", { ctx: "Prior decision: acme/game:D1" });
    await store.refreshGitHub("game", true);
    const items = store.state("game")!.decisions;
    expect(items.map((d) => [d.number, d.prior?.ref ?? null, d.priorShown?.ref ?? null])).toEqual([[60, "acme/game:D1", null], [61, null, null], [62, null, "acme/game:D1"]]);
    store.state("game");
    store.state("game");
    expect(logs).toEqual(["hub: settled hint acme/game#60 -> acme/game:D1"]);
  });
});

// ---- the Settled view (TD10, V11): GET /api/settled and the corrections, as the signed-in member ----

const DEMO = new URL("./fixtures/settled-demo.json", import.meta.url).pathname;
const asMember = (login: string, extra: Record<string, string> = {}) => ({ Cookie: `hub_session=${signSession(login, env.sessionSecret)}`, ...extra });
const json = (login: string, body: unknown, method = "POST") => ({ method, headers: asMember(login, { "Content-Type": "application/json" }), body: typeof body === "string" ? body : JSON.stringify(body) });

function siteApp(opts: { members?: string[]; fixture?: string | null; projects?: string[] } = {}) {
  const members = new Set(opts.members ?? ["ann", "tk"]);
  const membership = { isMember: async (_h: string, login: string): Promise<Parsed<boolean>> => ({ ok: true, value: members.has(login) }) };
  site = new SettledSite({
    gh: new HiveGitHub("t", repo.fetch),
    hive: HIVE,
    membership,
    fire: { raise: (h, path, login, error) => protocol.writeFailed(h, path, login, error), clear: (h, path) => protocol.writeSucceeded(h, path) },
    committed: (path) => recorder.settledCommitted(path),
    fixture: opts.fixture ?? null,
    projects: () => opts.projects ?? [],
    now: () => clock.getTime(),
    log: () => {},
  });
  const view = { allowedHandles: () => new Set<string>() } as unknown as StoreView;
  return createApp({ config, env, store: view, voice: {} as VoiceView, siteHive: HIVE, hives: { membership }, settledSite: site });
}
async function getSettled(app: ReturnType<typeof createApp>, query = "", login = "ann") {
  const r = await app.request(`/api/settled${query}`, { headers: asMember(login) });
  return { status: r.status, json: (await r.json()) as SettledReply & { error?: string } };
}
async function post(app: ReturnType<typeof createApp>, what: "change" | "retract" | "confirm", body: unknown, login = "ann") {
  const r = await app.request(`/api/settled/${what}`, json(login, body));
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}
const refsOf = (r: { json: SettledReply }) => r.json.entries.map((e) => e.ref);

/** acme/game: D1 launch date (confirmed), D2 currency (unconfirmed, batch b1), D3 price replaced by D4, D5 gift cards retracted; hive: D1 English (confirmed), D2 Fridays (unconfirmed, batch b1) */
function seedSite() {
  const base = (over: Partial<EntryInput>): EntryInput => ({ decidedOn: "2026-11-01", question: "?", answer: "!", decidedBy: ["tk"], via: "hub", sources: ["acme/game#1"], recordedBy: "tk", confirmedBy: "tk", ...over });
  const at = (d: string) => new Date(`${d}T10:00:00Z`);
  let g: SettledFile = { version: 1, scope: "acme/game", entries: [] };
  g = record(g, base({ decidedOn: "2026-11-02", question: "What is the launch date?", answer: "The first of March." }), at("2026-11-02")).file;
  g = record(g, base({ decidedOn: "2026-11-10", question: "Which currency do we bill in?", answer: "US dollars only.", via: "backfill", recordedBy: "ann", confirmedBy: null, batch: "b1", tags: ["billing"] }), at("2026-11-10")).file;
  g = record(g, base({ decidedOn: "2026-11-12", question: "What is the launch price?", answer: "Five dollars." }), at("2026-11-12")).file;
  g = record(g, base({ decidedOn: "2026-12-01", question: "What is the launch price?", answer: "Six dollars.", decidedBy: ["ann"], recordedBy: "ann", confirmedBy: "ann", sources: ["acme/game:D3"], supersedes: ["acme/game:D3"] }), at("2026-12-01")).file;
  g = record(g, base({ decidedOn: "2026-12-03", question: "Do we sell gift cards?", answer: "No." }), at("2026-12-03")).file;
  g = { ...g, entries: g.entries.map((e) => (e.id === "D5" ? { ...e, retracted: { by: "ann", at: "2026-12-04T09:00:00.000Z", why: "We changed our minds." } } : e)) };
  let h: SettledFile = { version: 1, scope: "hive", entries: [] };
  h = record(h, base({ decidedOn: "2026-10-15", question: "Do we answer players in English only?", answer: "Yes, English only." }), at("2026-10-15")).file;
  h = record(h, base({ decidedOn: "2026-11-20", question: "Do we launch on Fridays?", answer: "Never on a Friday.", via: "backfill", recordedBy: "ann", confirmedBy: null, batch: "b1" }), at("2026-11-20")).file;
  repo.seed(GAME_FILE, g);
  repo.seed(HIVE_FILE, h);
}

describe("GET /api/settled: who may read", () => {
  it("answers 401 without the site cookie, and to a signed-in login that is not a member of the hive, for the list and for each correction", async () => {
    seedSite();
    const app = siteApp();
    expect((await app.request("/api/settled")).status).toBe(401);
    expect((await app.request("/api/settled", { headers: asMember("mallory") })).status).toBe(401);
    for (const what of ["change", "retract", "confirm"]) {
      expect((await app.request(`/api/settled/${what}`, { method: "POST", body: "{}" })).status).toBe(401);
      expect((await app.request(`/api/settled/${what}`, json("mallory", { ref: "acme/game:D1", answer: "x", why: "x" }))).status).toBe(401);
    }
    expect(repo.commits).toEqual([]);
  });

  it("answers 404 when the hub serves no settled log", async () => {
    const view = { allowedHandles: () => new Set<string>(["ann"]) } as unknown as StoreView;
    const app = createApp({ config, env, store: view, voice: {} as VoiceView, siteHive: HIVE, hives: { membership: { isMember: async () => ({ ok: true, value: true }) } } });
    expect((await app.request("/api/settled", { headers: asMember("ann") })).status).toBe(404);
    expect((await app.request("/api/settled/confirm", json("ann", { ref: "hive:D1" }))).status).toBe(404);
  });
});

describe("GET /api/settled: search, filters, history", () => {
  it("lists the current entries of every scope, the hive's before other projects', with every field the view shows", async () => {
    seedSite();
    const r = await getSettled(siteApp());
    expect(r.status).toBe(200);
    expect(refsOf(r)).toEqual(["hive:D2", "hive:D1", "acme/game:D4", "acme/game:D2", "acme/game:D1"]);
    expect(r.json.total).toBe(5);
    expect(r.json.scopes).toEqual(["acme/game", "hive"]);
    expect(r.json.skipped).toEqual([]);
    expect(r.json.readOnly).toBe(false);
    expect(r.json.entries.find((e) => e.ref === "acme/game:D4")).toEqual({
      ref: "acme/game:D4", scope: "acme/game", question: "What is the launch price?", answer: "Six dollars.", decidedOn: "2026-12-01", recordedAt: "2026-12-01T10:00:00.000Z",
      decidedBy: ["ann"], via: "hub", sources: ["acme/game:D3"], recordedBy: "ann", confirmedBy: "ann", supersedes: ["acme/game:D3"], supersededBy: null, related: [], retracted: null,
      tags: [], batch: null, status: "current", replacedBy: null,
    });
    expect(r.json.entries.find((e) => e.ref === "acme/game:D2")).toMatchObject({ confirmedBy: null, batch: "b1", via: "backfill", recordedBy: "ann", tags: ["billing"] });
  });

  it("filters to one project, to the hive, or all", async () => {
    seedSite();
    const app = siteApp();
    expect(refsOf(await getSettled(app, "?project=acme/game"))).toEqual(["acme/game:D4", "acme/game:D2", "acme/game:D1"]);
    expect(refsOf(await getSettled(app, "?project=Acme/Game"))).toEqual(["acme/game:D4", "acme/game:D2", "acme/game:D1"]);
    expect(refsOf(await getSettled(app, "?project=hive"))).toEqual(["hive:D2", "hive:D1"]);
    expect((await getSettled(app, "?project=all")).json.total).toBe(5);
    expect(refsOf(await getSettled(app, "?project=acme/none"))).toEqual([]);
  });

  it("answers 400 for a project that is neither a repo, the hive, nor all", async () => {
    const r = await getSettled(siteApp(), "?project=nonsense");
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/project/);
  });

  it("searches by words (every word, then at least half as partial matches)", async () => {
    seedSite();
    const app = siteApp();
    expect(refsOf(await getSettled(app, "?q=launch+date"))).toEqual(["acme/game:D1"]);
    expect(refsOf(await getSettled(app, "?q=LAUNCH&project=acme/game"))).toEqual(["acme/game:D4", "acme/game:D1"]);
    const partial = await getSettled(app, "?q=billing+zebra");
    expect(refsOf(partial)).toEqual(["acme/game:D2"]);
    expect(partial.json.partial).toBe(true);
    expect(refsOf(await getSettled(app, "?q=zebra"))).toEqual([]);
  });

  it("shows replaced and retracted entries only with history, each marked", async () => {
    seedSite();
    const r = await getSettled(siteApp(), "?project=acme/game&history=1");
    expect(refsOf(r)).toEqual(["acme/game:D5", "acme/game:D4", "acme/game:D3", "acme/game:D2", "acme/game:D1"]);
    const by = Object.fromEntries(r.json.entries.map((e) => [e.ref, e]));
    expect(by["acme/game:D3"]).toMatchObject({ status: "superseded", replacedBy: "acme/game:D4", supersededBy: "acme/game:D4" });
    expect(by["acme/game:D5"]).toMatchObject({ status: "retracted", retracted: { by: "ann", why: "We changed our minds." } });
    expect(by["acme/game:D4"]).toMatchObject({ status: "current" });
  });

  it("filters to unconfirmed entries", async () => {
    seedSite();
    const app = siteApp();
    expect(refsOf(await getSettled(app, "?unconfirmed=1"))).toEqual(["hive:D2", "acme/game:D2"]);
    expect(refsOf(await getSettled(app, "?unconfirmed=1&project=hive&q=fridays"))).toEqual(["hive:D2"]);
  });

  it("groups current answers to one question, the newest confirmed first (F3)", async () => {
    seedSite();
    const f = repo.settled(GAME_FILE);
    repo.seed(GAME_FILE, record(f, { decidedOn: "2026-12-06", question: "When is the launch date?", answer: "The fifteenth of March.", decidedBy: ["tk"], via: "call", sources: ["https://example.com/notes"], recordedBy: "tk", confirmedBy: null }, new Date("2026-12-06T10:00:00Z")).file);
    const r = await getSettled(siteApp(), "?project=acme/game&q=launch+date");
    expect(refsOf(r)).toEqual(["acme/game:D1", "acme/game:D6"]);
    expect(r.json.groups).toEqual([{ lead: "acme/game:D1", also: [{ ref: "acme/game:D6", kind: "unconfirmed" }] }]);
  });

  it("is empty, not an error, when the hive has no decisions folder yet", async () => {
    const r = await getSettled(siteApp());
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ entries: [], total: 0, scopes: [], skipped: [] });
  });
});

describe("GET /api/settled: the cache and the files it reads", () => {
  const listings = () => repo.reads.filter((p) => p === "decisions").length;

  it("reads the folder once for requests within 60 seconds, and again after", async () => {
    seedSite();
    const app = siteApp();
    await getSettled(app);
    await getSettled(app, "?q=launch");
    expect(listings()).toBe(1);
    clock = new Date(START.getTime() + 59_000);
    await getSettled(app);
    expect(listings()).toBe(1);
    clock = new Date(START.getTime() + 61_000);
    await getSettled(app);
    expect(listings()).toBe(2);
  });

  it("drops the cache at every recorder commit and every correction", async () => {
    seedSite();
    const app = siteApp();
    expect((await getSettled(app)).json.total).toBe(5);
    ask(70, "Which port does the dev server use?");
    await answer("tk", 70, "approve", "Port 3000.");
    expect((await getSettled(app)).json.total).toBe(6);
    expect(listings()).toBe(2);
    expect((await post(app, "retract", { ref: "acme/game:D6", why: "Wrong port." })).status).toBe(200);
    expect((await getSettled(app)).json.total).toBe(5);
    expect(listings()).toBe(3);
  });

  it("skips a malformed file, names it, and still answers from the others", async () => {
    seedSite();
    repo.set(GAME_FILE, "{ not json");
    const r = await getSettled(siteApp());
    expect(r.status).toBe(200);
    expect(refsOf(r)).toEqual(["hive:D2", "hive:D1"]);
    expect(r.json.skipped).toEqual([{ file: GAME_FILE, error: expect.stringContaining("not JSON") }]);
  });

  it("skips a file that holds another scope than its name, and ignores files that are not JSON", async () => {
    seedSite();
    repo.seed("decisions/acme__tool.json", seedEntry("acme/game"));
    repo.set("decisions/README.md", "# notes\n");
    const r = await getSettled(siteApp());
    expect(r.json.skipped).toEqual([{ file: "decisions/acme__tool.json", error: expect.stringContaining("acme/game") }]);
    expect(r.json.total).toBe(5);
  });

  it("answers 502 when the folder cannot be read and nothing was read before", async () => {
    repo.failGets = 1;
    const r = await getSettled(siteApp());
    expect(r.status).toBe(502);
    expect(r.json.error).toMatch(/GitHub/);
  });

  it("keeps serving what it last read when GitHub fails later", async () => {
    seedSite();
    const app = siteApp();
    await getSettled(app);
    clock = new Date(START.getTime() + 61_000);
    repo.failGets = 1;
    const r = await getSettled(app);
    expect(r.status).toBe(200);
    expect(r.json.total).toBe(5);
  });
});

describe("the reader: commits, hints and outages", () => {
  const fileWith = (answer: string) => serializeSettledFile(seedEntry("acme/game", { answer }));
  /** GitHub as the reader sees it: the folder and one file, a read that can be held and made to fail */
  class StubGh {
    text = fileWith("The first of March.");
    gate: Promise<void> | null = null;
    fail = false;
    listings = 0;
    async dir(): Promise<Parsed<string[] | null>> {
      this.listings++;
      return this.fail ? { ok: false, error: "GitHub answered 500" } : { ok: true, value: ["acme__game.json"] };
    }
    async file(): Promise<Parsed<string | null>> {
      const read = this.text;
      if (this.gate) await this.gate;
      return { ok: true, value: read };
    }
  }
  let t: number;
  const mk = (gh: StubGh) => new SettledReader({ gh, hive: HIVE, now: () => t, log: () => {} });
  const answers = (r: { ok: boolean; value?: { items: { entry: { answer: string } }[] } }) => r.value?.items.map((i) => i.entry.answer);
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const hold = () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    return { gate, release };
  };
  beforeEach(() => {
    t = START.getTime();
  });

  it("answers a request made after a commit from a read that started after it, not from one already in flight", async () => {
    const gh = new StubGh();
    const reader = mk(gh);
    const held = hold();
    gh.gate = held.gate;
    const before = reader.load();
    await tick();
    gh.text = fileWith("The first of April.");
    gh.gate = null;
    reader.invalidate();
    const after = await reader.load();
    expect(answers(after)).toEqual(["The first of April."]);
    held.release();
    expect(answers(await before)).toEqual(["The first of March."]);
    // the slow, older read did not replace what the newer one found
    expect(answers(await reader.load())).toEqual(["The first of April."]);
    expect(gh.listings).toBe(2);
  });

  it("offers no entries to the panel after a commit until the read that follows it lands, and starts that read itself", async () => {
    const gh = new StubGh();
    const reader = mk(gh);
    await reader.load();
    expect(reader.peek().map((i) => i.entry.answer)).toEqual(["The first of March."]);
    const held = hold();
    gh.text = fileWith("The first of April.");
    gh.gate = held.gate;
    reader.invalidate();
    await tick();
    expect(gh.listings).toBe(2);
    expect(reader.peek()).toEqual([]);
    held.release();
    await tick();
    expect(reader.peek().map((i) => i.entry.answer)).toEqual(["The first of April."]);
    expect(gh.listings).toBe(2);
  });

  it("does not read again at every request while GitHub is down and nothing was ever read, and tries again after a minute", async () => {
    const gh = new StubGh();
    gh.fail = true;
    const reader = mk(gh);
    const first = await reader.load();
    expect(first).toEqual({ ok: false, error: "GitHub answered 500" });
    expect(await reader.load()).toEqual(first);
    expect(reader.peek()).toEqual([]);
    expect(gh.listings).toBe(1);
    t += SETTLED_CACHE_MS + 1;
    gh.fail = false;
    expect(answers(await reader.load())).toEqual(["The first of March."]);
    expect(gh.listings).toBe(2);
  });

  it("tries again at once after a commit, even inside the minute after a failed read", async () => {
    const gh = new StubGh();
    gh.fail = true;
    const reader = mk(gh);
    await reader.load();
    gh.fail = false;
    reader.invalidate();
    expect(answers(await reader.load())).toEqual(["The first of March."]);
  });
});

describe("the dev fixture (HUB_SETTLED_FIXTURE)", () => {
  it("serves the fixture instead of GitHub, read-only, with both synthetic scopes", async () => {
    const app = siteApp({ fixture: DEMO });
    const r = await getSettled(app);
    expect(r.status).toBe(200);
    expect(r.json.readOnly).toBe(true);
    expect(r.json.scopes).toEqual(["acme/game", "hive"]);
    expect(r.json.total).toBe(5);
    expect(refsOf(await getSettled(app, "?history=1&project=acme/game"))).toEqual(["acme/game:D5", "acme/game:D4", "acme/game:D3", "acme/game:D2", "acme/game:D1"]);
    expect(repo.reads).toEqual([]);
    const c = await post(app, "confirm", { ref: "acme/game:D2" });
    expect(c.status).toBe(409);
    expect(c.json.error).toMatch(/fixture/);
    expect(repo.commits).toEqual([]);
  });

  it("is read from the environment in development and ignored when NODE_ENV is production", () => {
    const base = { GITHUB_TOKEN: "t", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", SESSION_SECRET: "k", HUB_SETTLED_FIXTURE: DEMO };
    expect(loadEnv({ ...base, HUB_DEV_USER: "dev" } as NodeJS.ProcessEnv).settledFixture).toBe(DEMO);
    expect(loadEnv({ ...base, NODE_ENV: "production" } as NodeJS.ProcessEnv).settledFixture).toBeNull();
    expect(loadEnv({ ...base, NODE_ENV: "production", HUB_DEV_USER: "dev" } as NodeJS.ProcessEnv).settledFixture).toBeNull();
  });
});

describe("POST /api/settled/change", () => {
  it("records a confirmed entry by the member that supersedes the old one, in one commit as that member", async () => {
    seedSite();
    const app = siteApp();
    clock = new Date("2026-12-12T15:30:00Z");
    const r = await post(app, "change", { ref: "acme/game:D1", answer: "The first of April." }, "tk");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ref: "acme/game:D6" });
    const e = entriesOf();
    expect(e[5]).toEqual({
      id: "D6", decidedOn: "2026-12-12", recordedAt: "2026-12-12T15:30:00.000Z", question: "What is the launch date?", answer: "The first of April.", decidedBy: ["tk"], via: "hub",
      sources: ["acme/game:D1"], recordedBy: "tk", confirmedBy: "tk", supersedes: ["acme/game:D1"], supersededBy: null, related: [], retracted: null,
    });
    expect(e[0]!.supersededBy).toBe("acme/game:D6");
    expect(repo.commits.map((c) => [c.path, c.author.name, c.message])).toEqual([[GAME_FILE, "tk", "hub: tk changed acme/game:D1 on the site"]]);
    expect(currentRefs(GAME_FILE)).toContain("acme/game:D6");
    expect(currentRefs(GAME_FILE)).not.toContain("acme/game:D1");
    expect(refsOf(await getSettled(app, "?q=first+april"))).toEqual(["acme/game:D6"]);
  });

  it("changes a confirmed or an unconfirmed entry of the hive scope the same way", async () => {
    seedSite();
    const r = await post(siteApp(), "change", { ref: "hive:D2", answer: "Fridays are fine now." });
    expect(r.json).toEqual({ ref: "hive:D3" });
    expect(repo.settled(HIVE_FILE).entries[2]).toMatchObject({ question: "Do we launch on Fridays?", supersedes: ["hive:D2"], confirmedBy: "ann", decidedBy: ["ann"], via: "hub" });
    expect(repo.commits.map((c) => c.path)).toEqual([HIVE_FILE]);
  });

  it("scrubs a secret out of the answer", async () => {
    seedSite();
    await post(siteApp(), "change", { ref: "acme/game:D1", answer: "Use ghp_abcdefghijklmnopqrstuvwxyz0123456789 to log in." });
    expect(entriesOf()[5]!.answer).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("answers 400 and changes nothing for a ref that is replaced, retracted or malformed, and for a bad answer", async () => {
    seedSite();
    const app = siteApp();
    const bad = async (body: unknown, pattern: RegExp) => {
      const r = await post(app, "change", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error).toMatch(pattern);
    };
    await bad({ ref: "acme/game:D3", answer: "x" }, /not current.*acme\/game:D4/);
    await bad({ ref: "acme/game:D5", answer: "x" }, /not current/);
    await bad({ ref: "acme/game", answer: "x" }, /ref/);
    await bad({ ref: 5, answer: "x" }, /ref/);
    await bad({ ref: "acme/game:D1", answer: "   " }, /answer/);
    await bad({ ref: "acme/game:D1" }, /answer/);
    await bad({ ref: "acme/game:D1", answer: "x".repeat(2001) }, /answer/);
    await bad([], /body/);
    expect((await app.request("/api/settled/change", json("ann", "{ not json"))).status).toBe(400);
    expect(repo.commits).toEqual([]);
  });

  it("answers 404 for a ref that names no entry or no file", async () => {
    seedSite();
    const app = siteApp();
    expect((await post(app, "change", { ref: "acme/game:D99", answer: "x" })).status).toBe(404);
    expect((await post(app, "change", { ref: "acme/tool:D1", answer: "x" })).status).toBe(404);
    expect(repo.commits).toEqual([]);
  });

  it("answers 400 the second time: the old ref is no longer current", async () => {
    seedSite();
    const app = siteApp();
    expect((await post(app, "change", { ref: "acme/game:D1", answer: "April." })).status).toBe(200);
    expect((await post(app, "change", { ref: "acme/game:D1", answer: "May." })).status).toBe(400);
    expect(entriesOf()).toHaveLength(6);
  });

  it("answers 400 for a ref whose replacement sits in another file that the hub has read (a link still to come)", async () => {
    seedSite();
    // hive:D1 is replaced by an entry of acme/game whose `supersedes` names it: the old entry's own file does not say so yet
    repo.seed(GAME_FILE, record(repo.settled(GAME_FILE), { decidedOn: "2026-12-06", question: "Do we answer players in English only?", answer: "English and French.", decidedBy: ["tk"], via: "hub", sources: ["hive:D1"], recordedBy: "tk", confirmedBy: "tk", supersedes: ["hive:D1"] }, new Date("2026-12-06T10:00:00Z")).file);
    const r = await post(siteApp(), "change", { ref: "hive:D1", answer: "x" });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/acme\/game:D6/);
  });

  it("raises the file's FIRE and answers 502 when the commit fails, and clears it at the next good write", async () => {
    seedSite();
    const app = siteApp();
    repo.failPuts = [500];
    const bad = await post(app, "change", { ref: "acme/game:D1", answer: "April." });
    expect(bad.status).toBe(502);
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
    expect(entriesOf()).toHaveLength(5);
    expect((await post(app, "change", { ref: "acme/game:D1", answer: "April." })).status).toBe(200);
    expect(fires()).toEqual([]);
  });

  it("retries once from a fresh read when someone committed in between", async () => {
    seedSite();
    repo.raceOn = GAME_FILE;
    expect((await post(siteApp(), "change", { ref: "acme/game:D1", answer: "April." })).status).toBe(200);
    expect(entriesOf()).toHaveLength(6);
  });

  it("answers 409 and raises the FIRE when the file changes under both attempts", async () => {
    seedSite();
    repo.raceOn = GAME_FILE;
    repo.races = 2;
    const r = await post(siteApp(), "change", { ref: "acme/game:D1", answer: "April." });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/kept changing/);
    expect(entriesOf()).toHaveLength(5);
    expect(fires()).toEqual([`config-write:${GAME_FILE}`]);
  });

  it("answers 409 for a file that is not valid, and 413 above the body limit", async () => {
    repo.set(GAME_FILE, "{ not json");
    const app = siteApp();
    expect((await post(app, "change", { ref: "acme/game:D1", answer: "x" })).status).toBe(409);
    const big = await app.request("/api/settled/change", json("ann", { ref: "acme/game:D1", answer: "x".repeat(40_000) }));
    expect(big.status).toBe(413);
  });
});

describe("where the hive-wide decisions are listed", () => {
  it("is the studio project, else the hive's own repo, else the first project", () => {
    expect(hiveWideHome(["acme/game", "acme/claude-hive", "Acme/Studio"])).toBe("Acme/Studio");
    expect(hiveWideHome(["acme/game", "acme/claude-hive"])).toBe("acme/claude-hive");
    expect(hiveWideHome(["acme/game", "acme/other"])).toBe("acme/game");
    expect(hiveWideHome([])).toBeNull();
  });

  it("lists, searches and deletes them on the studio project's page, and on no other project's", async () => {
    seedSite();
    const app = siteApp({ projects: ["acme/game", "acme/studio"] });
    expect(refsOf(await getSettled(app, "?project=acme/studio")).sort()).toEqual(["hive:D1", "hive:D2"]);
    expect(refsOf(await getSettled(app, "?project=acme/studio&q=english"))).toEqual(["hive:D1"]);
    expect(refsOf(await getSettled(app, "?project=acme/game")).every((r) => r.startsWith("acme/game:"))).toBe(true);
    expect((await post(app, "retract", { ref: "hive:D1", why: "Deleted on the site" })).status).toBe(200);
    expect(refsOf(await getSettled(app, "?project=acme/studio"))).toEqual(["hive:D2"]);
  });
});

describe("POST /api/settled/retract", () => {
  it("sets retracted with who, when and why, in one commit as the member", async () => {
    seedSite();
    const app = siteApp();
    clock = new Date("2026-12-12T15:30:00Z");
    const r = await post(app, "retract", { ref: "acme/game:D1", why: "  We never decided this.  " }, "tk");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ref: "acme/game:D1" });
    expect(entriesOf()[0]!.retracted).toEqual({ by: "tk", at: "2026-12-12T15:30:00.000Z", why: "We never decided this." });
    expect(repo.commits.map((c) => [c.path, c.author.name, c.message])).toEqual([[GAME_FILE, "tk", "hub: tk retracted acme/game:D1 on the site"]]);
    expect(currentRefs(GAME_FILE)).not.toContain("acme/game:D1");
    expect(refsOf(await getSettled(app, "?q=first+march"))).toEqual([]);
  });

  it("clips a long reason and retracts the older answer it replaced too, so that one never comes back", async () => {
    seedSite();
    const app = siteApp();
    await post(app, "retract", { ref: "acme/game:D4", why: "y".repeat(2500) });
    expect(entriesOf()[3]!.retracted!.why).toHaveLength(2000);
    expect(entriesOf()[2]!.retracted).toEqual(entriesOf()[3]!.retracted);
    expect(currentRefs(GAME_FILE)).not.toContain("acme/game:D3");
    expect(currentRefs(GAME_FILE)).toContain("acme/game:D1");
    expect(repo.commits).toHaveLength(1);
  });

  it("answers 400 without a reason, for an entry that is not current, and 404 for an unknown ref", async () => {
    seedSite();
    const app = siteApp();
    expect((await post(app, "retract", { ref: "acme/game:D1" })).status).toBe(400);
    expect((await post(app, "retract", { ref: "acme/game:D1", why: "  " })).status).toBe(400);
    expect((await post(app, "retract", { ref: "acme/game:D1", why: 5 })).status).toBe(400);
    expect((await post(app, "retract", { ref: "acme/game:D3", why: "x" })).status).toBe(400);
    expect((await post(app, "retract", { ref: "acme/game:D5", why: "x" })).status).toBe(400);
    expect((await post(app, "retract", { ref: "hive:D9", why: "x" })).status).toBe(404);
    expect(repo.commits).toEqual([]);
  });
});

describe("POST /api/settled/confirm", () => {
  it("sets confirmedBy to the member on one current unconfirmed entry", async () => {
    seedSite();
    const app = siteApp();
    const r = await post(app, "confirm", { ref: "acme/game:D2" }, "tk");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ refs: ["acme/game:D2"] });
    expect(entriesOf()[1]).toMatchObject({ confirmedBy: "tk", recordedBy: "ann", decidedBy: ["tk"] });
    expect(repo.commits.map((c) => [c.path, c.author.name, c.message])).toEqual([[GAME_FILE, "tk", "hub: tk confirmed acme/game:D2 on the site"]]);
    expect(refsOf(await getSettled(app, "?unconfirmed=1"))).toEqual(["hive:D2"]);
  });

  it("answers 400 for an entry that is already confirmed, replaced or retracted, and 404 for an unknown one", async () => {
    seedSite();
    const app = siteApp();
    expect((await post(app, "confirm", { ref: "acme/game:D1" })).status).toBe(400);
    expect((await post(app, "confirm", { ref: "acme/game:D3" })).status).toBe(400);
    expect((await post(app, "confirm", { ref: "acme/game:D5" })).status).toBe(400);
    expect((await post(app, "confirm", { ref: "acme/game:D99" })).status).toBe(404);
    expect(repo.commits).toEqual([]);
  });

  it("confirms every current entry of one import in every file that holds it, one commit per file, and leaves replaced and confirmed ones alone", async () => {
    seedSite();
    // a replaced member of the same batch, and one already confirmed
    const g = repo.settled(GAME_FILE);
    repo.seed(GAME_FILE, { ...g, entries: g.entries.map((e) => (e.id === "D3" || e.id === "D1" ? { ...e, batch: "b1" } : e)) });
    const r = await post(siteApp(), "confirm", { batch: "b1" }, "tk");
    expect(r.status).toBe(200);
    expect([...r.json.refs].sort()).toEqual(["acme/game:D2", "hive:D2"]);
    expect(entriesOf().map((e) => e.confirmedBy)).toEqual(["tk", "tk", "tk", "ann", "tk"]);
    expect(entriesOf()[0]!.confirmedBy).toBe("tk");
    expect(repo.settled(HIVE_FILE).entries.map((e) => e.confirmedBy)).toEqual(["tk", "tk"]);
    expect(repo.commits.map((c) => [c.path, c.author.name]).sort()).toEqual([[GAME_FILE, "tk"], [HIVE_FILE, "tk"]]);
    expect(repo.commits.map((c) => c.message)).toEqual(["hub: tk confirmed the entries of import b1 on the site", "hub: tk confirmed the entries of import b1 on the site"]);
  });

  it("answers 404 for an unknown batch and 400 when the whole batch is already confirmed", async () => {
    seedSite();
    const app = siteApp();
    expect((await post(app, "confirm", { batch: "nope" })).status).toBe(404);
    expect((await post(app, "confirm", { batch: "b1" })).status).toBe(200);
    const again = await post(app, "confirm", { batch: "b1" });
    expect(again.status).toBe(400);
    expect(again.json.error).toMatch(/already/);
  });

  it("wants exactly one of ref and batch", async () => {
    seedSite();
    const app = siteApp();
    expect((await post(app, "confirm", {})).status).toBe(400);
    expect((await post(app, "confirm", { ref: "acme/game:D2", batch: "b1" })).status).toBe(400);
    expect((await post(app, "confirm", { batch: "" })).status).toBe(400);
    expect((await post(app, "confirm", { batch: 5 })).status).toBe(400);
    expect(repo.commits).toEqual([]);
  });

  it("names what landed when the second file's commit fails", async () => {
    seedSite();
    repo.failPuts = [null, 500];
    const r = await post(siteApp(), "confirm", { batch: "b1" });
    expect(r.status).toBe(502);
    expect(r.json.confirmed).toHaveLength(1);
    expect(fires()).toHaveLength(1);
  });
});
