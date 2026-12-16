// GET /hives/:owner/:repo/decisions, GET .../decisions/:n and POST .../decisions/:n (#564): the terminal grill answers the
// Decisions panel's items with the member's own GitHub token (no cookie), through the same store.decide as a tab answer.
import { describe, expect, it } from "vitest";
import { DECISION_FRESH_PER_WINDOW, createApp, type StoreView, type VoiceView } from "../src/server/app.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { CallerAuth } from "../src/server/hives/caller.js";
import { StudioError } from "../src/server/store.js";
import { DECISION_CHANGED, DECISION_NOT_WAITING } from "../src/shared/core/decisions.js";
import type { Parsed } from "../src/shared/core/protocol.js";
import type { DecisionItem } from "../src/shared/types.js";

const HIVE = "acme/acme-hive";
const config: HubConfig = { hiveName: "the hive", studioName: "S", projects: [], hives: [HIVE] };
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true, voiceToken: null,
};
const item = (n: number, recommended: string): DecisionItem => ({
  kind: "question", number: n, title: `Q${n}`, url: `u${n}`, author: "tk", channel: null, quote: "q", discordId: null, labels: ["ready-for-human"],
  block: { question: "Which?", context: "c", options: ["A", "B"], recommended }, waitingSince: 1, blocking: 0,
});

function make(opts: { members?: string[]; githubDown?: boolean; decide?: (...a: unknown[]) => Promise<void>; fresh?: (project: string, n: number) => Promise<DecisionItem | null> } = {}) {
  const decided: unknown[][] = [];
  const freshReads: [string, number][] = [];
  const store = {
    allowedHandles: () => new Set<string>(),
    decisions: (project: string) =>
      project.toLowerCase() === "acme/alpha" ? { hive: HIVE, id: "alpha-id", repo: "Acme/Alpha", decisions: [item(5, "A"), item(6, "B")], unread: true } : null,
    decisionNow: async (project: string, n: number) => {
      freshReads.push([project, n]);
      return opts.fresh ? opts.fresh(project, n) : item(n, "B");
    },
    decide: async (...a: unknown[]) => {
      decided.push(a);
      await opts.decide?.(...a);
    },
  } as unknown as StoreView;
  const members = new Set(opts.members ?? ["ann"]);
  const hiveCaller = new CallerAuth({
    verify: async (t) => (t === "bad" ? null : t.replace(/^tok-/, "")),
    isMember: async (login): Promise<Parsed<boolean>> => (opts.githubDown ? { ok: false, error: "GitHub answered 502" } : { ok: true, value: members.has(login) }),
  });
  const app = createApp({
    config, env, store, voice: {} as VoiceView, siteHive: HIVE,
    hives: { membership: { isMember: async () => ({ ok: true, value: true }) } },
    hiveCaller,
  });
  return { app, decided, freshReads };
}
const asAnn = { Authorization: "GitHub tok-ann" };
const post = (body: unknown, headers: Record<string, string> = asAnn) => ({ method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const LIST = `/hives/${HIVE}/decisions`;

describe("the hive decisions list (#564)", () => {
  it("serves the project's panel items to a member with their own GitHub token", async () => {
    const { app } = make();
    const r = await app.request(`${LIST}?project=acme%2FALPHA`, { headers: asAnn });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ hive: HIVE, project: "Acme/Alpha", decisions: [item(5, "A"), item(6, "B")], unread: true });
  });

  it("answers 400 without a project, and 404 for a project the hive does not list (its own message)", async () => {
    const { app } = make();
    expect((await app.request(LIST, { headers: asAnn })).status).toBe(400);
    const no = await app.request(`${LIST}?project=acme%2Fnope`, { headers: asAnn });
    expect(no.status).toBe(404);
    expect(await no.json()).toEqual({ error: "no project acme/nope in this hive" });
  });

  it("refuses no token, a bad token and a non-member, answers 503 when GitHub cannot say, and 404 for another hive", async () => {
    const { app } = make();
    const url = `${LIST}?project=acme%2Falpha`;
    expect((await app.request(url)).status).toBe(401);
    expect((await app.request(url, { headers: { Authorization: "GitHub bad" } })).status).toBe(401);
    expect((await app.request(url, { headers: { Authorization: "GitHub tok-mallory" } })).status).toBe(403);
    expect((await make({ githubDown: true }).app.request(url, { headers: asAnn })).status).toBe(503);
    const other = await app.request(`/hives/other/hive/decisions?project=acme%2Falpha`, { headers: asAnn });
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ error: "not found" });
  });

  it("is not reachable with the site's session cookie alone", async () => {
    const { app } = make();
    expect((await app.request(`${LIST}?project=acme%2Falpha`, { headers: { Cookie: "hub_session=x" } })).status).toBe(401);
  });
});

describe("one decision read fresh (#564)", () => {
  it("returns the item the store reads now, for the hive's spelling of the project", async () => {
    const { app, freshReads } = make();
    const r = await app.request(`${LIST}/5?project=ACME/alpha`, { headers: asAnn });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ item: item(5, "B") });
    expect(freshReads).toEqual([["Acme/Alpha", 5]]);
  });

  it("answers 404 with its message when the item is no longer waiting, 502 when GitHub cannot be read", async () => {
    const gone = await make({ fresh: async () => null }).app.request(`${LIST}/5?project=acme/alpha`, { headers: asAnn });
    expect(gone.status).toBe(404);
    const body = (await gone.json()) as { error: string };
    expect(body.error).toBe("#5 is not waiting for a decision");
    expect(body.error).toContain(DECISION_NOT_WAITING);
    const down = await make({ fresh: async () => { throw new StudioError(502, "could not read the issue from GitHub"); } }).app.request(`${LIST}/5?project=acme/alpha`, { headers: asAnn });
    expect(down.status).toBe(502);
  });

  it("refuses a bad number, a missing or unknown project, and no token", async () => {
    const { app, freshReads } = make();
    for (const n of ["0", "abc", "1234567890", "-1"]) expect((await app.request(`${LIST}/${n}?project=acme/alpha`, { headers: asAnn })).status, n).toBe(404);
    expect((await app.request(`${LIST}/5`, { headers: asAnn })).status).toBe(400);
    expect((await app.request(`${LIST}/5?project=acme/nope`, { headers: asAnn })).status).toBe(404);
    expect((await app.request(`${LIST}/5?project=acme/alpha`)).status).toBe(401);
    expect(freshReads).toEqual([]);
  });

  it("limits a login's fresh reads per window (each costs two GitHub calls on the hub's token), a window per login", async () => {
    const { app, freshReads } = make({ members: ["ann", "bob"] });
    for (let i = 0; i < DECISION_FRESH_PER_WINDOW; i++) expect((await app.request(`${LIST}/5?project=acme/alpha`, { headers: asAnn })).status).toBe(200);
    const over = await app.request(`${LIST}/5?project=acme/alpha`, { headers: asAnn });
    expect(over.status).toBe(429);
    expect(freshReads.length).toBe(DECISION_FRESH_PER_WINDOW);
    expect((await app.request(`${LIST}/5?project=acme/alpha`, { headers: { Authorization: "GitHub tok-bob" } })).status).toBe(200);
    // the list reads the cache, so it is not limited
    expect((await app.request(`${LIST}?project=acme/alpha`, { headers: asAnn })).status).toBe(200);
  });
});

describe("answering a decision with a token (#564)", () => {
  it("calls store.decide with the token's login, the resolved project id and the parsed body, and answers 204", async () => {
    const { app, decided } = make();
    const r = await app.request(`${LIST}/5?project=acme/ALPHA`, post({ verdict: "approve", option: 1, expect: "B" }));
    expect(r.status).toBe(204);
    expect(decided).toEqual([["ann", "alpha-id", 5, "approve", null, 1, "B"]]);
    await app.request(`${LIST}/6?project=acme/alpha`, post({ verdict: "deny", text: "no thanks" }));
    expect(decided[1]).toEqual(["ann", "alpha-id", 6, "deny", "no thanks", null, null]);
    await app.request(`${LIST}/6?project=acme/alpha`, post({ verdict: "approve" }));
    expect(decided[2]).toEqual(["ann", "alpha-id", 6, "approve", null, null, null]);
  });

  it("carries the store's refusals as the /api route does: 409 changed, 404 not waiting, 409 busy, 403, 502", async () => {
    const refuse = (status: number, message: string) => make({ decide: async () => { throw new StudioError(status, message); } });
    const changed = await refuse(409, `the decision ${DECISION_CHANGED}: reload and pick again`).app.request(`${LIST}/5?project=acme/alpha`, post({ verdict: "approve", option: 0, expect: "A" }));
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual({ error: "the decision changed since you opened it: reload and pick again" });
    expect((await refuse(404, "#5 is not waiting for a decision").app.request(`${LIST}/5?project=acme/alpha`, post({ verdict: "approve" }))).status).toBe(404);
    expect((await refuse(409, "#5 is being answered by someone else").app.request(`${LIST}/5?project=acme/alpha`, post({ verdict: "approve" }))).status).toBe(409);
    const forbidden = await refuse(403, "ann is not a studio member and may not answer decisions").app.request(`${LIST}/5?project=acme/alpha`, post({ verdict: "approve" }));
    expect(forbidden.status).toBe(403);
    expect((await refuse(502, "could not read the issue from GitHub").app.request(`${LIST}/5?project=acme/alpha`, post({ verdict: "approve" }))).status).toBe(502);
  });

  it("validates the body exactly as the /api route does", async () => {
    const { app, decided } = make();
    const go = async (body: unknown) => app.request(`${LIST}/5?project=acme/alpha`, post(body));
    expect((await go({ verdict: "maybe" })).status).toBe(400);
    expect((await go("not json")).status).toBe(400);
    expect((await go({ verdict: "approve", text: 5 })).status).toBe(400);
    expect((await go({ verdict: "approve", option: 1.5 })).status).toBe(400);
    expect((await go({ verdict: "approve", option: 100 })).status).toBe(400);
    expect((await go({ verdict: "approve", expect: 7 })).status).toBe(400);
    const long = await go({ verdict: "approve", text: "x".repeat(2001) });
    expect(long.status).toBe(413);
    expect(decided).toEqual([]);
  });

  it("refuses a bad number, a missing or unknown project, and no token, before the store is asked", async () => {
    const { app, decided } = make();
    expect((await app.request(`${LIST}/0?project=acme/alpha`, post({ verdict: "approve" }))).status).toBe(404);
    expect((await app.request(`${LIST}/5`, post({ verdict: "approve" }))).status).toBe(400);
    const no = await app.request(`${LIST}/5?project=acme/nope`, post({ verdict: "approve" }));
    expect(no.status).toBe(404);
    expect(await no.json()).toEqual({ error: "no project acme/nope in this hive" });
    expect((await app.request(`${LIST}/5?project=acme/alpha`, post({ verdict: "approve" }, {}))).status).toBe(401);
    expect(decided).toEqual([]);
  });

  it("answers 413, not 400, for a body over the limit, with or without a Content-Length", async () => {
    const { app, decided } = make();
    const big = JSON.stringify({ verdict: "approve", text: "x".repeat(100_000) });
    const withLength = await app.request(`${LIST}/5?project=acme/alpha`, post(big));
    expect(withLength.status).toBe(413);
    const chunked = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
    const streamed = await app.request(`${LIST}/5?project=acme/alpha`, { method: "POST", headers: { ...asAnn, "Content-Type": "application/json" }, body: chunked, duplex: "half" } as RequestInit);
    expect(streamed.status).toBe(413);
    expect(decided).toEqual([]);
  });
});
