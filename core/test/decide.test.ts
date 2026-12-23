// The Decisions panel from a member's terminal (#564): `hive decisions` and `hive decide` against the fake I/O layer and a fake hub.
import { resolve as resolvePath } from "node:path";
import { describe, expect, it } from "vitest";
import { decideCommand, snapshotPath, type DecisionItem } from "../src/decide.js";
import { out, type FakeIo } from "../src/io/fake.js";
import { DECISION_BUSY, DECISION_CHANGED, DECISION_NOT_WAITING } from "../src/shared/decisions.js";
import { HIVE, P, PROJ, hiveFiles, world } from "./helpers.js";

const CWD = "/work/game";
const HUB = `HTTP GET https://hub.example/hives/${HIVE}`;
const HUB_POST = `HTTP POST https://hub.example/hives/${HIVE}`;
const Q = encodeURIComponent(PROJ);
const SNAP = snapshotPath(P, HIVE, "mia", PROJ);

const block = (over: Partial<NonNullable<DecisionItem["block"]>> = {}) => ({ question: "Ship it?", context: "line one\nline two", options: ["red", "green", "blue"], recommended: "Go green,\nthen ship.", ...over });
const question = (n: number, over: Partial<DecisionItem> = {}): DecisionItem => ({ kind: "question", number: n, title: `question ${n}`, url: `https://github.com/${PROJ}/issues/${n}`, author: "bob", channel: null, quote: "", block: block(), ...over });
const suggestion = (n: number, over: Partial<DecisionItem> = {}): DecisionItem => ({ kind: "suggestion", number: n, title: `suggestion ${n}`, url: `https://github.com/${PROJ}/issues/${n}`, author: "dana", channel: "game-bugs", quote: "the menu is slow", block: null, ...over });

interface Hub {
  list: DecisionItem[];
  unread: boolean;
  /** how the list answers: ok, or a raw status and body */
  listAs: "ok" | { status: number; body: string } | "down";
  /** the fresh single-item read of each number: an item, "gone", or a raw status and body */
  fresh: Map<number, DecisionItem | "gone" | { status: number; body: string }>;
  /** what the POST answers */
  post: { status: number; body: string };
  posts: { path: string; body: unknown }[];
  headers: Record<string, string>[];
}

function rig(opts: { env?: Record<string, string>; remote?: string } = {}) {
  const io = world(hiveFiles());
  const hub: Hub = { list: [], unread: false, listAs: "ok", fresh: new Map(), post: { status: 204, body: "" }, posts: [], headers: [] };
  const said: string[] = [];
  io.on("gh auth token --user mia", out("tok-mia\n"))
    .on("gh api user --jq .login", out("mia\n"))
    .on(`git -C ${CWD} remote get-url origin`, out(`${opts.remote ?? "https://github.com/acme/game.git"}\n`))
    .on(`${HUB}/decisions?project=`, (_a, o) => {
      hub.headers.push(o.env ?? {});
      if (hub.listAs === "down") return { ok: false as const, error: "ECONNREFUSED" };
      if (hub.listAs !== "ok") return out(hub.listAs.body, hub.listAs.status);
      return out(JSON.stringify({ hive: HIVE, project: PROJ, decisions: hub.list, unread: hub.unread }));
    })
    .on(`${HUB}/decisions/`, (args) => {
      const n = Number(/decisions\/(\d+)/.exec(args.join(" "))![1]);
      const f = hub.fresh.get(n);
      if (f === undefined || f === "gone") return out(JSON.stringify({ error: `#${n} ${DECISION_NOT_WAITING}` }), 404);
      if ("status" in f && "body" in f && !("kind" in f)) return out(f.body, f.status);
      return out(JSON.stringify({ item: f }));
    })
    .on(`${HUB_POST}/decisions/`, (args, o) => {
      hub.posts.push({ path: args[1]!.replace(`https://hub.example/hives/${HIVE}`, ""), body: JSON.parse(o.input ?? "null") });
      return out(hub.post.body, hub.post.status);
    });
  const run = (cmd: string, args: string[] = [], env: Record<string, string> = opts.env ?? {}) => decideCommand(io, P, cmd, args, { say: (l) => said.push(l), cwd: CWD, env });
  /** list first, as a member does: the snapshot is what every answer is made from */
  const listed = async (items: DecisionItem[]) => {
    hub.list = items;
    expect(await run("decisions", ["--project", PROJ])).toBe(0);
    said.length = 0;
    hub.headers.length = 0;
    io.calls.length = 0;
  };
  const httpCalls = (io: FakeIo) => io.calls.filter((c) => c.startsWith("HTTP "));
  const snapshot = () => JSON.parse(io.files.get(SNAP) ?? "null") as { items: DecisionItem[]; login: string; project: string; hive: string } | null;
  const file = (name: string, text: string) => {
    io.files.set(resolvePath(CWD, name), text);
    return name;
  };
  return { io, hub, said, run, listed, httpCalls: () => httpCalls(io), snapshot, file };
}

describe("hive decisions", () => {
  it("lists the panel's items with options numbered from 1, says a blockless question is being rewritten, and saves a snapshot under the login", async () => {
    const r = rig();
    r.hub.list = [question(12), question(13, { block: null }), suggestion(14)];
    expect(await r.run("decisions", ["--project", PROJ])).toBe(0);
    const text = r.said.join("\n");
    expect(text).toContain(`3 waiting for a decision in ${PROJ}:`);
    expect(text).toContain("#12 question: question 12");
    expect(text).toContain("    1. red\n    2. green\n    3. blue");
    expect(text).toContain("    Go green,\n    then ship.");
    expect(text).toContain("#13 question: question 13 (being rewritten");
    expect(text).toContain("#14 suggestion: suggestion 14 (from dana in #game-bugs)");
    expect(text).toContain("the menu is slow");
    expect(SNAP).toBe("/home/me/.claude-hive/cache/decisions/acme__acme-hive/mia/acme__game.json");
    expect(r.snapshot()).toMatchObject({ hive: HIVE, project: PROJ, login: "mia" });
    expect(r.snapshot()!.items.map((i) => i.number)).toEqual([12, 13, 14]);
  });

  it("signs the request with the active gh login's token", async () => {
    const r = rig();
    await r.run("decisions", ["--project", PROJ]);
    expect(r.hub.headers[0]).toMatchObject({ Authorization: "GitHub tok-mia" });
  });

  it("--json prints what the hub sent; an unread project is warned about; an empty panel is said", async () => {
    const r = rig();
    r.hub.list = [question(12)];
    expect(await r.run("decisions", ["--project", PROJ, "--json"])).toBe(0);
    expect(JSON.parse(r.said[0]!)).toMatchObject({ project: PROJ, unread: false, decisions: [{ number: 12 }] });
    r.said.length = 0;
    r.hub.list = [];
    r.hub.unread = true;
    await r.run("decisions", ["--project", PROJ]);
    expect(r.said.join("\n")).toMatch(/WARNING: the hub could not read acme\/game .*missing items or old, not empty/);
    expect(r.said.join("\n")).toContain("nothing is waiting for a decision");
    expect(r.snapshot()!.items).toEqual([]);
  });

  it("marks the recommended option, with its number unchanged, in the list and in --json (#600)", async () => {
    const r = rig();
    r.hub.list = [question(12, { block: block({ recommended: "Green. It is ready." }) }), question(13), suggestion(14)];
    expect(await r.run("decisions", ["--project", PROJ])).toBe(0);
    expect(r.said.filter((l) => l.includes("(recommended)"))).toEqual(["    2. green (recommended)"]);
    r.said.length = 0;
    await r.run("decisions", ["--project", PROJ, "--json"]);
    expect((JSON.parse(r.said[0]!).decisions as { recommendedOption: number | null }[]).map((d) => d.recommendedOption)).toEqual([2, null, null]);
  });

  it("sends the hive's own spelling of the project, whatever the member typed, and files the snapshot under it", async () => {
    for (const typed of ["game", "ACME/GAME", "other-owner/game"]) {
      const r = rig();
      r.hub.list = [question(12)];
      expect(await r.run("decisions", ["--project", typed])).toBe(0);
      expect(r.httpCalls()).toEqual([`HTTP GET https://hub.example/hives/${HIVE}/decisions?project=${Q}`]);
      expect(r.snapshot()!.project).toBe(PROJ);
    }
  });

  it("without --project it uses the project of the folder it runs in", async () => {
    const r = rig();
    r.hub.list = [question(12)];
    expect(await r.run("decisions")).toBe(0);
    expect(r.httpCalls()).toEqual([`HTTP GET https://hub.example/hives/${HIVE}/decisions?project=${Q}`]);
  });

  it("is read-only, so a hive session may run it", async () => {
    const r = rig({ env: { HIVE_SESSION: "acme/acme-hive:alice" } });
    r.hub.list = [question(12)];
    expect(await r.run("decisions", ["--project", PROJ])).toBe(0);
  });

  it("--item reads one item fresh and replaces its snapshot entry; a gone item drops its entry (exit 4)", async () => {
    const r = rig();
    await r.listed([question(12), suggestion(14)]);
    r.hub.fresh.set(12, question(12, { block: block({ recommended: "Go blue." }) }));
    expect(await r.run("decisions", ["--project", PROJ, "--item", "12", "--json"])).toBe(0);
    expect(JSON.parse(r.said[0]!).item.block.recommended).toBe("Go blue.");
    expect(r.httpCalls().at(-1)).toBe(`HTTP GET https://hub.example/hives/${HIVE}/decisions/12?project=${Q}`);
    expect(r.snapshot()!.items.map((i) => [i.number, i.block?.recommended ?? null])).toEqual([[12, "Go blue."], [14, null]]);
    r.said.length = 0;
    r.hub.fresh.set(14, "gone");
    expect(await r.run("decisions", ["--project", PROJ, "--item", "14"])).toBe(4);
    expect(r.said.join("\n")).toContain(`#14 ${DECISION_NOT_WAITING}`);
    expect(r.snapshot()!.items.map((i) => i.number)).toEqual([12]);
  });

  it("an older hub (a 200 or a 404 that is not JSON) is said, and nothing is saved", async () => {
    for (const status of [200, 404]) {
      const r = rig();
      r.hub.listAs = { status, body: "<!doctype html><html></html>" };
      expect(await r.run("decisions", ["--project", PROJ])).toBe(1);
      expect(r.said.join("\n")).toContain("does not serve decisions to the terminal yet");
      expect(r.snapshot()).toBeNull();
    }
  });

  it("a JSON 404 keeps its own message; 401, 403, 429 and 503 each say what to do", async () => {
    const cases: [number, string, RegExp][] = [
      [404, JSON.stringify({ error: "no project acme/game in this hive" }), /no project acme\/game in this hive/],
      [401, JSON.stringify({ error: "x" }), /gh auth login/],
      [403, JSON.stringify({ error: "mia is not a member of the hive" }), /not a member of acme\/acme-hive/],
      [429, JSON.stringify({ error: "wait a moment" }), /wait a moment/],
      [503, JSON.stringify({ error: "x" }), /try again in a minute/],
    ];
    for (const [status, body, why] of cases) {
      const r = rig();
      r.hub.listAs = { status, body };
      expect(await r.run("decisions", ["--project", PROJ])).toBe(1);
      expect(r.said.join("\n")).toMatch(why);
    }
  });

  it("a hub that cannot be reached says nothing was changed", async () => {
    const r = rig();
    r.hub.listAs = "down";
    expect(await r.run("decisions", ["--project", PROJ])).toBe(1);
    expect(r.said.join("\n")).toMatch(/could not be reached.*nothing was changed/);
  });

  it("strips terminal control characters from item text", async () => {
    const r = rig();
    r.hub.list = [question(12, { title: "evil\u001b[2Jtitle" })];
    await r.run("decisions", ["--project", PROJ]);
    expect(r.said.join("\n")).not.toContain("\u001b");
  });
});

describe("hive decide: what it refuses before any call to the hub", () => {
  const noHub = (r: ReturnType<typeof rig>) => expect(r.httpCalls()).toEqual([]);

  it("refuses when HIVE_SESSION is present at all, even empty", async () => {
    const r = rig({ env: { HIVE_SESSION: "" } });
    await r.listed([question(12)]);
    expect(await r.run("decide", ["12", "--project", PROJ, "--yes"])).toBe(1);
    expect(r.said.join("\n")).toContain("a hive session never answers decisions");
    noHub(r);
  });

  it("refuses in a hive session", async () => {
    const r = rig({ env: { HIVE_SESSION: "acme/acme-hive:alice" } });
    await r.listed([question(12)]);
    expect(await r.run("decide", ["12", "--project", PROJ, "--yes"])).toBe(1);
    expect(r.said.join("\n")).toContain("a hive session never answers decisions");
    noHub(r);
  });

  it("refuses --as: an answer is made as the machine's own login", async () => {
    const r = rig();
    await r.listed([question(12)]);
    expect(await r.run("decide", ["12", "--project", PROJ, "--yes", "--as", "bob"])).toBe(1);
    expect(r.said.join("\n")).toContain("--as is refused");
    noHub(r);
  });

  it("every verb needs the item in the snapshot", async () => {
    const r = rig();
    r.file("a.md", "mine");
    for (const verb of [["--yes"], ["--option", "1"], ["--answer-file", "a.md"], ["--approve"], ["--deny"]]) {
      r.said.length = 0;
      expect(await r.run("decide", ["12", "--project", PROJ, ...verb])).toBe(1);
      expect(r.said.join("\n")).toContain("run `hive decisions --project acme/game` first");
    }
    await r.listed([question(13)]);
    expect(await r.run("decide", ["12", "--project", PROJ, "--yes"])).toBe(1);
    noHub(r);
  });

  it("verbs are bound to the item's kind: a question is never approved or declined, a suggestion never answered with a block verb", async () => {
    const r = rig();
    r.file("a.md", "mine");
    await r.listed([question(12), question(13, { block: null }), suggestion(14)]);
    const refused = async (n: string, verb: string[], why: RegExp) => {
      r.said.length = 0;
      expect(await r.run("decide", [n, "--project", PROJ, ...verb])).toBe(1);
      expect(r.said.join("\n")).toMatch(why);
    };
    await refused("12", ["--approve"], /is a question/);
    await refused("12", ["--deny"], /is a question/);
    await refused("13", ["--yes"], /being rewritten/);
    await refused("13", ["--answer-file", "a.md"], /being rewritten/);
    await refused("14", ["--yes"], /is a suggestion/);
    await refused("14", ["--option", "1"], /is a suggestion/);
    await refused("14", ["--answer-file", "a.md"], /is a suggestion/);
    await refused("12", ["--yes", "--note-file", "a.md"], /--note-file goes with/);
    await refused("12", [], /say exactly one of/);
    await refused("12", ["--yes", "--approve"], /say exactly one of/);
    noHub(r);
  });

  it("--option counts from 1 (the way options are shown): 0, one past the last, and words are refused", async () => {
    const r = rig();
    await r.listed([question(12), question(13, { block: block({ options: [] }) })]);
    for (const bad of ["0", "4", "-1", "1.5", "two"]) {
      r.said.length = 0;
      expect(await r.run("decide", ["12", "--project", PROJ, "--option", bad])).toBe(1);
      expect(r.said.join("\n")).toContain("numbered 1 to 3");
    }
    r.said.length = 0;
    expect(await r.run("decide", ["13", "--project", PROJ, "--option", "1"])).toBe(1);
    expect(r.said.join("\n")).toContain("no options to pick");
    noHub(r);
  });

  it("refuses an empty, over-long or unreadable answer file, and unknown options", async () => {
    const r = rig();
    await r.listed([question(12)]);
    r.file("empty.md", "\n");
    r.file("long.md", "x".repeat(2001));
    for (const [args, why] of [
      [["--answer-file", "empty.md"], /is empty/],
      [["--answer-file", "long.md"], /at most 2000/],
      [["--answer-file", "missing.md"], /cannot read the answer file missing.md/],
      [["--frob"], /unknown option --frob/],
    ] as [string[], RegExp][]) {
      r.said.length = 0;
      expect(await r.run("decide", ["12", "--project", PROJ, ...args])).toBe(1);
      expect(r.said.join("\n")).toMatch(why);
    }
    noHub(r);
  });
});

describe("hive decide: the answer", () => {
  it("--yes sends the snapshot's recommendation as `expect`, byte for byte (a multi-line one), to the project as the hive spells it", async () => {
    const r = rig();
    await r.listed([question(12), suggestion(14)]);
    expect(await r.run("decide", ["12", "--project", "game", "--yes"])).toBe(0);
    expect(r.hub.posts).toEqual([{ path: `/decisions/12?project=${Q}`, body: { verdict: "approve", expect: "Go green,\nthen ship." } }]);
    expect(r.said.join("\n")).toContain("answered acme/game#12: accepted the recommendation");
    expect(r.snapshot()!.items.map((i) => i.number)).toEqual([14]);
  });

  it("--option 1 is the hub's option 0 and expects the first option's text; --option 3 is index 2", async () => {
    const r = rig();
    await r.listed([question(12)]);
    expect(await r.run("decide", ["12", "--project", PROJ, "--option", "1"])).toBe(0);
    await r.listed([question(12)]);
    expect(await r.run("decide", ["12", "--project", PROJ, "--option", "3"])).toBe(0);
    expect(r.hub.posts.map((x) => x.body)).toEqual([
      { verdict: "approve", option: 0, expect: "red" },
      { verdict: "approve", option: 2, expect: "blue" },
    ]);
  });

  it("--answer-file reads the item fresh first, then sends the text with one trailing newline stripped (no `expect`: the text path has none)", async () => {
    const r = rig();
    await r.listed([question(12)]);
    r.hub.fresh.set(12, question(12));
    r.file("a.md", "my own words\n\nsecond para\n\n");
    expect(await r.run("decide", ["12", "--project", PROJ, "--answer-file", "a.md"])).toBe(0);
    expect(r.httpCalls().map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual(["HTTP GET", "HTTP POST"]);
    expect(r.hub.posts[0]!.body).toEqual({ verdict: "approve", text: "my own words\n\nsecond para\n" });
  });

  it("--answer-file on a block that changed since it was shown is exit 3: nothing is sent, the snapshot holds the fresh block, and --yes then expects the new recommendation", async () => {
    const r = rig();
    await r.listed([question(12)]);
    r.hub.fresh.set(12, question(12, { block: block({ recommended: "Go blue." }) }));
    r.file("a.md", "mine");
    expect(await r.run("decide", ["12", "--project", PROJ, "--answer-file", "a.md"])).toBe(3);
    expect(r.hub.posts).toEqual([]);
    expect(r.said.join("\n")).toContain(`#12 ${DECISION_CHANGED}`);
    expect(r.said.join("\n")).toContain("Go blue.");
    expect(r.snapshot()!.items[0]!.block!.recommended).toBe("Go blue.");
    expect(await r.run("decide", ["12", "--project", PROJ, "--yes"])).toBe(0);
    expect(r.hub.posts[0]!.body).toEqual({ verdict: "approve", expect: "Go blue." });
  });

  it("--answer-file on an item that is gone is exit 4 and drops its entry", async () => {
    const r = rig();
    await r.listed([question(12)]);
    r.file("a.md", "mine");
    expect(await r.run("decide", ["12", "--project", PROJ, "--answer-file", "a.md"])).toBe(4);
    expect(r.hub.posts).toEqual([]);
    expect(r.snapshot()!.items).toEqual([]);
  });

  it("--approve and --deny on a suggestion send the note or reason from the file, or nothing", async () => {
    const r = rig();
    await r.listed([suggestion(14), suggestion(15), suggestion(16)]);
    for (const n of [14, 15, 16]) r.hub.fresh.set(n, suggestion(n));
    r.file("n.md", "looks right\n");
    expect(await r.run("decide", ["14", "--project", PROJ, "--approve", "--note-file", "n.md"])).toBe(0);
    expect(await r.run("decide", ["15", "--project", PROJ, "--deny", "--note-file", "n.md"])).toBe(0);
    expect(await r.run("decide", ["16", "--project", PROJ, "--approve"])).toBe(0);
    expect(r.hub.posts.map((x) => x.body)).toEqual([
      { verdict: "approve", text: "looks right" },
      { verdict: "deny", text: "looks right" },
      { verdict: "approve" },
    ]);
    expect(r.said.join("\n")).toContain("acme/game#15: declined");
  });
});

describe("hive decide: --approve and --deny read the suggestion fresh first", () => {
  it.each([["--approve"], ["--deny"]])("%s on a suggestion that became a question is exit 3: no POST, the snapshot holds the question", async (verb) => {
    const r = rig();
    await r.listed([suggestion(14)]);
    r.hub.fresh.set(14, question(14));
    expect(await r.run("decide", ["14", "--project", PROJ, verb])).toBe(3);
    expect(r.hub.posts).toEqual([]);
    expect(r.said.join("\n")).toContain(`#14 ${DECISION_CHANGED}`);
    expect(r.snapshot()!.items[0]!.kind).toBe("question");
  });

  it("--approve on a suggestion that is gone is exit 4, no POST, and drops its entry", async () => {
    const r = rig();
    await r.listed([suggestion(14)]);
    expect(await r.run("decide", ["14", "--project", PROJ, "--approve"])).toBe(4);
    expect(r.hub.posts).toEqual([]);
    expect(r.snapshot()!.items).toEqual([]);
  });

  it("--deny whose fresh read fails sends nothing", async () => {
    const r = rig();
    await r.listed([suggestion(14)]);
    r.hub.fresh.set(14, { status: 502, body: JSON.stringify({ error: "could not read the issue from GitHub" }) });
    expect(await r.run("decide", ["14", "--project", PROJ, "--deny"])).toBe(1);
    expect(r.hub.posts).toEqual([]);
  });
});

describe("hive decide: the hub's refusals", () => {
  const refusal = async (status: number, error: string, verb = ["--yes"]) => {
    const r = rig();
    await r.listed([question(12)]);
    r.hub.post = { status, body: JSON.stringify({ error }) };
    const code = await r.run("decide", ["12", "--project", PROJ, ...verb]);
    return { r, code, text: r.said.join("\n") };
  };

  it("409 changed is exit 3: the fresh item is read and replaces the snapshot entry, and is shown", async () => {
    const r = rig();
    await r.listed([question(12)]);
    r.hub.post = { status: 409, body: JSON.stringify({ error: `the recommendation ${DECISION_CHANGED}: reload and answer again` }) };
    r.hub.fresh.set(12, question(12, { block: block({ recommended: "Go blue." }) }));
    expect(await r.run("decide", ["12", "--project", PROJ, "--yes"])).toBe(3);
    expect(r.said.join("\n")).toContain("Go blue.");
    expect(r.snapshot()!.items[0]!.block!.recommended).toBe("Go blue.");
  });

  it("409 changed whose fresh read fails is still exit 3, and says how to read it again", async () => {
    const r = rig();
    await r.listed([question(12)]);
    r.hub.post = { status: 409, body: JSON.stringify({ error: `the decision ${DECISION_CHANGED}: reload and pick again` }) };
    r.hub.fresh.set(12, { status: 502, body: JSON.stringify({ error: "could not read the issue from GitHub" }) });
    expect(await r.run("decide", ["12", "--project", PROJ, "--option", "2"])).toBe(3);
    expect(r.said.join("\n")).toContain("hive decisions --project acme/game --item 12");
  });

  it("404 not waiting is exit 4 (answered elsewhere) and drops the entry; 409 busy is exit 4 and keeps it", async () => {
    const gone = await refusal(404, `#12 ${DECISION_NOT_WAITING}`);
    expect(gone.code).toBe(4);
    expect(gone.r.snapshot()!.items).toEqual([]);
    const busy = await refusal(409, `#12 ${DECISION_BUSY}`);
    expect(busy.code).toBe(4);
    expect(busy.text).toContain("right now");
    expect(busy.r.snapshot()!.items.map((i) => i.number)).toEqual([12]);
  });

  it("403 from the answer is the hub's setup, not 'not a member'", async () => {
    const { code, text } = await refusal(403, "mia is not a studio member and may not answer decisions");
    expect(code).toBe(1);
    expect(text).toContain("no hive writer configured");
    expect(text).toContain("not a studio member and may not answer decisions");
    expect(text).not.toContain("not a member of acme/acme-hive");
  });

  it("403 for an answer marked as given without a prompt (#642) keeps the hub's words, not the no-writer advice", async () => {
    const { code, text } = await refusal(403, "this answer says it was given without a prompt, and that setting is off for mia", ["--yes", "--unprompted"]);
    expect(code).toBe(1);
    expect(text).toContain("given without a prompt, and that setting is off for mia");
    expect(text).not.toContain("no hive writer");
  });

  it("400, 413 and 502 keep the hub's words and exit 1; an older hub's HTML 200 is the older-hub message", async () => {
    for (const [status, error] of [[400, "an answer is required"], [413, "text is limited to 2000 characters"], [502, "could not read the issue from GitHub"]] as const) {
      const { code, text } = await refusal(status, error);
      expect(code).toBe(1);
      expect(text).toContain(error);
    }
    const r = rig();
    await r.listed([question(12)]);
    r.hub.post = { status: 200, body: "<!doctype html>" };
    expect(await r.run("decide", ["12", "--project", PROJ, "--yes"])).toBe(1);
    expect(r.said.join("\n")).toContain("does not serve decisions to the terminal yet");
    expect(r.snapshot()!.items.map((i) => i.number)).toEqual([12]);
  });
});

describe("an answer given without a prompt (#642)", () => {
  it("--unprompted tells the hub so; without it nothing is said", async () => {
    const r = rig();
    const q = question(12);
    await r.listed([q]);
    expect(await r.run("decide", ["12", "--project", PROJ, "--yes", "--unprompted"])).toBe(0);
    await r.listed([q]);
    expect(await r.run("decide", ["12", "--project", PROJ, "--yes"])).toBe(0);
    expect(r.hub.posts.map((x) => x.body)).toEqual([{ verdict: "approve", expect: q.block!.recommended, unprompted: true }, { verdict: "approve", expect: q.block!.recommended }]);
  });
});
