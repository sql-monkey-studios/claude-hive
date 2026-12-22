// `hive settled` (#565, TD6): search and show against a real-shaped config clone, add and import against a fake hub, backfill against a fake GitHub.
// Synthetic fixtures only: the acme/game and acme/art scopes and the hive scope.
import { execFileSync } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import { describe, expect, it } from "vitest";
import { out, type FakeIo } from "../src/io/fake.js";
import { settledCommand } from "../src/settled.js";
import { serializeSettledFile, type SettledEntry, type SettledFile } from "../src/shared/settled.js";
import { HIVE, P, PROJ, hiveFiles, world } from "./helpers.js";

const CWD = "/work/game";
const HUB = `HTTP GET https://hub.example/hives/${HIVE}`;
const HUB_POST = `HTTP POST https://hub.example/hives/${HIVE}`;

const entry = (over: Partial<SettledEntry> = {}): SettledEntry => ({
  id: "D1", decidedOn: "2026-12-01", recordedAt: "2026-12-01T10:00:00.000Z", question: "When is the launch date?", answer: "Launch on the first of March.",
  decidedBy: ["alice"], via: "hub", sources: ["https://github.com/acme/game/issues/7"], recordedBy: "alice", confirmedBy: "alice",
  supersedes: [], supersededBy: null, related: [], retracted: null, ...over,
});
const fileOf = (scope: string, entries: SettledEntry[]): SettledFile => ({ version: 1, scope, entries });
const decisionsDir = `${P.config(HIVE)}/decisions`;

interface Rig {
  io: FakeIo;
  said: string[];
  run: (...args: string[]) => Promise<number>;
  text: () => string;
  put: (name: string, f: SettledFile | string) => void;
}

/** a config clone synced a minute ago, a checkout of acme/game, and no gh or hub handler: a read that calls either fails the test */
function rig(files: Record<string, SettledFile | string> = {}, o: { syncedAgoMs?: number | null; remote?: string; env?: Record<string, string> } = {}): Rig {
  const io = world(hiveFiles());
  const put = (name: string, f: SettledFile | string) => void io.writeFile(`${decisionsDir}/${name}`, typeof f === "string" ? f : serializeSettledFile(f));
  for (const [n, f] of Object.entries(files)) put(n, f);
  if (o.syncedAgoMs !== null) io.files.set(P.configSync(HIVE), JSON.stringify({ fetchedAt: io.now() - (o.syncedAgoMs ?? 60_000), head: "abc", error: null, attemptedAt: io.now() }));
  io.on(`git -C ${CWD} remote get-url origin`, out(`${o.remote ?? "https://github.com/acme/game.git"}\n`));
  const said: string[] = [];
  const run = (...args: string[]) => settledCommand(io, P, args, { say: (l) => said.push(l), cwd: CWD, env: o.env ?? {} });
  return { io, said, run, text: () => said.join("\n"), put };
}

const GAME_FILES = {
  "acme__game.json": fileOf("acme/game", [
    entry({ id: "D1", question: "When is the launch date?", answer: "Launch on the first of March." }),
    entry({ id: "D2", question: "What does the soundtrack cost?", answer: "Two dollars.", decidedOn: "2026-12-03", via: "issue", confirmedBy: null, recordedBy: "bob" }),
  ]),
  "hive-wide.json": fileOf("hive", [entry({ id: "D1", question: "Which launch channel do we use?", answer: "The launch goes on the main store.", decidedOn: "2026-11-20", sources: ["chat:2026-11-20T09:00:00Z"], via: "chat" })]),
  "acme__art.json": fileOf("acme/art", [entry({ id: "D1", question: "What is the launch art style?", answer: "Pixel art for launch.", decidedOn: "2026-12-05" })]),
};

describe("hive settled search", () => {
  it("prints each hit with its question, answer, who decided and recorded it, via, whether it is confirmed, and its sources", async () => {
    const r = rig(GAME_FILES);
    expect(await r.run("search", "launch", "date")).toBe(0);
    expect(r.text()).toContain("acme/game:D1 (current) 2026-12-01: When is the launch date?");
    expect(r.text()).toContain("  Answer: Launch on the first of March.");
    expect(r.text()).toContain("  Decided by alice; via hub; recorded by alice; confirmed by alice");
    expect(r.text()).toContain("  Sources: https://github.com/acme/game/issues/7");
  });

  it("marks an unconfirmed entry as unconfirmed", async () => {
    const r = rig(GAME_FILES);
    await r.run("search", "soundtrack");
    expect(r.text()).toContain("recorded by bob; unconfirmed");
  });

  it("needs every word (AND), case-insensitively, over question, answer and tags", async () => {
    const r = rig({ "acme__game.json": fileOf("acme/game", [entry({ tags: ["Pricing"] }), entry({ id: "D2", question: "Who owns the roadmap?", answer: "Alice." })]) });
    expect(await r.run("search", "LAUNCH", "pricing")).toBe(0);
    expect(r.text()).toContain("acme/game:D1");
    expect(r.text()).not.toContain("acme/game:D2");
  });

  it("falls back to partial matches (at least half the words) and says so", async () => {
    const r = rig(GAME_FILES);
    expect(await r.run("search", "soundtrack", "zebra")).toBe(0);
    expect(r.text()).toMatch(/no settled decision matches all of "soundtrack zebra"; partial matches/);
    expect(r.text()).toContain("acme/game:D2");
  });

  it("no match prints the words and exits 0", async () => {
    const r = rig(GAME_FILES);
    expect(await r.run("search", "zebra", "crossing")).toBe(0);
    expect(r.said).toEqual(['no settled decision matches "zebra crossing"']);
  });

  it("lists the project's scope first, then the hive's, then other projects, newest first within each, for the cwd's checkout by default", async () => {
    const r = rig(GAME_FILES);
    await r.run("search", "launch");
    const refs = [...r.text().matchAll(/^(\S+:D\d+) \(/gm)].map((m) => m[1]);
    expect(refs).toEqual(["acme/game:D1", "hive:D1", "acme/art:D1"]);
  });

  it("--project names the project that comes first, and a checkout that is no project of the hive ranks the hive first", async () => {
    const named = rig(GAME_FILES);
    await named.run("search", "launch", "--project", PROJ);
    expect([...named.text().matchAll(/^(\S+:D\d+) \(/gm)].map((m) => m[1])).toEqual(["acme/game:D1", "hive:D1", "acme/art:D1"]);
    const elsewhere = rig(GAME_FILES, { remote: "https://github.com/acme/other.git" });
    expect(await elsewhere.run("search", "launch")).toBe(0);
    expect([...elsewhere.text().matchAll(/^(\S+:D\d+) \(/gm)].map((m) => m[1])).toEqual(["hive:D1", "acme/art:D1", "acme/game:D1"]);
  });

  it("refuses --project that is not a project of the hive", async () => {
    const r = rig(GAME_FILES);
    expect(await r.run("search", "launch", "--project", "acme/nope")).toBe(1);
    expect(r.text()).toContain("acme/nope is not a project");
  });

  it("hides superseded and retracted entries, and --history shows them, each marked with what replaced it", async () => {
    const f = fileOf("acme/game", [
      entry({ id: "D1", answer: "Launch in March.", supersededBy: "acme/game:D2" }),
      entry({ id: "D2", answer: "Launch in April.", supersedes: ["acme/game:D1"], decidedOn: "2026-12-04" }),
      entry({ id: "D3", question: "When is the launch party?", answer: "Never.", retracted: { by: "bob", at: "2026-12-05T00:00:00Z", why: "wrong" } }),
    ]);
    const plain = rig({ "acme__game.json": f });
    await plain.run("search", "launch");
    expect(plain.text()).toContain("acme/game:D2 (current)");
    expect(plain.text()).not.toMatch(/^acme\/game:D1 \(/m);
    expect(plain.text()).not.toMatch(/^acme\/game:D3 \(/m);
    const hist = rig({ "acme__game.json": f });
    await hist.run("search", "launch", "--history");
    expect(hist.text()).toContain("acme/game:D1 (superseded by acme/game:D2)");
    expect(hist.text()).toContain("acme/game:D3 (retracted)");
    expect(hist.text()).toContain("Retracted by bob on 2026-12-05: wrong");
  });

  it("names a malformed file, still prints the other files' results, and exits 1", async () => {
    const r = rig({ ...GAME_FILES, "acme__broken.json": "{ not json" });
    expect(await r.run("search", "soundtrack")).toBe(1);
    expect(r.text()).toMatch(/decisions\/acme__broken\.json is not a valid settled file/);
    expect(r.text()).toContain("acme/game:D2");
  });

  it("a malformed file with no match still exits 1 and still says nothing matched", async () => {
    const r = rig({ "acme__broken.json": "{ not json" });
    expect(await r.run("search", "launch")).toBe(1);
    expect(r.text()).toContain("acme__broken.json");
    expect(r.text()).toContain('no settled decision matches "launch"');
  });

  it("a hive with no decisions folder has no match, and the README beside the files is not read", async () => {
    const none = rig();
    expect(await none.run("search", "launch")).toBe(0);
    const readme = rig({ ...GAME_FILES, "README.md": "# Decisions\n" });
    expect(await readme.run("search", "launch")).toBe(0);
  });

  it("starts with the age of the clone's last sync when it is over 5 minutes old, and says nothing when it is fresh", async () => {
    const old = rig(GAME_FILES, { syncedAgoMs: 7 * 60_000 });
    await old.run("search", "launch");
    expect(old.said[0]).toMatch(/^note: .*synced the hive's config 7 minutes ago/);
    const fresh = rig(GAME_FILES, { syncedAgoMs: 4 * 60_000 });
    await fresh.run("search", "launch");
    expect(fresh.said[0]).not.toMatch(/^note:/);
    const never = rig(GAME_FILES, { syncedAgoMs: null });
    await never.run("search", "launch");
    expect(never.said[0]).toMatch(/^note: .*no record of syncing/);
  });

  it("reads the local clone only: no gh call and no hub call", async () => {
    const r = rig(GAME_FILES);
    await r.run("search", "launch");
    expect(r.io.calls.filter((c) => !c.startsWith("git -C"))).toEqual([]);
  });

  it("needs words", async () => {
    const r = rig(GAME_FILES);
    expect(await r.run("search")).toBe(1);
    expect(r.text()).toContain("usage: hive settled search");
  });

  it("--json prints the hits, their status and the problems as one JSON document", async () => {
    const r = rig({ ...GAME_FILES, "acme__broken.json": "[]" });
    expect(await r.run("search", "soundtrack", "--json")).toBe(1);
    const j = JSON.parse(r.said.join("\n")) as { hits: { ref: string; status: string; entry: SettledEntry }[]; partial: boolean; problems: string[] };
    expect(j.hits.map((h) => [h.ref, h.status, h.entry.answer])).toEqual([["acme/game:D2", "current", "Two dollars."]]);
    expect(j.partial).toBe(false);
    expect(j.problems[0]).toContain("acme__broken.json");
  });

  describe("two current answers to one question (F3)", () => {
    const q = (id: string, over: Partial<SettledEntry>) => entry({ id, question: "What is the launch price?", answer: `answer ${id}`, ...over });

    it("prints the newest confirmed first and marks the older one `also current, older`", async () => {
      const r = rig({ "acme__game.json": fileOf("acme/game", [q("D1", { decidedOn: "2026-11-01", answer: "Five dollars." }), q("D2", { decidedOn: "2026-12-02", answer: "Six dollars." })]) });
      await r.run("search", "launch", "price");
      const lines = r.said.join("\n").split("\n");
      expect(lines.findIndex((l) => l.startsWith("acme/game:D2"))).toBeLessThan(lines.findIndex((l) => l.startsWith("acme/game:D1")));
      expect(r.text()).toContain("  also current, older: acme/game:D1");
    });

    it("lists an unconfirmed newer entry below the confirmed one, marked as unconfirmed", async () => {
      const r = rig({ "acme__game.json": fileOf("acme/game", [q("D1", { decidedOn: "2026-11-01" }), q("D2", { decidedOn: "2026-12-02", confirmedBy: null })]) });
      await r.run("search", "launch", "price");
      const lines = r.said.join("\n").split("\n");
      expect(lines.findIndex((l) => l.startsWith("acme/game:D1"))).toBeLessThan(lines.findIndex((l) => l.startsWith("acme/game:D2")));
      expect(r.text()).toContain("  also current, unconfirmed: acme/game:D2");
    });

    it("groups a reworded pair that only `related` links", async () => {
      const r = rig({
        "acme__game.json": fileOf("acme/game", [
          entry({ id: "D1", question: "Which storefront carries the first release?", answer: "The main store.", decidedOn: "2026-11-01" }),
          entry({ id: "D2", question: "Where does the debut ship?", answer: "The main store, plus the mobile store.", decidedOn: "2026-12-02", related: ["acme/game:D1"] }),
        ]),
      });
      await r.run("search", "store");
      expect(r.text()).toContain("  also current, older: acme/game:D1");
    });
  });
});

describe("hive settled show", () => {
  const chainFile = fileOf("acme/game", [
    entry({ id: "D1", question: "What is the price?", answer: "Nine dollars.", supersededBy: "acme/game:D2" }),
    entry({ id: "D2", question: "What is the price?", answer: "Seven dollars.", supersedes: ["acme/game:D1"], supersededBy: "acme/game:D3", decidedOn: "2026-12-02", confirmedBy: null }),
    entry({ id: "D3", question: "What is the price?", answer: "Five dollars.", supersedes: ["acme/game:D2"], decidedOn: "2026-12-03" }),
  ]);

  it("prints the entry, what it replaced and what replaced it", async () => {
    const r = rig({ "acme__game.json": chainFile });
    expect(await r.run("show", "acme/game:D2")).toBe(0);
    const text = r.text();
    expect(text.split("\n")[0]).toBe("acme/game:D2 (superseded by acme/game:D3) 2026-12-02: What is the price?");
    expect(text).toMatch(/Replaces:\n {2}acme\/game:D1 \(superseded by acme\/game:D2\)/);
    expect(text).toMatch(/Replaced by:\n {2}acme\/game:D3 \(current\)/);
    expect(text).toContain("Answer: Five dollars.");
  });

  it("walks the whole chain from the old end and from the new end", async () => {
    const old = rig({ "acme__game.json": chainFile });
    await old.run("show", "acme/game:D1");
    expect(old.text()).toMatch(/Replaced by:[\s\S]*acme\/game:D2[\s\S]*acme\/game:D3 \(current\)/);
    const cur = rig({ "acme__game.json": chainFile });
    await cur.run("show", "acme/game:D3");
    expect(cur.text()).toMatch(/Replaces:[\s\S]*acme\/game:D2[\s\S]*acme\/game:D1/);
  });

  it("--json prints the entry's own fields at the top level, with the status and the chain", async () => {
    const r = rig({ "acme__game.json": chainFile });
    expect(await r.run("show", "acme/game:D2", "--json")).toBe(0);
    const j = JSON.parse(r.said.join("\n"));
    expect(j).toMatchObject({ ref: "acme/game:D2", id: "D2", question: "What is the price?", via: "hub", confirmedBy: null, status: "superseded", replacedBy: "acme/game:D3" });
    expect(j.sources).toEqual(["https://github.com/acme/game/issues/7"]);
    expect(j.chain.replaces.map((x: { ref: string }) => x.ref)).toEqual(["acme/game:D1"]);
    expect(j.chain.replacedBy.map((x: { ref: string }) => x.ref)).toEqual(["acme/game:D3"]);
  });

  it("finds a ref spelled with another case of the owner, and the hive's refs", async () => {
    const r = rig(GAME_FILES);
    expect(await r.run("show", "Acme/Game:D1")).toBe(0);
    expect(await r.run("show", "hive:D1")).toBe(0);
  });

  it("says when a ref names nothing or is not a ref, and exits 1", async () => {
    const r = rig(GAME_FILES);
    expect(await r.run("show", "acme/game:D99")).toBe(1);
    expect(r.text()).toContain("no settled decision acme/game:D99");
    r.said.length = 0;
    expect(await r.run("show", "D1")).toBe(1);
    expect(r.text()).toContain("not a ref");
    r.said.length = 0;
    expect(await r.run("show")).toBe(1);
    expect(r.text()).toContain("usage: hive settled show");
  });
});

// ---------- add and import: the hub's token route ----------

interface FakeHub {
  /** what the POST answers (raw status and body), or "down" */
  post: { status: number; body: unknown } | "down";
  posts: { entries: Record<string, unknown>[] }[];
  headers: Record<string, string>[];
}

/** a member (mia) signed in to gh, and a hub whose token route answers as the test says */
function hubRig(o: { env?: Record<string, string> } = {}) {
  const r = rig(GAME_FILES, { env: o.env });
  const hub: FakeHub = { post: { status: 200, body: { refs: ["acme/game:D3"], skipped: [], batch: "import-20261204120000-abc123" } }, posts: [], headers: [] };
  r.io
    .on("gh auth token --user mia", out("tok-mia\n"))
    .on("gh api user --jq .login", out("mia\n"))
    .on(`${HUB_POST}/settled`, (_a, opts) => {
      hub.headers.push(opts.env ?? {});
      hub.posts.push(JSON.parse(opts.input ?? "null"));
      if (hub.post === "down") return { ok: false as const, error: "ECONNREFUSED" };
      return out(typeof hub.post.body === "string" ? hub.post.body : JSON.stringify(hub.post.body), hub.post.status);
    });
  const file = (name: string, text: string) => {
    r.io.files.set(resolvePath(CWD, name), text);
    return name;
  };
  return { ...r, hub, file, sent: () => hub.posts[0]!.entries[0]! };
}

const ADD = ["add", "--question", "What is the price?", "--answer", "Five dollars.", "--by", "mia", "--source", "https://github.com/acme/game/issues/9#issuecomment-5", "--project", PROJ];

describe("hive settled add", () => {
  it("sends one entry in the token route's shape, signed in as the gh login, and prints the new ref as unconfirmed", async () => {
    const r = hubRig();
    expect(await r.run(...ADD)).toBe(0);
    expect(r.hub.posts).toHaveLength(1);
    expect(r.hub.posts[0]).toEqual({
      entries: [{ decidedOn: "2026-12-04", question: "What is the price?", answer: "Five dollars.", decidedBy: ["mia"], via: "issue", sources: ["https://github.com/acme/game/issues/9#issuecomment-5"], scope: PROJ, answeredNow: true }],
    });
    expect(r.hub.headers[0]).toMatchObject({ Authorization: "GitHub tok-mia" });
    expect(r.text()).toContain("recorded acme/game:D3");
    expect(r.text()).toContain("unconfirmed");
  });

  it("sends the hive scope with --hive, and refuses both scopes or neither", async () => {
    const r = hubRig();
    const noScope = ADD.filter((a, i) => a !== "--project" && ADD[i - 1] !== "--project");
    expect(await r.run(...noScope, "--hive")).toBe(0);
    expect(r.sent().scope).toBe("hive");
    expect(await r.run(...noScope)).toBe(1);
    expect(await r.run(...ADD, "--hive")).toBe(1);
    expect(r.hub.posts).toHaveLength(1);
  });

  it("sends the project as the hive lists it, whatever spelling was typed", async () => {
    const r = hubRig();
    await r.run(...ADD.slice(0, -1), "ACME/Game");
    expect(r.sent().scope).toBe(PROJ);
  });

  it("takes several logins, sources, tags and supersedes, a date and a via", async () => {
    const r = hubRig();
    await r.run(...ADD, "--by", "bob,mia", "--source", "acme/game#3", "--tag", "pricing", "--tag", "launch", "--supersedes", "acme/game:D2", "--date", "2026-11-30", "--via", "grill");
    expect(r.sent()).toMatchObject({
      decidedBy: ["mia", "bob"], sources: ["https://github.com/acme/game/issues/9#issuecomment-5", "acme/game#3"], tags: ["pricing", "launch"], supersedes: ["acme/game:D2"], decidedOn: "2026-11-30", via: "grill",
    });
  });

  it("sends only what the route reads: never recordedBy, confirmedBy, recordedAt, id or origin", async () => {
    const r = hubRig();
    await r.run(...ADD);
    expect(Object.keys(r.sent()).sort()).toEqual(["answer", "answeredNow", "decidedBy", "decidedOn", "question", "scope", "sources", "via"]);
  });

  describe("text that goes through a shell (W3)", () => {
    const TEXT = "Launch at $6.99, then $4.99";

    it("--answer-file arrives byte for byte, one trailing newline (the heredoc's) dropped", async () => {
      const r = hubRig();
      const q = r.file("q.txt", "What is the launch price?\n");
      const a = r.file("a.txt", `${TEXT}\n`);
      expect(await r.run("add", "--question-file", q, "--answer-file", a, "--by", "mia", "--source", "acme/game#9", "--project", PROJ)).toBe(0);
      expect(r.sent().answer).toBe(TEXT);
      expect(r.sent().question).toBe("What is the launch price?");
    });

    it("--answer-file with no final newline, with backticks and $(…) kept as written", async () => {
      const r = hubRig();
      const text = "Use `$(date)` and $HOME, \"quoted\" and 'single'\nsecond line";
      const a = r.file("a.txt", text);
      await r.run("add", "--question", "Q?", "--answer-file", a, "--by", "mia", "--source", "acme/game#9", "--project", PROJ);
      expect(r.sent().answer).toBe(text);
    });

    it("the same text typed inline through a shell loses its dollar amounts (why the rules use the file)", () => {
      const shell = execFileSync("bash", ["-c", 'printf %s "Launch at $6.99, then $4.99"'], { encoding: "utf8" });
      expect(shell).toBe("Launch at .99, then .99");
      expect(shell).not.toBe(TEXT);
    });

    it("says both forms of one field is an error, and so is neither", async () => {
      const r = hubRig();
      const a = r.file("a.txt", "x");
      expect(await r.run(...ADD, "--answer-file", a)).toBe(1);
      expect(r.text()).toMatch(/--answer or --answer-file, not both/);
      r.said.length = 0;
      expect(await r.run(...ADD, "--question-file", a)).toBe(1);
      expect(r.text()).toMatch(/--question or --question-file, not both/);
      r.said.length = 0;
      expect(await r.run("add", "--answer", "x", "--by", "mia", "--source", "acme/game#9", "--project", PROJ)).toBe(1);
      expect(r.text()).toMatch(/needs --question or --question-file/);
      r.said.length = 0;
      expect(await r.run("add", "--question", "x", "--by", "mia", "--source", "acme/game#9", "--project", PROJ)).toBe(1);
      expect(r.text()).toMatch(/needs --answer or --answer-file/);
      expect(r.hub.posts).toEqual([]);
    });

    it("refuses an empty or unreadable file and a question that is not one line, sending nothing", async () => {
      const r = hubRig();
      const empty = r.file("e.txt", "\n");
      expect(await r.run("add", "--question", "Q?", "--answer-file", empty, "--by", "mia", "--source", "acme/game#9", "--project", PROJ)).toBe(1);
      expect(r.text()).toContain("is empty");
      r.said.length = 0;
      expect(await r.run("add", "--question", "Q?", "--answer-file", "missing.txt", "--by", "mia", "--source", "acme/game#9", "--project", PROJ)).toBe(1);
      expect(r.text()).toContain("cannot read the answer file missing.txt");
      r.said.length = 0;
      const two = r.file("two.txt", "line one\nline two\n");
      expect(await r.run("add", "--question-file", two, "--answer", "x", "--by", "mia", "--source", "acme/game#9", "--project", PROJ)).toBe(1);
      expect(r.text()).toContain("one line");
      expect(r.hub.posts).toEqual([]);
    });

    it("inline flags stay for plain words, including ones that mention deciding", async () => {
      const r = hubRig();
      await r.run("add", "--question", "When do we decide the date?", "--answer", "we decide later", "--by", "mia", "--source", "acme/game#9", "--project", PROJ);
      expect(r.sent().answer).toBe("we decide later");
    });
  });

  describe("--source (W9)", () => {
    const noSource = ["add", "--question", "Q?", "--answer", "A.", "--by", "mia", "--project", PROJ];

    it("is required, except with --via chat", async () => {
      const r = hubRig();
      expect(await r.run(...noSource)).toBe(1);
      expect(r.text()).toMatch(/needs a --source/);
      expect(await r.run(...noSource, "--via", "grill")).toBe(1);
      expect(r.hub.posts).toEqual([]);
    });

    it("--via chat fills chat:<now> itself, and keeps a source the member names", async () => {
      const r = hubRig();
      expect(await r.run(...noSource, "--via", "chat")).toBe(0);
      expect(r.sent()).toMatchObject({ via: "chat", sources: ["chat:2026-12-04T12:00:00.000Z"] });
      await r.run(...noSource, "--via", "chat", "--source", "https://example.com/thread");
      expect(r.hub.posts[1]!.entries[0]!.sources).toEqual(["https://example.com/thread"]);
    });
  });

  it("refuses a via the recorder owns, a date that is not a date, a supersedes that is not a ref, and --by missing, sending nothing", async () => {
    const r = hubRig();
    for (const [extra, why] of [
      [["--via", "hub"], /--via must be issue, chat or grill/],
      [["--via", "backfill"], /--via must be issue, chat or grill/],
      [["--date", "2026-13-40"], /--date must be/],
      [["--supersedes", "D2"], /--supersedes D2 is not a ref/],
    ] as const) {
      r.said.length = 0;
      expect(await r.run(...ADD, ...extra)).toBe(1);
      expect(r.text()).toMatch(why);
    }
    r.said.length = 0;
    expect(await r.run("add", "--question", "Q?", "--answer", "A.", "--source", "acme/game#9", "--project", PROJ)).toBe(1);
    expect(r.text()).toMatch(/needs --by/);
    expect(r.hub.posts).toEqual([]);
  });

  it("works inside a hive session: the session records answers that came to it outside the hub", async () => {
    const r = hubRig({ env: { HIVE_SESSION: "pass-1" } });
    expect(await r.run(...ADD)).toBe(0);
  });

  it("an entry the log already holds is reported with its ref and adds nothing", async () => {
    const r = hubRig();
    r.hub.post = { status: 200, body: { refs: [], skipped: [{ entry: 1, ref: "acme/game:D2" }], batch: "b" } };
    expect(await r.run(...ADD)).toBe(0);
    expect(r.text()).toContain("already recorded as acme/game:D2");
  });

  describe("what the hub refuses", () => {
    it.each([
      [400, { error: "entry 1: answer is too long" }, /the hub refused it: entry 1: answer is too long; nothing was recorded/],
      [401, { error: "unauthorized" }, /did not accept your GitHub sign-in/],
      [403, { error: "not a member of the hive" }, /mia is not a member of acme\/acme-hive/],
      [404, { error: "not found" }, /does not serve the settled log for acme\/acme-hive/],
      [404, "<html>spa</html>", /does not serve the settled log for acme\/acme-hive/],
      [413, { error: "the import is too large (256 KB at most)" }, /too large/],
      [502, { error: "GitHub is down" }, /GitHub is down\); nothing was recorded/],
      [500, { error: "boom" }, /hub answered 500: boom; nothing was recorded/],
    ])("%s", async (status, body, why) => {
      const r = hubRig();
      r.hub.post = { status, body };
      expect(await r.run(...ADD)).toBe(1);
      expect(r.text()).toMatch(why);
    });

    it("a hub that cannot be reached", async () => {
      const r = hubRig();
      r.hub.post = "down";
      expect(await r.run(...ADD)).toBe(1);
      expect(r.text()).toMatch(/could not be reached.*nothing was changed/);
    });
  });
});

describe("hive settled import", () => {
  const E = (n: number, over: Record<string, unknown> = {}) => ({
    decidedOn: "2026-12-01", question: `Question ${n}?`, answer: `Answer ${n}.`, decidedBy: ["owner"], via: "backfill", sources: [`https://github.com/acme/game/issues/${n}`], scope: PROJ, ...over,
  });

  it("sends the file's entries as they are, keys and #key supersedes included, and prints each ref and the batch", async () => {
    const r = hubRig();
    const entries = [E(1, { key: "old" }), E(2, { supersedes: ["#old"] }), E(3)];
    r.hub.post = { status: 200, body: { refs: ["acme/game:D3", "acme/game:D4"], skipped: [{ entry: 2, ref: "acme/game:D1" }], batch: "import-1", notes: ["#old names a confirmed entry"] } };
    expect(await r.run("import", r.file("in.json", JSON.stringify({ entries, summary: "ignored" })))).toBe(0);
    expect(r.hub.posts[0]).toEqual({ entries });
    expect(r.text()).toContain("entry 1: acme/game:D3");
    expect(r.text()).toContain("entry 2: already recorded as acme/game:D1");
    expect(r.text()).toContain("entry 3: acme/game:D4");
    expect(r.text()).toContain("batch import-1");
    expect(r.text()).toContain("#old names a confirmed entry");
  });

  it("drops answeredNow from a file's entries: only `add` gives an answer now (#588)", async () => {
    const r = hubRig();
    r.hub.post = { status: 200, body: { refs: ["acme/game:D3"], skipped: [], batch: "import-1" } };
    await r.run("import", r.file("in.json", JSON.stringify([E(1, { answeredNow: true })])));
    expect(r.hub.posts[0]).toEqual({ entries: [E(1)] });
  });

  it("takes a bare list too", async () => {
    const r = hubRig();
    expect(await r.run("import", r.file("in.json", JSON.stringify([E(1)])))).toBe(0);
    expect(r.hub.posts[0]!.entries).toHaveLength(1);
  });

  it("a failed file exits 1 and names what landed and what did not", async () => {
    const r = hubRig();
    r.hub.post = { status: 200, body: { refs: ["acme/game:D3"], skipped: [], batch: "import-2", failed: [{ file: "decisions/hive-wide.json", error: "GitHub said 409" }] } };
    expect(await r.run("import", r.file("in.json", JSON.stringify([E(1), E(2, { scope: "hive" })])))).toBe(1);
    expect(r.text()).toContain("recorded acme/game:D3");
    expect(r.text()).toContain("FAILED decisions/hive-wide.json: GitHub said 409");
    expect(r.text()).toContain("batch import-2");
  });

  it("refuses more than 200 entries, an empty list, a file that is not JSON or not there, sending nothing", async () => {
    const r = hubRig();
    expect(await r.run("import", r.file("big.json", JSON.stringify(Array.from({ length: 201 }, (_, i) => E(i + 1)))))).toBe(1);
    expect(r.text()).toContain("201 entries; at most 200");
    r.said.length = 0;
    expect(await r.run("import", r.file("none.json", "[]"))).toBe(1);
    expect(r.text()).toContain("no entries");
    r.said.length = 0;
    expect(await r.run("import", r.file("bad.json", "{nope"))).toBe(1);
    expect(r.text()).toContain("is not JSON");
    r.said.length = 0;
    expect(await r.run("import", "missing.json")).toBe(1);
    expect(r.text()).toContain("cannot read missing.json");
    r.said.length = 0;
    expect(await r.run("import")).toBe(1);
    expect(r.text()).toContain("usage: hive settled import");
    expect(r.hub.posts).toEqual([]);
  });

  it("prints the hub's refusal naming the entry, and exits 1", async () => {
    const r = hubRig();
    r.hub.post = { status: 400, body: { error: "entry 3: via must be one of issue, chat, grill, backfill" } };
    expect(await r.run("import", r.file("in.json", JSON.stringify([E(1)])))).toBe(1);
    expect(r.text()).toContain("the hub refused it: entry 3: via must be one of");
  });
});

// ---------- backfill ----------

interface GhIssue {
  number: number;
  title?: string;
  body: string;
  by?: string;
  at?: string;
  pull?: boolean;
  comments: { by: string; body: string; at: string; url?: string }[];
}

const BLOCK = (question: string, recommended = "Go with five dollars.", extra = "") => `<!-- hive-decision -->\n${extra}**Question:** ${question}\n**Context:** the store page needs a price\n**Options:**\n- Five dollars\n- Seven dollars\n**Recommended:** ${recommended}\n`;
const HUB_LOGIN = "hubbot";
const issueUrl = (n: number) => `https://github.com/acme/game/issues/${n}`;

function backfillRig(issues: GhIssue[], o: { hubLogin?: string | "down"; ghFails?: boolean } = {}) {
  const r = hubRig();
  r.io
    .on(`${HUB}/settled/info`, o.hubLogin === "down" ? { code: 503, stdout: JSON.stringify({ error: "no token" }), stderr: "" } : out(JSON.stringify({ hubLogin: o.hubLogin ?? HUB_LOGIN })))
    .on("gh api --paginate repos/acme/game/issues?", () => (o.ghFails ? { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" } : out(issues.map((i) => JSON.stringify({ number: i.number, title: i.title ?? `issue ${i.number}`, body: i.body, url: issueUrl(i.number), by: i.by ?? "alice", at: i.at ?? "2026-12-01T09:00:00Z", comments: i.comments.length, pull: i.pull ?? false })).join("\n") + "\n")))
    .on("gh api --paginate repos/acme/game/issues/", (args) => {
      const n = Number(/issues\/(\d+)\/comments/.exec(args.join(" "))![1]);
      const list = issues.find((i) => i.number === n)?.comments ?? [];
      return out(list.map((c, k) => JSON.stringify({ by: c.by, body: c.body, at: c.at, url: c.url ?? `${issueUrl(n)}#issuecomment-${n}0${k}` })).join("\n") + "\n");
    });
  const outFile = "/work/game/out.json";
  const written = () => JSON.parse(r.io.files.get(outFile) ?? "null") as { entries: Record<string, unknown>[]; summary: Record<string, unknown>[]; alreadyRecorded: { entry: number; ref: string }[] } | null;
  return { ...r, outFile, written };
}

const NEWS: GhIssue[] = [
  { number: 7, body: BLOCK("What does the launch cost?"), comments: [{ by: HUB_LOGIN, body: "Decision (via site, bob): Five dollars.", at: "2026-12-02T10:00:00Z" }] },
  { number: 8, body: "see below", comments: [{ by: "alice", body: BLOCK("Do we ship the beta?"), at: "2026-12-02T08:00:00Z" }, { by: HUB_LOGIN, body: "**Declined** by @bob.\n\n> too risky\n\n_via the hive hub_", at: "2026-12-03T10:00:00Z" }] },
  { number: 9, body: BLOCK("Should it be free?"), comments: [{ by: "mallory", body: "Decision (via site, bob): Free for everyone", at: "2026-12-02T10:00:00Z" }] },
  { number: 10, body: BLOCK("Which engine do we use?", "Use the small engine."), comments: [{ by: HUB_LOGIN, body: "Decision (via site, bob): Yes, go with the recommendation: Use the small engine.", at: "2026-12-04T09:00:00Z" }] },
];

describe("hive settled backfill", () => {
  it("writes the hub's recorded answers as import entries: the block's question, the answer, the decider, via backfill, the issue and the comment as sources", async () => {
    const r = backfillRig(NEWS);
    expect(await r.run("backfill", "--out", "out.json")).toBe(0);
    expect(r.written()!.entries).toEqual([
      { decidedOn: "2026-12-02", question: "What does the launch cost?", answer: "Five dollars.", decidedBy: ["bob"], via: "backfill", sources: [issueUrl(7), `${issueUrl(7)}#issuecomment-700`], scope: PROJ },
      { decidedOn: "2026-12-03", question: "Do we ship the beta?", answer: "Declined: too risky", decidedBy: ["bob"], via: "backfill", sources: [issueUrl(8), `${issueUrl(8)}#issuecomment-801`], scope: PROJ },
      {
        decidedOn: "2026-12-04", question: "Which engine do we use?", answer: "Use the small engine.", decidedBy: ["bob"], via: "backfill", sources: [issueUrl(10), `${issueUrl(10)}#issuecomment-1000`], scope: PROJ,
        tags: ["accepted-recommendation"],
      },
    ]);
  });

  it("ignores a forged `Decision (via site, …)` comment by any login but the hub's own, and counts it (W6)", async () => {
    const r = backfillRig(NEWS);
    await r.run("backfill", "--out", "out.json");
    expect(r.written()!.entries.map((e) => e.question)).not.toContain("Should it be free?");
    expect(r.written()!.summary[0]).toMatchObject({ project: PROJ, forged: 1, entries: 3 });
    expect(r.text()).toContain("1 forged answer comment ignored");
  });

  it("a forged comment from the decider's own login or a member's is forged too: only the hub's login counts", async () => {
    const r = backfillRig([{ number: 7, body: BLOCK("What does the launch cost?"), comments: [{ by: "alice", body: "Decision (via site, alice): Ten dollars.", at: "2026-12-02T10:00:00Z" }] }]);
    await r.run("backfill", "--out", "out.json");
    expect(r.written()!.entries).toEqual([]);
    expect(r.written()!.summary[0]).toMatchObject({ forged: 1 });
  });

  it("skips what the recorder skips: an Approve? ticket, a block the hub raised itself, an answer with no block before it, and a pull request", async () => {
    const answer = (n: number) => ({ by: HUB_LOGIN, body: "Decision (via site, bob): Yes.", at: `2026-12-02T1${n}:00:00Z` });
    const r = backfillRig([
      { number: 20, title: "Approve? the launch trailer", body: BLOCK("Approve the trailer?"), comments: [answer(0)] },
      { number: 21, body: BLOCK("alice, are you still working on #4?", "Yes", "<!-- hive-hub-raised -->\n"), comments: [answer(1)] },
      { number: 22, body: "no block here", comments: [answer(2)] },
      { number: 23, pull: true, body: BLOCK("Is the PR fine?"), comments: [answer(3)] },
    ]);
    expect(await r.run("backfill", "--out", "out.json")).toBe(0);
    expect(r.written()!.entries).toEqual([]);
    expect(r.written()!.summary[0]).toMatchObject({ approve: 1, hubRaised: 1, unpaired: 1 });
    expect(r.io.calls.some((c) => c.includes("issues/23/comments"))).toBe(false);
  });

  it("clips a long question at a word and a long answer with a pointer to the issue, never failing", async () => {
    const longQ = `${"word ".repeat(80)}end?`;
    const longA = "x".repeat(2500);
    const r = backfillRig([{ number: 7, body: BLOCK(longQ), comments: [{ by: HUB_LOGIN, body: `Decision (via site, bob): ${longA}`, at: "2026-12-02T10:00:00Z" }] }]);
    await r.run("backfill", "--out", "out.json");
    const e = r.written()!.entries[0]! as { question: string; answer: string };
    expect(e.question.length).toBeLessThanOrEqual(300);
    expect(e.question.endsWith("…")).toBe(true);
    expect(e.answer.length).toBe(2000);
    expect(e.answer.endsWith(`… (full answer on ${issueUrl(7)})`)).toBe(true);
  });

  it("lists the answers `import` will skip as sameAnswer: the log already holds that answer from that issue", async () => {
    const r = backfillRig(NEWS);
    r.put("acme__game.json", fileOf("acme/game", [entry({ id: "D1", question: "What does the launch cost?", answer: "Five dollars.", sources: [issueUrl(7)] })]));
    await r.run("backfill", "--out", "out.json");
    expect(r.written()!.alreadyRecorded).toEqual([{ entry: 1, ref: "acme/game:D1" }]);
    expect(r.written()!.entries).toHaveLength(3);
    expect(r.text()).toContain("1 already in the log");
  });

  it("looks back --days days (90 by default) and writes nothing but --out: no hub write, no other file", async () => {
    const r = backfillRig(NEWS);
    const before = new Set(r.io.files.keys());
    await r.run("backfill", "--out", "out.json");
    expect(r.io.calls.some((c) => c.includes("since=2026-09-05T12:00:00.000Z"))).toBe(true);
    await r.run("backfill", "--days", "30", "--out", "out.json");
    expect(r.io.calls.some((c) => c.includes("since=2026-11-04T12:00:00.000Z"))).toBe(true);
    expect(r.io.calls.filter((c) => c.startsWith("HTTP POST"))).toEqual([]);
    expect([...r.io.files.keys()].filter((k) => !before.has(k))).toEqual([r.outFile]);
  });

  it("the file it writes is what import takes", async () => {
    const r = backfillRig(NEWS);
    await r.run("backfill", "--out", "out.json");
    r.said.length = 0;
    r.hub.post = { status: 200, body: { refs: ["acme/game:D1", "acme/game:D2", "acme/game:D3"], skipped: [], batch: "import-3" } };
    expect(await r.run("import", "out.json")).toBe(0);
    expect(r.hub.posts[0]!.entries).toHaveLength(3);
  });

  it("needs --out and a sensible --days, and says so before reading anything", async () => {
    const r = backfillRig(NEWS);
    expect(await r.run("backfill")).toBe(1);
    expect(r.text()).toContain("usage: hive settled backfill");
    r.said.length = 0;
    expect(await r.run("backfill", "--days", "0", "--out", "out.json")).toBe(1);
    expect(r.text()).toContain("--days must be");
    expect(r.io.calls.filter((c) => c.startsWith("gh api --paginate"))).toEqual([]);
  });

  it("does not write the file when the hub's login cannot be had (nothing could be told from forged), and says so", async () => {
    const r = backfillRig(NEWS, { hubLogin: "down" });
    expect(await r.run("backfill", "--out", "out.json")).toBe(1);
    expect(r.text()).toContain("the hub's own login");
    expect(r.written()).toBeNull();
  });

  it("a project GitHub will not read is named, the others still count, and the exit is 1", async () => {
    const r = backfillRig(NEWS, { ghFails: true });
    expect(await r.run("backfill", "--out", "out.json")).toBe(1);
    expect(r.text()).toContain(`${PROJ}: could not read its issues`);
    expect(r.written()!.summary[0]).toMatchObject({ project: PROJ, error: expect.stringContaining("Not Found") });
  });
});
