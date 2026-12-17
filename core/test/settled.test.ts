import { describe, expect, it } from "vitest";
import {
  MAX_SETTLED_BYTES, SETTLED_README_OLD, SETTLED_README_TEXT, allEntries, answerOf, currentEntries, entryLines, fitsSettledSize, pairAnswer, parseRef, parseSettledFile, priorRefs, record, refOf,
  sameAnswer, scopeFile, search, serializeSettledFile, settledBytes, similar,
  type EntryInput, type SettledEntry, type SettledFile, type SettledSource,
} from "../src/shared/settled.js";

// Synthetic fixtures only: the acme/game scope and the hive scope.
const GAME = "acme/game";

const entry = (over: Partial<SettledEntry> = {}): SettledEntry => ({
  id: "D1", decidedOn: "2026-12-01", recordedAt: "2026-12-01T10:00:00.000Z", question: "When is the launch date?", answer: "Launch on the first of March.",
  decidedBy: ["alice"], via: "hub", sources: ["https://github.com/acme/game/issues/7"], recordedBy: "alice", confirmedBy: "alice",
  supersedes: [], supersededBy: null, related: [], retracted: null, ...over,
});
const file = (scope = GAME, entries: SettledEntry[] = [entry()]): SettledFile => ({ version: 1, scope, entries });
const parse = (f: unknown, scope?: string) => parseSettledFile(JSON.stringify(f), scope);
const input = (over: Partial<EntryInput> = {}): EntryInput => ({
  decidedOn: "2026-12-05", question: "What is the price?", answer: "Five dollars.", decidedBy: ["alice"], via: "hub", sources: ["acme/game#9"],
  recordedBy: "alice", confirmedBy: "alice", ...over,
});
const NOW = new Date("2026-12-06T08:00:00.000Z");

describe("scopeFile, refOf, parseRef", () => {
  it("names a project's file by lower-cased owner and repo, and the hive's file", () => {
    expect(scopeFile("Acme/Game")).toBe("decisions/acme__game.json");
    expect(scopeFile("hive")).toBe("decisions/hive-wide.json");
  });
  it("refuses a scope that is neither", () => {
    expect(() => scopeFile("acme")).toThrow(/not a settled scope/);
  });
  it("builds and reads refs", () => {
    expect(refOf(GAME, "D14")).toBe("acme/game:D14");
    expect(parseRef("acme/game:D14")).toEqual({ scope: "acme/game", id: "D14" });
    expect(parseRef("hive:D3")).toEqual({ scope: "hive", id: "D3" });
    for (const bad of ["acme/game", "acme/game:14", "acme/game:D0", "acme:D1", "hive:D", "x:D1 "]) expect(parseRef(bad), bad).toBeNull();
  });
});

describe("parseSettledFile", () => {
  it("parses a full file, with every optional field", () => {
    const full = entry({
      id: "D2", supersedes: ["acme/game:D1"], related: ["hive:D3"], tags: ["launch", "date"], origin: "acme/game#7@2026-12-01T10:00:00.000Z", batch: "b1",
      retracted: { by: "bob", at: "2026-12-02T00:00:00Z", why: "mistaken" }, supersededBy: "acme/game:D3", via: "call",
      sources: ["https://example.com/notes", "acme/game#7"], decidedBy: ["alice", "bob[bot]"], confirmedBy: null,
    });
    const r = parse(file(GAME, [entry(), full]), GAME);
    expect(r).toEqual({ ok: true, value: file(GAME, [entry(), full]) });
  });
  it("parses the hive scope and a scope given in another case", () => {
    expect(parse(file("hive"), "hive").ok).toBe(true);
    expect(parse(file(GAME), "Acme/Game").ok).toBe(true);
  });
  it("rejects text that is not JSON, a non-object, a wrong version and a bad entries list", () => {
    expect(parseSettledFile("{nope")).toMatchObject({ ok: false, error: expect.stringMatching(/not JSON/) });
    expect(parseSettledFile("[]")).toMatchObject({ ok: false, error: expect.stringMatching(/JSON object/) });
    expect(parse({ ...file(), version: 2 })).toMatchObject({ ok: false, error: expect.stringMatching(/version must be 1/) });
    expect(parse({ ...file(), entries: {} })).toMatchObject({ ok: false, error: expect.stringMatching(/entries must be a list/) });
  });
  it("rejects a wrong scope: malformed, or not the file's own", () => {
    expect(parse({ ...file(), scope: "acme" })).toMatchObject({ ok: false, error: expect.stringMatching(/scope must be/) });
    expect(parse({ ...file(), scope: 5 })).toMatchObject({ ok: false, error: expect.stringMatching(/scope must be/) });
    expect(parse(file(GAME), "hive")).toMatchObject({ ok: false, error: expect.stringMatching(/not this file's scope "hive"/) });
    expect(parse(file("hive"), GAME)).toMatchObject({ ok: false, error: expect.stringMatching(/scope "hive" is not this file's scope/) });
  });

  const required = ["id", "decidedOn", "recordedAt", "question", "answer", "decidedBy", "via", "sources", "recordedBy", "confirmedBy", "supersedes", "supersededBy", "related", "retracted"];
  it.each(required)("rejects an entry missing %s, naming the entry and the field", (field) => {
    const e: Record<string, unknown> = { ...entry() };
    delete e[field];
    const r = parse(file(GAME, [e as unknown as SettledEntry]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(field === "id" ? /entry #1: id must look like/ : new RegExp(`entry D1: ${field}`));
  });

  const bad: [string, Partial<Record<keyof SettledEntry, unknown>>, RegExp][] = [
    ["a mistyped id", { id: 4 }, /entry #1: id/],
    ["an id that is not D<n>", { id: "X1" }, /entry #1: id/],
    ["a mistyped date", { decidedOn: 20261201 }, /entry D1: decidedOn/],
    ["an impossible date", { decidedOn: "2026-02-30" }, /entry D1: decidedOn/],
    ["a mistyped recordedAt", { recordedAt: "yesterday" }, /entry D1: recordedAt/],
    ["a mistyped question", { question: 5 }, /entry D1: question must be a string/],
    ["an empty question", { question: "  " }, /entry D1: question must not be empty/],
    ["a question over 300", { question: "q".repeat(301) }, /entry D1: question is longer than 300/],
    ["a two-line question", { question: "a\nb" }, /entry D1: question must be one line/],
    ["a mistyped answer", { answer: ["x"] }, /entry D1: answer must be a string/],
    ["an answer over 2000", { answer: "a".repeat(2001) }, /entry D1: answer is longer than 2000/],
    ["no decidedBy", { decidedBy: [] }, /entry D1: decidedBy must hold 1 to 10/],
    ["eleven decidedBy", { decidedBy: Array.from({ length: 11 }, (_, i) => `user${i}`) }, /entry D1: decidedBy must hold 1 to 10/],
    ["a decidedBy that is not a login", { decidedBy: ["the owner"] }, /entry D1: decidedBy\[0\]/],
    ["a mistyped decidedBy", { decidedBy: "alice" }, /entry D1: decidedBy must be a list/],
    ["an unknown via", { via: "email" }, /entry D1: via must be one of/],
    ["no sources", { sources: [] }, /entry D1: sources must hold 1 to 5/],
    ["six sources", { sources: Array.from({ length: 6 }, (_, i) => `acme/game#${i + 1}`) }, /entry D1: sources must hold 1 to 5/],
    ["a source that is no url or ref", { sources: ["somewhere"] }, /entry D1: sources\[0\]/],
    ["a recordedBy that is no login", { recordedBy: "a b" }, /entry D1: recordedBy/],
    ["a mistyped confirmedBy", { confirmedBy: 3 }, /entry D1: confirmedBy/],
    ["a bad ref in supersedes", { supersedes: ["acme/game#1"] }, /entry D1: supersedes\[0\] "acme\/game#1" is not a ref/],
    ["a bad supersededBy", { supersededBy: "D2" }, /entry D1: supersededBy/],
    ["a bad ref in related", { related: ["nope"] }, /entry D1: related\[0\]/],
    ["a mistyped retracted", { retracted: "yes" }, /entry D1: retracted/],
    ["a retracted without a reason", { retracted: { by: "bob", at: "2026-12-02T00:00:00Z", why: "" } }, /entry D1: retracted.why/],
    ["nine tags", { tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }, /entry D1: tags must hold 0 to 8/],
    ["a mistyped tag", { tags: [1] }, /entry D1: tags\[0\] must be a string/],
    ["an empty origin", { origin: "" }, /entry D1: origin/],
    ["a mistyped batch", { batch: 5 }, /entry D1: batch/],
  ];
  it.each(bad)("rejects %s", (_name, over, re) => {
    const r = parse(file(GAME, [entry(over as Partial<SettledEntry>)]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(re);
  });

  it("rejects an entry that is not an object, and a duplicate id", () => {
    expect(parse({ ...file(), entries: [5] })).toMatchObject({ ok: false, error: expect.stringMatching(/entry #1 must be an object/) });
    expect(parse(file(GAME, [entry(), entry({ question: "Other?" })]))).toMatchObject({ ok: false, error: expect.stringMatching(/entry D1: duplicate id/) });
  });
  it("accepts the limits themselves", () => {
    const e = entry({ question: "q".repeat(300), answer: "a".repeat(2000), decidedBy: Array.from({ length: 10 }, (_, i) => `u${i}`), sources: Array.from({ length: 5 }, (_, i) => `acme/game#${i + 1}`), tags: Array.from({ length: 8 }, (_, i) => `t${i}`) });
    expect(parse(file(GAME, [e])).ok).toBe(true);
  });
  it("lets only a backfill entry name its decider in the source's own words", () => {
    expect(parse(file(GAME, [entry({ via: "backfill", decidedBy: ["owner"] })])).ok).toBe(true);
    expect(parse(file(GAME, [entry({ via: "backfill", decidedBy: ["w".repeat(61)] })])).ok).toBe(false);
    expect(parse(file(GAME, [entry({ via: "hub", decidedBy: ["owner of it"] })])).ok).toBe(false);
  });
  it("reports at most ten problems and counts the rest", () => {
    const r = parse(file(GAME, Array.from({ length: 12 }, (_, i) => entry({ id: `D${i + 1}`, answer: "" }))));
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/and 2 more$/) });
  });
});

describe("serializeSettledFile and the size guard", () => {
  it("writes 2-space JSON with a trailing newline, entry keys in the documented order, and parses back", () => {
    const f = file(GAME, [entry({ tags: ["x"], origin: "o1", batch: "b" })]);
    const text = serializeSettledFile(f);
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.startsWith('{\n  "version": 1,\n  "scope": "acme/game",\n  "entries": [\n    {\n      "id": "D1",\n      "decidedOn"')).toBe(true);
    expect(Object.keys(JSON.parse(text).entries[0])).toEqual(["id", "decidedOn", "recordedAt", "question", "answer", "decidedBy", "via", "sources", "recordedBy", "confirmedBy", "supersedes", "supersededBy", "related", "retracted", "tags", "origin", "batch"]);
    expect(parseSettledFile(text)).toEqual({ ok: true, value: f });
  });
  it("counts bytes, not characters, and refuses a file past MAX_SETTLED_BYTES", () => {
    expect(MAX_SETTLED_BYTES).toBe(900000);
    const f = file(GAME, [entry({ answer: "é".repeat(100) })]);
    expect(settledBytes(f)).toBe(new TextEncoder().encode(serializeSettledFile(f)).length);
    expect(settledBytes(f)).toBeGreaterThan(serializeSettledFile(f).length);
    expect(fitsSettledSize(f)).toBe(true);
    const big = file(GAME, Array.from({ length: 1700 }, (_, i) => entry({ id: `D${i + 1}`, answer: "a".repeat(2000), question: `Q${i}?` })));
    expect(settledBytes(big)).toBeGreaterThan(MAX_SETTLED_BYTES);
    expect(fitsSettledSize(big)).toBe(false);
  });
});

describe("record", () => {
  it("assigns the next id (highest plus one, never reused) and the time, and leaves the old file alone", () => {
    const before = file(GAME, [entry({ id: "D1" }), entry({ id: "D7", question: "Other?" })]);
    const snapshot = JSON.stringify(before);
    const r = record(before, input(), NOW);
    expect(r).toMatchObject({ ref: "acme/game:D8", added: true, dropped: [] });
    expect(r.file.entries.map((e) => e.id)).toEqual(["D1", "D7", "D8"]);
    expect(r.file.entries[2]).toMatchObject({ recordedAt: "2026-12-06T08:00:00.000Z", supersedes: [], supersededBy: null, related: [], retracted: null, question: "What is the price?" });
    expect(JSON.stringify(before)).toBe(snapshot);
    expect(parseSettledFile(serializeSettledFile(r.file)).ok).toBe(true);
  });
  it("starts an empty file at D1", () => {
    expect(record(file(GAME, []), input(), NOW).ref).toBe("acme/game:D1");
  });
  it("sets the same-file entry's supersededBy and canonicalises the ref's scope", () => {
    const r = record(file(), input({ supersedes: ["Acme/Game:D1"] }), NOW);
    expect(r.file.entries[0]!.supersededBy).toBe("acme/game:D2");
    expect(r.file.entries[1]!.supersedes).toEqual(["acme/game:D1"]);
  });
  it("keeps a cross-file ref in supersedes and sets nothing for it", () => {
    const r = record(file(), input({ supersedes: ["hive:D3"] }), NOW);
    expect(r.file.entries[0]!.supersededBy).toBeNull();
    expect(r.file.entries[1]!.supersedes).toEqual(["hive:D3"]);
  });
  it("drops a same-scope ref that names no entry and reports it", () => {
    const r = record(file(), input({ supersedes: ["acme/game:D9", "acme/game:D1", "acme/game:D1"] }), NOW);
    expect(r.dropped).toEqual(["acme/game:D9"]);
    expect(r.file.entries[1]!.supersedes).toEqual(["acme/game:D1"]);
  });
  it("keeps the first replacement of an entry already superseded", () => {
    const first = record(file(), input({ supersedes: ["acme/game:D1"] }), NOW).file;
    const second = record(first, input({ question: "Third?", supersedes: ["acme/game:D1"] }), NOW).file;
    expect(second.entries[0]!.supersededBy).toBe("acme/game:D2");
  });
  it("returns the file unchanged and the old ref for a duplicate origin", () => {
    const once = record(file(), input({ origin: "acme/game#9@2026-12-05T00:00:00.000Z" }), NOW);
    const again = record(once.file, input({ origin: "acme/game#9@2026-12-05T00:00:00.000Z", answer: "Changed." }), new Date("2027-01-01T00:00:00Z"));
    expect(again.added).toBe(false);
    expect(again.ref).toBe(once.ref);
    expect(again.file).toBe(once.file);
  });
  it("throws naming the entry and field when the entry would not parse", () => {
    expect(() => record(file(), input({ question: "q".repeat(301) }), NOW)).toThrow(/entry D2: question is longer than 300/);
    expect(() => record(file(), input({ decidedBy: [] }), NOW)).toThrow(/entry D2: decidedBy/);
  });
});

describe("currentEntries and allEntries", () => {
  it("keeps entries nothing replaced, across files", () => {
    const f = file(GAME, [entry({ id: "D1" }), entry({ id: "D2", question: "Other?" })]);
    const h = file("hive", [entry({ id: "D1", question: "Hive?" })]);
    expect(currentEntries([f, h]).map((i) => i.ref)).toEqual(["acme/game:D1", "acme/game:D2", "hive:D1"]);
  });
  it("drops an entry superseded from its own side", () => {
    const f = file(GAME, [entry({ id: "D1", supersededBy: "acme/game:D2" }), entry({ id: "D2" })]);
    expect(currentEntries([f]).map((i) => i.ref)).toEqual(["acme/game:D2"]);
  });
  it("drops an entry superseded from the other side only, even in another file (between the two commits)", () => {
    const f = file(GAME, [entry({ id: "D1" })]);
    const h = file("hive", [entry({ id: "D1", supersedes: ["Acme/Game:D1"] })]);
    expect(currentEntries([f, h]).map((i) => i.ref)).toEqual(["hive:D1"]);
    const all = allEntries([f, h]);
    expect(all[0]).toMatchObject({ ref: "acme/game:D1", status: "superseded", replacedBy: "hive:D1" });
  });
  it("finds a ref by repo name when the owner differs", () => {
    const f = file(GAME, [entry({ id: "D1" })]);
    const h = file("hive", [entry({ id: "D1", supersedes: ["newowner/game:D1"] })]);
    expect(currentEntries([f, h]).map((i) => i.ref)).toEqual(["hive:D1"]);
  });
  it("drops a retracted entry and marks it retracted", () => {
    const f = file(GAME, [entry({ retracted: { by: "bob", at: "2026-12-02T00:00:00Z", why: "wrong" } })]);
    expect(currentEntries([f])).toEqual([]);
    expect(allEntries([f])[0]).toMatchObject({ status: "retracted", replacedBy: null });
  });
});

describe("search", () => {
  const game = file(GAME, [
    entry({ id: "D1", decidedOn: "2026-11-01", question: "What is the launch date?", answer: "First of March.", supersededBy: "acme/game:D2" }),
    entry({ id: "D2", decidedOn: "2026-12-01", question: "What is the launch date?", answer: "Fifteenth of March.", supersedes: ["acme/game:D1"], via: "call", recordedBy: "bot1", confirmedBy: null }),
    entry({ id: "D3", decidedOn: "2026-12-03", question: "Which price tier?", answer: "Five dollars, launch discount for two weeks.", tags: ["pricing"] }),
  ]);
  const other = file("acme/tool", [entry({ id: "D1", decidedOn: "2026-12-09", question: "Launch checklist owner?", answer: "Bob owns the launch checklist." })]);
  const hive = file("hive", [entry({ id: "D1", decidedOn: "2026-10-01", question: "Do we launch on Fridays?", answer: "Never on a Friday." })]);
  const items = allEntries([other, hive, game]);

  it("matches every word, case-insensitively, over question, answer and tags", () => {
    expect(search(items, ["LAUNCH", "date"], { project: GAME }).hits.map((h) => h.ref)).toEqual(["acme/game:D2"]);
    expect(search(items, ["pricing"]).hits.map((h) => h.ref)).toEqual(["acme/game:D3"]);
    expect(search(items, ["discount"]).hits.map((h) => h.ref)).toEqual(["acme/game:D3"]);
    expect(search(items, ["launch date"]).hits.map((h) => h.ref)).toEqual(["acme/game:D2"]);
  });
  it("is not partial when all words match, and empty for no words", () => {
    expect(search(items, ["launch", "date"]).partial).toBe(false);
    expect(search(items, [])).toEqual({ hits: [], partial: false });
    expect(search(items, ["   "])).toEqual({ hits: [], partial: false });
  });
  it("falls back to entries matching at least half the words, marked partial", () => {
    const r = search(items, ["launch", "date", "banana", "zebra"], { project: GAME });
    expect(r.partial).toBe(true);
    expect(r.hits.map((h) => h.ref)).toEqual(["acme/game:D2"]);
    expect(search(items, ["launch", "banana", "zebra", "kiwi"]).hits).toEqual([]);
    expect(search(items, ["nothing"])).toEqual({ hits: [], partial: false });
  });
  it("orders the given project first, then the hive, then others, newest first within each", () => {
    expect(search(items, ["launch"], { project: GAME }).hits.map((h) => h.ref)).toEqual(["acme/game:D3", "acme/game:D2", "hive:D1", "acme/tool:D1"]);
    expect(search(items, ["launch"], { project: "acme/tool" }).hits.map((h) => h.ref)).toEqual(["acme/tool:D1", "hive:D1", "acme/game:D3", "acme/game:D2"]);
    expect(search(items, ["launch"]).hits.map((h) => h.ref)).toEqual(["hive:D1", "acme/tool:D1", "acme/game:D3", "acme/game:D2"]);
  });
  it("hides superseded and retracted entries unless history is set, and marks the replacement", () => {
    expect(search(items, ["launch", "date"]).hits.map((h) => h.ref)).toEqual(["acme/game:D2"]);
    const r = search(items, ["launch", "date"], { history: true, project: GAME });
    expect(r.hits.map((h) => [h.ref, h.status, h.replacedBy])).toEqual([["acme/game:D2", "current", null], ["acme/game:D1", "superseded", "acme/game:D2"]]);
    const gone = allEntries([file(GAME, [entry({ retracted: { by: "bob", at: "2026-12-02T00:00:00Z", why: "wrong" } })])]);
    expect(search(gone, ["launch"]).hits).toEqual([]);
    expect(search(gone, ["launch"], { history: true }).hits[0]).toMatchObject({ status: "retracted" });
  });
  it("shows via, recordedBy and whether the entry is confirmed", () => {
    const hit = search(items, ["launch", "date"]).hits[0]!;
    expect(hit.entry).toMatchObject({ via: "call", recordedBy: "bot1", confirmedBy: null });
    const text = entryLines(hit).join("\n");
    expect(text).toContain("via call");
    expect(text).toContain("recorded by bot1");
    expect(text).toContain("unconfirmed");
    expect(entryLines(search(items, ["pricing"]).hits[0]!).join("\n")).toContain("confirmed by alice");
  });
});

describe("pairAnswer", () => {
  const block = (q: string, rec = "Go.") => `<!-- hive-decision -->\n**Question:** ${q}\n**Context:** why\n**Options:**\n- A\n- B\n**Recommended:** ${rec}`;
  const members = new Set(["alice", "agent1"]);
  const src = (text: string, at: number | null, by: string | null): SettledSource => ({ text, at, by });

  it("reads the question, context, options and recommendation of the newest member block before the answer", () => {
    const sources = [src(block("Old question?"), 100, "agent1"), src(block("New question?", "Do B."), 200, "agent1"), src("just a comment", 250, "alice")];
    expect(pairAnswer(sources, members, 300)).toEqual({ question: "New question?", context: "why", options: ["A", "B"], recommended: "Do B." });
  });
  it("ignores a block written after the answer, and one by a non-member", () => {
    const sources = [src(block("Old question?"), 100, "agent1"), src(block("Later question?"), 400, "agent1"), src(block("Stranger question?"), 150, "stranger")];
    expect(pairAnswer(sources, members, 300)?.question).toBe("Old question?");
    expect(pairAnswer(sources, members, 300)?.question).not.toBe("Stranger question?");
  });
  it("counts a block at the very time of the answer, and one with no time", () => {
    expect(pairAnswer([src(block("At it?"), 300, "alice")], members, 300)?.question).toBe("At it?");
    expect(pairAnswer([src(block("No time?"), null, "alice")], members, 300)?.question).toBe("No time?");
  });
  it("matches members case-insensitively and gives null with no block", () => {
    expect(pairAnswer([src(block("Q?"), 1, "Alice")], members, 5)?.question).toBe("Q?");
    expect(pairAnswer([src("no marker", 1, "alice")], members, 5)).toBeNull();
    expect(pairAnswer([], members, 5)).toBeNull();
  });
  it("treats a newest incomplete block as being rewritten, never falling back to an older one", () => {
    const sources = [src(block("Old question?"), 100, "alice"), src("<!-- hive-decision -->\n**Question:** half", 200, "alice")];
    expect(pairAnswer(sources, members, 300)).toBeNull();
  });
});

describe("priorRefs", () => {
  it("reads Prior decision lines, with bullets, bold and punctuation", () => {
    const text = "**Context:** x\nPrior decision: acme/game:D4 and then we changed\n- Prior decision: `hive:D2`.\n**Prior decision:** acme/game:D4, hive:D9\nsee acme/game:D5";
    expect(priorRefs(text)).toEqual(["acme/game:D4", "hive:D2", "hive:D9"]);
  });
  it("reads a leading Same as", () => {
    expect(priorRefs("Same as acme/game:D3")).toEqual(["acme/game:D3"]);
    expect(priorRefs("same as hive:D1.")).toEqual(["hive:D1"]);
    expect(priorRefs("It is the Same as acme/game:D3")).toEqual([]);
  });
  it("ignores text that holds no ref", () => {
    expect(priorRefs("Prior decision: none")).toEqual([]);
    expect(priorRefs("")).toEqual([]);
  });
});

describe("answerOf", () => {
  const block = { question: "Q?", context: "", options: [], recommended: "Ship it on Friday." };
  const none = { tags: [], sameAs: null };

  it("reads a one-line Decision comment", () => {
    expect(answerOf("Decision (via site, alice): Five dollars.")).toEqual({ answer: "Five dollars.", ...none, by: "alice" });
  });
  it("reads the multi-line form with the quoted lines", () => {
    expect(answerOf("Decision (via site, alice):\n\n> First line.\n> \n> Third line.")).toEqual({ answer: "First line.\n\nThird line.", ...none, by: "alice" });
  });
  it("turns a Yes into the recommendation with the tag accepted-recommendation", () => {
    const yes = "Decision (via site, alice): yes, go with the recommendation: Ship it on Friday.";
    expect(answerOf(yes, block)).toEqual({ answer: "Ship it on Friday.", tags: ["accepted-recommendation"], sameAs: null, by: "alice" });
    expect(answerOf(yes)).toMatchObject({ answer: "Ship it on Friday.", tags: ["accepted-recommendation"] });
    expect(answerOf({ verdict: "approve", reason: "yes, go with the recommendation: Ship it on Friday." }, block)).toEqual({ answer: "Ship it on Friday.", tags: ["accepted-recommendation"], sameAs: null, by: null });
  });
  it("reads a decline with and without a note, from a comment and from the event", () => {
    const tail = "\n\n_via the hive hub, as signed in by @alice_";
    expect(answerOf(`**Declined** by @alice.${tail}`)).toEqual({ answer: "Declined, no reason given", ...none, by: "alice" });
    expect(answerOf(`**Declined** by @alice.\n\n> Not now.${tail}`)?.answer).toBe("Declined: Not now.");
    expect(answerOf(`**Declined** by @alice.\n\n> Not now.\n> Maybe later.${tail}`)?.answer).toBe("Declined: Not now.\nMaybe later.");
    expect(answerOf({ verdict: "deny", reason: null })?.answer).toBe("Declined, no reason given");
    expect(answerOf({ verdict: "deny", reason: "Not now." })?.answer).toBe("Declined: Not now.");
  });
  it("reads the member's own words from the event", () => {
    expect(answerOf({ verdict: "approve", reason: "Five dollars." })).toEqual({ answer: "Five dollars.", ...none, by: null });
    expect(answerOf({ verdict: "approve", reason: null })).toBeNull();
    expect(answerOf({ verdict: "approve", reason: null }, block)?.tags).toEqual(["accepted-recommendation"]);
  });
  it("gives the same answer from the event and from the comment decideNow posts", () => {
    const multi = "Line one\nLine two";
    expect(answerOf({ verdict: "approve", reason: multi })?.answer).toBe(answerOf("Decision (via site, alice):\n\n> Line one\n> Line two")?.answer);
  });
  it("reads Same as <ref> as a pointer", () => {
    expect(answerOf("Decision (via site, alice): Same as acme/game:D3")).toMatchObject({ sameAs: "acme/game:D3", tags: [] });
    expect(answerOf("Decision (via site, alice): Same as the old one")?.sameAs).toBeNull();
  });
  it("gives null for text that is no answer, including a ticket approval", () => {
    expect(answerOf("**Approved** by @alice.\n\n_via the hive hub, as signed in by @alice_")).toBeNull();
    expect(answerOf("looks good to me")).toBeNull();
  });
});

describe("sameAnswer", () => {
  const a = { scope: GAME, sources: ["https://github.com/acme/game/issues/7"], answer: "Five  dollars.\n" };
  it("is true for the same scope, issue and answer after whitespace collapse", () => {
    expect(sameAnswer(a, { ...a, answer: "Five dollars." })).toBe(true);
  });
  it("ignores a comment anchor, the owner, the spelling of the source and the case of the scope", () => {
    expect(sameAnswer(a, { scope: "Acme/Game", sources: ["https://github.com/other-owner/game/issues/7#issuecomment-123", "acme/game#99"], answer: "Five dollars." })).toBe(true);
    expect(sameAnswer(a, { ...a, sources: ["acme/game#7"], answer: "Five dollars." })).toBe(true);
  });
  it("is false for another issue, answer or scope, and looks only at the first source", () => {
    expect(sameAnswer(a, { ...a, sources: ["https://github.com/acme/game/issues/8"] })).toBe(false);
    expect(sameAnswer(a, { ...a, answer: "Six dollars." })).toBe(false);
    expect(sameAnswer(a, { ...a, scope: "hive" })).toBe(false);
    expect(sameAnswer(a, { ...a, sources: ["https://example.com/notes", "acme/game#7"] })).toBe(false);
  });
  it("round-trips an answer through the comment decideNow posts", () => {
    const stored = { scope: GAME, sources: ["acme/game#7"], answer: answerOf({ verdict: "approve", reason: "Line one\nLine two" })!.answer };
    const backfilled = { scope: GAME, sources: ["https://github.com/acme/game/issues/7", "https://github.com/acme/game/issues/7#issuecomment-5"], answer: answerOf("Decision (via site, alice):\n\n> Line one\n> Line two")!.answer };
    expect(sameAnswer(stored, backfilled)).toBe(true);
  });
});

describe("similar", () => {
  const items = allEntries([
    file(GAME, [
      entry({ id: "D1", question: "When is the launch date?" }),
      entry({ id: "D2", question: "Which payment provider do we use?" }),
      entry({ id: "D3", question: "When is the launch date for the beta?", decidedOn: "2026-12-10", supersededBy: "acme/game:D4" }),
    ]),
    file("hive", [entry({ id: "D1", question: "Is the launch date visible to the public?" })]),
  ]);
  it("matches a launch-date entry for a question about when we launch", () => {
    expect(similar("When do we launch?", items).map((i) => i.ref)).toEqual(["acme/game:D1"]);
  });
  it("matches nothing for an unrelated question, or one sharing a single word", () => {
    expect(similar("What colour is the logo?", items)).toEqual([]);
    expect(similar("When do we hire?", items)).toEqual([]);
    expect(similar("", items)).toEqual([]);
  });
  it("never returns a superseded entry, and returns at most two, best first", () => {
    const many = allEntries([file(GAME, [
      entry({ id: "D1", question: "When is the launch date?" }),
      entry({ id: "D2", question: "When is the launch date and the launch time of day?" }),
      entry({ id: "D3", question: "Launch date for the press, when?", decidedOn: "2026-12-11" }),
    ])]);
    const r = similar("When is the launch date?", many);
    expect(r).toHaveLength(2);
    expect(r[0]!.ref).toBe("acme/game:D1");
    expect(similar("When is the launch date for the beta?", items).map((i) => i.ref)).not.toContain("acme/game:D3");
  });
});

describe("entryLines", () => {
  it("prints the question, answer, deciders, route, trust, sources and links", () => {
    const f = file(GAME, [entry({ id: "D1", answer: "Line one\nLine two", supersededBy: "acme/game:D2", related: ["hive:D3"], tags: ["launch"] }), entry({ id: "D2", supersedes: ["acme/game:D1"] })]);
    const lines = entryLines(allEntries([f])[0]!);
    expect(lines).toEqual([
      "acme/game:D1 (superseded by acme/game:D2) 2026-12-01: When is the launch date?",
      "  Answer: Line one",
      "    Line two",
      "  Decided by alice; via hub; recorded by alice; confirmed by alice",
      "  Sources: https://github.com/acme/game/issues/7",
      "  Related: hive:D3",
      "  Tags: launch",
    ]);
  });
  it("shows a retraction and a replaced entry", () => {
    const f = file(GAME, [entry({ id: "D1", retracted: { by: "bob", at: "2026-12-02T00:00:00Z", why: "wrong" } }), entry({ id: "D2", supersedes: ["acme/game:D1"], confirmedBy: null })]);
    const [one, two] = allEntries([f]).map(entryLines);
    expect(one).toContain("  Retracted by bob on 2026-12-02: wrong");
    expect(one![0]).toContain("(retracted)");
    expect(two).toContain("  Replaces: acme/game:D1");
    expect(two!.join("\n")).toContain("unconfirmed");
  });
});

describe("the decisions/ README text", () => {
  it("replaces the old seed, which said the hive never reads the folder", () => {
    expect(SETTLED_README_OLD).toBe("# Decisions\n\nFree-form notes the team keeps (grill logs and the like). The hive never reads this folder.\n");
    expect(SETTLED_README_TEXT).not.toBe(SETTLED_README_OLD);
    expect(SETTLED_README_TEXT).not.toMatch(/never reads/i);
    expect(SETTLED_README_TEXT).toContain("hive settled search");
    expect(SETTLED_README_TEXT.endsWith("\n")).toBe(true);
  });
});
