import { describe, expect, it } from "vitest";
import {
  BODY_BUDGET,
  CallNotes,
  MAX_FILED,
  PROMPT_TRANSCRIPT,
  RETRY_FOR_MS,
  RETRY_MS,
  callBody,
  channelSlug,
  cleanName,
  cleanText,
  itemBody,
  parseCall,
  parseProposal,
  proposalPrompt,
  stamp,
  transcriptChunks,
  type CallReport,
} from "../src/server/calls.js";
import { createApp, type StoreView } from "../src/server/app.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { VoiceHub } from "../src/server/voice.js";
import { decisionItems } from "../src/server/state.js";
import type { GhIssue } from "../src/server/github.js";

const NOTES = "studio/hive-config";
const GAME = "studio/match3";
const PRIVATE_GAME = "studio/secret-game";
const TOKEN = "gho_member";
const OUTSIDER = "gho_outsider";
const T0 = Date.parse("2026-12-11T20:00:00Z");

const call = (extra: Record<string, unknown> = {}) => ({
  id: "call-1",
  channel: "Dev Call 🎮",
  startedBy: "austin",
  startedAt: new Date(T0).toISOString(),
  endedAt: new Date(T0 + 42 * 60_000).toISOString(),
  stopReason: "command",
  participants: ["austin", "tommy"],
  segments: [
    { speaker: "tommy", start: 65_000, end: 70_000, text: "We decided the stone joker rolls toughness at random." },
    { speaker: "austin", start: 12_000, end: 15_000, text: "Shop freezes when you reroll twice, let's fix that." },
  ],
  ...extra,
});

const ANSWER = JSON.stringify({
  summary: ["Stone joker toughness", "Shop reroll freeze"],
  items: [
    { kind: "ticket", repo: GAME, title: "Shop freezes on a double reroll", body: "Rerolling twice freezes the shop. @everyone hit it.", speaker: "austin", quotes: ["[00:12] austin: Shop freezes when you reroll twice, let's fix that.", "[99:99] austin: something never said"] },
    { kind: "decision", repo: PRIVATE_GAME, title: "Stone joker rolls toughness at random", body: "Weighted toward 1 hit.", speaker: "tommy", quotes: ["[01:05] tommy: We decided the stone joker rolls toughness at random."] },
    { kind: "ticket", repo: "someone/else", title: "Not a hive project", body: "x", speaker: "tommy", quotes: [] },
  ],
});

function setup(o: { notesPrivate?: boolean | null; answer?: string | (() => Promise<string>); failCreate?: (repo: string, title: string) => boolean; bot?: { token: string | null; guildId: string | null } } = {}) {
  const clock = { now: T0 + 60 * 60_000 };
  const created: { repo: string; title: string; body: string; labels: string[]; number: number }[] = [];
  const comments: { repo: string; n: number; body: string }[] = [];
  const closed: string[] = [];
  const prompts: string[] = [];
  const logs: string[] = [];
  let next = 100;
  const priv: Record<string, boolean | null> = { [NOTES]: o.notesPrivate === undefined ? true : o.notesPrivate, [GAME]: false, [PRIVATE_GAME]: true };
  const github = {
    createIssue: async (repo: string, title: string, body: string, labels: string[]) => {
      if (o.failCreate?.(repo, title)) throw new Error("GitHub 502");
      const number = next++;
      created.push({ repo, title, body, labels, number });
      return { number, html_url: `https://github.com/${repo}/issues/${number}` };
    },
    comment: async (repo: string, n: number, body: string) => void comments.push({ repo, n, body }),
    close: async (repo: string, n: number) => void closed.push(`${repo}#${n}`),
    repoPrivate: async (repo: string) => priv[repo] ?? null,
    searchOpenIssues: async (repo: string) => (repo === GAME ? [{ number: 7, title: "Shop bug", html_url: `https://github.com/${GAME}/issues/7` }] : []),
  };
  const answer = o.answer ?? ANSWER;
  const db = new HubDb(":memory:").raw;
  const notes = new CallNotes({
    verify: async (t) => (t === TOKEN ? "austin-gh" : t === OUTSIDER ? "stranger" : null),
    isMember: async (login) => (login === "stranger" ? { ok: true, value: false } : login === "austin-gh" ? { ok: true, value: true } : { ok: false, error: "GitHub 502" }),
    repo: NOTES,
    tab: "studio",
    projects: () => [{ repo: GAME }, { repo: PRIVATE_GAME }],
    github,
    summarize: async (_tab, prompt) => {
      prompts.push(prompt);
      return typeof answer === "string" ? answer : answer();
    },
    db,
    ...(o.bot ? { bot: o.bot } : {}),
    now: () => clock.now,
    log: (l) => logs.push(l),
  });
  return { notes, created, comments, closed, prompts, logs, clock, priv, db };
}

describe("parseCall", () => {
  it("cleans names, drops empty lines and sorts by time", () => {
    const p = parseCall(call({ segments: [...call().segments, { speaker: "@evil <b>", start: 1000, end: 2000, text: "   " }], participants: ["@tommy", "tommy"] }));
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.call.segments.map((s) => s.speaker)).toEqual(["austin", "tommy"]);
    expect(p.call.participants).toEqual(["tommy"]);
    expect(p.call.endedAt - p.call.startedAt).toBe(42 * 60_000);
  });

  it("refuses a bad id, a call over 4 hours, unknown stop reasons and long text", () => {
    expect(parseCall(call({ id: "../x" })).ok).toBe(false);
    expect(parseCall(call({ endedAt: new Date(T0 + 5 * 3600_000).toISOString() })).ok).toBe(false);
    expect(parseCall(call({ stopReason: "boom" })).ok).toBe(false);
    expect(parseCall(call({ segments: [{ speaker: "a", start: 0, end: 1, text: "x".repeat(2001) }] })).ok).toBe(false);
    expect(parseCall(call({ segments: [{ speaker: "a", start: 5, end: 1, text: "x" }] })).ok).toBe(false);
    expect(parseCall([]).ok).toBe(false);
  });

  it("refuses more than 50 speakers", () => {
    const segments = Array.from({ length: 51 }, (_, i) => ({ speaker: `p${i}`, start: i, end: i + 1, text: "hi" }));
    expect(parseCall(call({ segments }))).toMatchObject({ ok: false, error: expect.stringContaining("50 speakers") });
  });
});

describe("cleaning and formatting", () => {
  it("leaves no name GitHub would act on, and a slug the Decisions panel reads", () => {
    expect(cleanName("@octocat #12 <img> `x`")).toBe("octocat 12 img x");
    expect(cleanName("@@@")).toBe("someone");
    expect(channelSlug("Dev Call 🎮")).toBe("dev-call");
    expect(channelSlug("🎮")).toBe("voice");
  });

  it("scrubs written secrets and cannot close the code block", () => {
    const t = cleanText("push with ghp_abcdefghijklmnopqrstuvwxyz0123456789 now ``` </details> ~~~~");
    expect(t).not.toContain("ghp_");
    expect(t).not.toMatch(/`{3}|~{3}/);
  });

  it("stamps times and splits a long transcript under the body budget", () => {
    expect(stamp(65_000)).toBe("[01:05]");
    expect(stamp(3_725_000)).toBe("[1:02:05]");
    const segments = Array.from({ length: 200 }, (_, i) => ({ speaker: "a", start: i * 1000, end: i * 1000 + 500, text: "y".repeat(1500) }));
    const p = parseCall(call({ segments }));
    if (!p.ok) throw new Error(p.error);
    const chunks = transcriptChunks(p.call);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(BODY_BUDGET);
    expect(chunks.join("\n").split("\n")).toHaveLength(200);
  });

  it("puts the transcript in a code block under a marker that is not the Decisions one", () => {
    const p = parseCall(call());
    if (!p.ok) throw new Error(p.error);
    const body = callBody(p.call, transcriptChunks(p.call)[0], 1);
    expect(body.split("\n")[0]).toBe("Call recording: call-1");
    expect(body).toContain("~~~text\n[00:12] austin: Shop freezes");
    expect(body).toContain("in #dev-call");
    expect(body).not.toMatch(/^Call notes:/);
  });
});

describe("the proposal", () => {
  it("keeps every part of the prompt under the Windows command-line limit and calls the transcript data", () => {
    const p = proposalPrompt("x".repeat(PROMPT_TRANSCRIPT), [GAME], 1, 2);
    expect(p.length).toBeLessThan(30_000);
    expect(p).toContain("DATA");
    expect(p).toContain(GAME);
  });

  it("drops invented quotes, unknown repos and @mentions, and reads JSON wrapped in prose or a fence", () => {
    const transcript = "[00:12] austin: Shop freezes when you reroll twice, let's fix that.";
    const p = parseProposal("Here you go:\n```json\n" + ANSWER + "\n```", [GAME, PRIVATE_GAME], transcript);
    expect(p?.items).toHaveLength(3);
    expect(p!.items[0]!.quotes).toEqual([transcript]);
    expect(p!.items[0]!.body).toContain("@​everyone");
    expect(p!.items[1]!.quotes).toEqual([]);
    expect(p!.items[2]!.repo).toBeNull();
    expect(parseProposal("I can't do that", [GAME], transcript)).toBeNull();
    expect(parseProposal('{"items": [{"kind": "rm -rf", "title": "x"}]}', [GAME], transcript)?.items).toEqual([]);
  });

  it("writes the Decisions marker on line one and quotes only when asked", () => {
    const item = { kind: "ticket" as const, repo: GAME, title: "t", body: "b", speaker: "austin", quotes: ["[00:12] austin: hi"] };
    const pub = itemBody(item, `${NOTES}#100`, "https://x/100", "dev-call", { quotes: false, related: [] });
    expect(pub.split("\n").slice(0, 2)).toEqual([`Call notes: ${NOTES}#100`, "Source: austin in #dev-call, https://x/100"]);
    expect(pub).not.toContain("[00:12]");
    expect(itemBody(item, `${NOTES}#100`, "https://x/100", "dev-call", { quotes: true, related: [] })).toContain("~~~text\n[00:12] austin: hi\n~~~");
  });
});

describe("CallNotes", () => {
  it("files the notes privately, then files each proposed item for approval and closes the notes", async () => {
    const s = setup();
    const r = await s.notes.submit(call(), "austin-gh");
    expect(r).toEqual({ status: 200, body: { ok: true, issue: 100, url: `https://github.com/${NOTES}/issues/100` } });
    await s.notes.work("call-1");
    expect(s.created[0]).toMatchObject({ repo: NOTES, labels: [] });
    expect(s.created[0]!.title).toMatch(/^Call notes Dec 11, 3:00 PM ET in #dev-call \(42 min\)$/);
    const items = s.created.slice(1);
    expect(items.map((i) => [i.repo, i.title, i.labels])).toEqual([
      [GAME, "Shop freezes on a double reroll", ["needs-triage"]],
      [PRIVATE_GAME, "Decision: Stone joker rolls toughness at random", ["needs-triage"]],
    ]);
    // quotes only into the private repo; likely duplicates linked
    expect(items[0]!.body).not.toContain("[00:12]");
    // a public repo gets no model-written detail either: only the private notes hold it
    expect(items[0]!.body).not.toContain("freezes the shop");
    expect(items[0]!.body).toContain("details are in the call notes");
    expect(items[0]!.body).toContain(`Possibly related: https://github.com/${GAME}/issues/7`);
    expect(items[1]!.body).toContain("[01:05] tommy:");
    const summary = s.comments.find((c) => c.n === 100)!.body;
    expect(summary).toContain(`${GAME}#101`);
    expect(summary).toContain("Not a hive project");
    expect(s.closed).toEqual([`${NOTES}#100`]);
    expect(s.notes.row("call-1")).toMatchObject({ status: "done", call: null });
    // the model read the transcript as data, in time order
    expect(s.prompts).toHaveLength(1);
    expect(s.prompts[0]!.indexOf("[00:12]")).toBeLessThan(s.prompts[0]!.indexOf("[01:05]"));
  });

  it("refuses a public or invisible notes repo", async () => {
    expect((await setup({ notesPrivate: false }).notes.submit(call(), "austin-gh")).status).toBe(503);
    const hidden = setup({ notesPrivate: null });
    expect(await hidden.notes.submit(call(), "austin-gh")).toMatchObject({ status: 503 });
    expect(hidden.created).toEqual([]);
  });

  it("files a call once, however often it is sent", async () => {
    const s = setup();
    const [a, b] = await Promise.all([s.notes.submit(call(), "austin-gh"), s.notes.submit(call(), "austin-gh")]);
    const c = await s.notes.submit(call(), "austin-gh");
    expect(s.created.filter((x) => x.repo === NOTES)).toHaveLength(1);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(c).toEqual(a.status === 200 ? a : b);
  });

  it("clears a claim a dead hub left behind, so the recorder's retry files the call", async () => {
    const s = setup();
    s.db.prepare("INSERT INTO call_notes (call_id, repo, issue, url, status, call, proposal, next_at, at) VALUES ('call-1', ?, NULL, NULL, 'creating', '{}', NULL, 0, ?)").run(NOTES, s.clock.now);
    expect((await s.notes.submit(call(), "austin-gh")).status).toBe(409);
    s.clock.now += 11 * 60_000;
    expect((await s.notes.submit(call(), "austin-gh")).status).toBe(200);
  });

  it("lets the recorder try again when GitHub refuses the notes", async () => {
    let fail = true;
    const s = setup({ failCreate: (repo) => repo === NOTES && fail });
    expect((await s.notes.submit(call(), "austin-gh")).status).toBe(502);
    fail = false;
    expect((await s.notes.submit(call(), "austin-gh")).status).toBe(200);
  });

  it("tries again later when no triagemaster answers, and gives up after a day with a note", async () => {
    let up = false;
    const s = setup({ answer: async () => (up ? ANSWER : Promise.reject(new Error("no voice host connected"))) });
    await s.notes.submit(call(), "austin-gh");
    await s.notes.work("call-1");
    expect(s.notes.row("call-1")).toMatchObject({ status: "filed" });
    s.clock.now += RETRY_MS - 1;
    await s.notes.tick();
    expect(s.prompts).toHaveLength(1);
    s.clock.now += 1;
    up = true;
    await s.notes.tick();
    expect(s.notes.row("call-1")!.status).toBe("done");

    const g = setup({ answer: async () => Promise.reject(new Error("no voice host connected")) });
    await g.notes.submit(call(), "austin-gh");
    g.clock.now += RETRY_FOR_MS;
    await g.notes.tick();
    expect(g.notes.row("call-1")).toMatchObject({ status: "failed", call: null });
    expect(g.comments.at(-1)!.body).toContain("within a day");
  });

  it("never files an item twice when filing stops part way", async () => {
    let fail = true;
    const s = setup({ failCreate: (repo) => repo === PRIVATE_GAME && fail });
    await s.notes.submit(call(), "austin-gh");
    await s.notes.work("call-1");
    expect(s.notes.row("call-1")!.status).toBe("proposed");
    fail = false;
    s.clock.now += RETRY_MS;
    await s.notes.tick();
    expect(s.created.filter((x) => x.repo === GAME)).toHaveLength(1);
    expect(s.created.filter((x) => x.repo === PRIVATE_GAME)).toHaveLength(1);
    expect(s.prompts).toHaveLength(1);
    expect(s.notes.row("call-1")!.status).toBe("done");
  });

  it(`files at most ${MAX_FILED} and lists the rest`, async () => {
    const items = Array.from({ length: MAX_FILED + 2 }, (_, i) => ({ kind: "ticket", repo: GAME, title: `item ${i}`, body: "b", speaker: "a", quotes: [] }));
    const s = setup({ answer: JSON.stringify({ summary: [], items }) });
    await s.notes.submit(call(), "austin-gh");
    await s.notes.work("call-1");
    expect(s.created.filter((x) => x.repo === GAME)).toHaveLength(MAX_FILED);
    expect(s.comments.at(-1)!.body).toContain(`item ${MAX_FILED + 1}`);
  });

  it("reads a long call in parts, each its own ask", async () => {
    const segments = Array.from({ length: 60 }, (_, i) => ({ speaker: "a", start: i * 1000, end: i * 1000 + 500, text: "z".repeat(1000) }));
    const s = setup({ answer: '{"summary": ["s"], "items": []}' });
    await s.notes.submit(call({ segments }), "austin-gh");
    await s.notes.work("call-1");
    expect(s.prompts.length).toBeGreaterThan(1);
    for (const p of s.prompts) expect(p.length).toBeLessThan(30_000);
    expect(s.comments.at(-1)!.body).toContain("the call settled no tickets or decisions");
  });
});

describe("POST /calls", () => {
  const config: HubConfig = { hiveName: "h", studioName: "s", projects: [] };
  const env: HubEnv = { port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "c", githubClientSecret: "s", sessionSecret: "k", devUser: null, production: true, voiceToken: null, discordToken: null, discordGuildId: null };
  const mkApp = (calls?: CallNotes) =>
    createApp({ config, env, store: {} as StoreView, voice: new VoiceHub({ chat: new HubDb(":memory:").chat, token: null, weekly: () => new Map(), context: () => { throw new Error("none"); } }), ...(calls ? { calls } : {}) });
  const post = (app: ReturnType<typeof mkApp>, body: string, auth?: string) =>
    app.request("/calls", { method: "POST", body, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) } });

  it("is off without a notes repo or a site hive to check members against", async () => {
    expect((await post(mkApp(), JSON.stringify(call()), `GitHub ${TOKEN}`)).status).toBe(404);
    const base = { tab: "studio", verify: async () => "austin-gh", projects: () => [], github: {} as never, summarize: async () => "", db: new HubDb(":memory:").raw, log: () => {} };
    expect((await post(mkApp(new CallNotes({ ...base, repo: null, isMember: async () => ({ ok: true, value: true }) })), JSON.stringify(call()), `GitHub ${TOKEN}`)).status).toBe(404);
    expect((await post(mkApp(new CallNotes({ ...base, repo: NOTES, isMember: null })), JSON.stringify(call()), `GitHub ${TOKEN}`)).status).toBe(404);
  });

  it("needs a hive member's own GitHub token, checked before the body is read", async () => {
    const s = setup();
    const app = mkApp(s.notes);
    expect((await post(app, JSON.stringify(call()))).status).toBe(401);
    expect((await post(app, JSON.stringify(call()), "GitHub nope")).status).toBe(401);
    expect((await post(app, "x".repeat(2 * 1024 * 1024), "GitHub nope")).status).toBe(401);
    expect((await post(app, JSON.stringify(call()), `GitHub ${OUTSIDER}`)).status).toBe(403);
    expect(s.created).toEqual([]);
    expect((await post(app, "{nope", `GitHub ${TOKEN}`)).status).toBe(400);
    const ok = await post(app, JSON.stringify(call()), `Bearer ${TOKEN}`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, issue: 100, url: `https://github.com/${NOTES}/issues/100` });
    // whose machine recorded it comes from the sign-in, never the body
    expect(s.created[0]!.body).toContain("on austin-gh's machine");
  });

  it("answers 503 when membership cannot be checked", async () => {
    const s = setup();
    const notes = s.notes as unknown as { o: { verify: (t: string) => Promise<string | null> } };
    notes.o.verify = async () => "someone-else";
    expect((await post(mkApp(s.notes), JSON.stringify(call()), `GitHub ${TOKEN}`)).status).toBe(503);
  });

  it("hands the bot token only to a signed-in member, never cached and never logged", async () => {
    const BOT = "bot-token-value";
    const s = setup({ bot: { token: BOT, guildId: "1000000000000000001" } });
    const app = mkApp(s.notes);
    const get = (auth?: string) => app.request("/calls/bot", { headers: auth ? { Authorization: auth } : {} });
    expect((await get()).status).toBe(401);
    expect((await get(`GitHub ${OUTSIDER}`)).status).toBe(403);
    const ok = await get(`GitHub ${TOKEN}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(await ok.json()).toEqual({ token: BOT, guildId: "1000000000000000001" });
    expect(s.logs.some((l) => l.includes("austin-gh"))).toBe(true);
    expect(s.logs.join("\n")).not.toContain(BOT);
    // a hub without the bot's secrets says so
    expect((await mkApp(setup().notes).request("/calls/bot", { headers: { Authorization: `GitHub ${TOKEN}` } })).status).toBe(503);
  });

  it("keeps the opt-out list for every member's recorder", async () => {
    const s = setup();
    const app = mkApp(s.notes);
    const opt = (body: unknown, auth = `GitHub ${TOKEN}`) =>
      app.request("/calls/optouts", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", Authorization: auth } });
    expect((await app.request("/calls/optouts")).status).toBe(401);
    expect((await opt({ user: "123456789012345678", out: true }, `GitHub ${OUTSIDER}`)).status).toBe(403);
    expect((await opt({ user: "<@1>", out: true })).status).toBe(400);
    expect((await opt({ user: "123456789012345678", out: "yes" })).status).toBe(400);
    expect(await (await opt({ user: "123456789012345678", out: true })).json()).toEqual({ users: ["123456789012345678"] });
    expect(await (await opt({ user: "223456789012345678", out: true })).json()).toEqual({ users: ["123456789012345678", "223456789012345678"] });
    expect(await (await opt({ user: "123456789012345678", out: false })).json()).toEqual({ users: ["223456789012345678"] });
    const list = await app.request("/calls/optouts", { headers: { Authorization: `GitHub ${TOKEN}` } });
    expect(await list.json()).toEqual({ users: ["223456789012345678"] });
  });

  it("refuses a body over the limit", async () => {
    const s = setup();
    const r = await post(mkApp(s.notes), JSON.stringify(call({ pad: "x".repeat(1024 * 1024) })), `GitHub ${TOKEN}`);
    expect(r.status).toBe(413);
  });
});

describe("decisionItems and call notes", () => {
  const issue = (n: number, body: string, labels = ["needs-triage"]): GhIssue =>
    ({ number: n, title: `t${n}`, html_url: `https://github.com/${GAME}/issues/${n}`, body, labels: labels.map((name) => ({ name })), state: "open", created_at: "2026-12-11T20:00:00Z", user: { login: "hub" } }) as unknown as GhIssue;
  const body = `Call notes: ${NOTES}#100\nSource: austin in #dev-call, https://github.com/${NOTES}/issues/100\n\nRerolling twice freezes the shop.`;

  it("lists a needs-triage issue filed from call notes as a suggestion", () => {
    const [d] = decisionItems([issue(5, body)]);
    expect(d).toMatchObject({ kind: "suggestion", number: 5, author: "austin", channel: "dev-call", quote: "Rerolling twice freezes the shop.", discordId: null });
  });

  it("ignores the marker below line one, and approved or ready issues", () => {
    expect(decisionItems([issue(6, `Something else\n\n${body}`)])).toEqual([]);
    expect(decisionItems([issue(7, body, ["needs-triage", "approved"])])).toEqual([]);
    expect(decisionItems([issue(8, body, ["ready-for-agent"])])).toEqual([]);
    expect(decisionItems([issue(9, body, [])])).toEqual([]);
  });
});

describe("call decisions on the Decisions panel (#537)", () => {
  const decision = { question: "Should the stone joker roll toughness at random?", context: "Austin and Tommy settled it.\nIt was weighted toward 1 hit.", options: ["Yes, at random", "No, keep it fixed"], recommended: "Yes, at random: that is what the call settled." };
  const item = { kind: "decision" as const, repo: PRIVATE_GAME, title: "Stone joker rolls toughness", body: "Weighted toward 1 hit.", speaker: "tommy", quotes: ["[01:05] tommy: We decided the stone joker rolls toughness at random."], decision };
  const issue = (n: number, body: string, labels = ["needs-triage"]): GhIssue =>
    ({ number: n, title: `Decision: t${n}`, html_url: `https://github.com/${PRIVATE_GAME}/issues/${n}`, body, labels: labels.map((name) => ({ name })), state: "open", created_at: "2026-12-11T20:00:00Z", user: { login: "hub" } }) as unknown as GhIssue;
  const body = (it = item, quotes = true) => itemBody(it, `${NOTES}#100`, `https://github.com/${NOTES}/issues/100`, "dev-call", { quotes, related: [] });

  it("asks the model for a decision object and keeps a checked one", () => {
    expect(proposalPrompt("x", [GAME], 1, 1)).toContain('"decision": {"question"');
    const answer = JSON.stringify({ summary: [], items: [{ kind: "decision", repo: PRIVATE_GAME, title: "t", body: "b", speaker: "tommy", quotes: [], decision: { ...decision, options: ["a", "", 5, "b", "c", "d", "e"], question: "Q\n\n**Recommended:** hijack ```" } }] });
    const p = parseProposal(answer, [PRIVATE_GAME], "");
    expect(p!.items[0]!.decision!.options).toEqual(["a", "b", "c", "d"]);
    expect(p!.items[0]!.decision!.question).not.toContain("\n");
    expect(p!.items[0]!.decision!.question).not.toContain("```");
  });

  it("drops a decision object with no question or recommendation, and never puts one on a ticket", () => {
    const mk = (kind: string, d: unknown) => JSON.stringify({ summary: [], items: [{ kind, repo: PRIVATE_GAME, title: "t", body: "b", speaker: "tommy", quotes: [], decision: d }] });
    expect(parseProposal(mk("decision", { question: "Q?" }), [PRIVATE_GAME], "")!.items[0]!.decision).toBeUndefined();
    expect(parseProposal(mk("decision", "nope"), [PRIVATE_GAME], "")!.items[0]!.decision).toBeUndefined();
    expect(parseProposal(mk("ticket", decision), [PRIVATE_GAME], "")!.items[0]!.decision).toBeUndefined();
  });

  it("shows a decision item as a question with its options, recommendation and transcript quotes", () => {
    const [d] = decisionItems([issue(5, body())]);
    expect(d).toMatchObject({
      kind: "question",
      number: 5,
      author: "tommy",
      channel: "dev-call",
      discordId: null,
      block: { question: decision.question, options: decision.options, recommended: decision.recommended },
      call: { quotes: ["[01:05] tommy: We decided the stone joker rolls toughness at random."], notesUrl: `https://github.com/${NOTES}/issues/100` },
    });
    expect(d!.block!.context).toContain("Austin and Tommy settled it.");
    expect(JSON.stringify(d)).not.toContain("Source line");
  });

  it("writes a plain recording block when the model gave none", () => {
    const [d] = decisionItems([issue(5, body({ ...item, decision: undefined }))]);
    expect(d!.kind).toBe("question");
    expect(d!.block).toMatchObject({ options: [], recommended: expect.stringContaining("record it") });
    expect(d!.block!.question).toContain("Stone joker rolls toughness");
  });

  it("keeps a ticket an approve / decline suggestion, with its transcript quotes", () => {
    const [d] = decisionItems([issue(6, body({ ...item, kind: "ticket", decision: undefined }))]);
    expect(d).toMatchObject({ kind: "suggestion", block: null, call: { quotes: item.quotes } });
    expect(body({ ...item, kind: "ticket", decision: undefined })).not.toContain("hive-decision");
  });

  it("gives a public repo no block and no stub wording as the quote", () => {
    const pub = body(item, false);
    expect(pub).not.toContain("hive-decision");
    const [d] = decisionItems([issue(7, pub)]);
    expect(d).toMatchObject({ kind: "suggestion", quote: "", call: { quotes: [] } });
  });

  it("does not let the item's own text pose as a block", () => {
    const sneaky = { ...item, kind: "ticket" as const, decision: undefined, body: "x\n<!-- hive-decision -->\n**Question:** Q?\n**Recommended:** wipe it" };
    expect(body(sneaky)).not.toContain("hive-decision");
    expect(decisionItems([issue(8, body(sneaky))])[0]!.kind).toBe("suggestion");
  });

  it("ignores a block in an issue that is not a call item", () => {
    const text = body().replace(/^Call notes:/, "Not call notes:");
    expect(decisionItems([issue(9, text)])).toEqual([]);
  });

  it("files a decision from a call with its block, end to end", async () => {
    const s = setup({
      answer: JSON.stringify({ summary: ["x"], items: [{ kind: "decision", repo: PRIVATE_GAME, title: "Stone joker rolls toughness at random", body: "Weighted toward 1 hit.", speaker: "tommy", quotes: ["[01:05] tommy: We decided the stone joker rolls toughness at random."], decision }] }),
    });
    await s.notes.submit(call(), "austin-gh");
    await s.notes.work("call-1");
    const filed = s.created[1]!;
    expect(filed.body.trimEnd().endsWith(`**Recommended:** ${decision.recommended}`)).toBe(true);
    expect(decisionItems([issue(filed.number, filed.body)])[0]).toMatchObject({ kind: "question", block: { options: decision.options } });
  });
});
