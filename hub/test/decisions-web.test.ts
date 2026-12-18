import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DecisionList, PriorHint, SettledBody, sameAsBody, sendOptimistic, waitingFor, type SettledActs, type SettledLoad } from "../src/web/App";
import { answerDecision, changeSettled, confirmSettled, getSettled, retractSettled, settledQuery } from "../src/web/api";
import type { DecisionBlock, DecisionItem, SettledEntryView, SettledReply } from "../src/shared/types";

const item = (over: Partial<DecisionItem>): DecisionItem => ({
  kind: "question", number: 1, title: "T", url: "https://github.com/o/r/issues/1", author: "bot", channel: null, quote: "Which port?", discordId: null, labels: [],
  block: null, waitingSince: null, blocking: 0, ...over,
});
const block: DecisionBlock = {
  question: "Which port should the dev server use?",
  context: "Port 8080 is taken on the CI box.",
  options: ["Keep 8080 and move the CI service", "Move the dev server to 3000"],
  recommended: "Move the dev server to 3000: it is a one-line change.",
};
const render = (items: DecisionItem[]) => renderToStaticMarkup(createElement(DecisionList, { project: "derelict", items }));

describe("Decisions panel (web)", () => {
  it("groups questions and Discord suggestions, each with its ticket link and approve buttons", () => {
    const html = render([item({ number: 7, block }), item({ kind: "suggestion", number: 8, author: "sam_p", channel: "bugs", quote: "Floor gap" })]);
    expect(html).toContain("Waiting on a human");
    expect(html).toContain("From Discord");
    expect(html).toContain("✓ Approve");
    expect(html).toContain("in #bugs");
    expect(html).toContain("#7");
    expect(html).toContain("#8");
  });

  it("shows a question's block: the question, context, recommendation, Yes, one button per option, and Something else", () => {
    const html = render([item({ number: 7, block })]);
    expect(html).toContain("Which port should the dev server use?");
    expect(html).toContain("Port 8080 is taken on the CI box.");
    expect(html).toContain("Move the dev server to 3000: it is a one-line change.");
    expect(html).toContain("✓ Yes");
    expect(html).toContain("Keep 8080 and move the CI service");
    expect(html).toContain("Move the dev server to 3000</button>");
    expect(html).toContain("Something else…");
    expect(html).not.toContain("Approve");
    expect(html).not.toContain("Decline");
  });

  it("shows a question with no block yet as being rewritten, with its title and ticket, and nothing to answer", () => {
    const html = render([item({ number: 7, title: "Pick the port", waitingSince: 0 })]);
    expect(html).toContain("Being rewritten as a decision.");
    expect(html).toContain("Pick the port");
    expect(html).toContain("#7");
    expect(html).not.toContain("<button");
  });

  it("shows how long an item has waited and what it blocks", () => {
    const now = Math.floor(Date.now() / 1000);
    const html = render([item({ number: 7, block, waitingSince: now - 3 * 86_400, blocking: 2 })]);
    expect(html).toContain("waiting 3 d");
    expect(html).toContain("blocks 2");
    expect(waitingFor(now - 5 * 3_600, now)).toBe("waiting 5 h");
    expect(waitingFor(now - 60, now)).toBe("waiting under 1 h");
    expect(waitingFor(null, now)).toBeNull();
  });

  it("renders the issue's text as text, never as markup", () => {
    const html = render([item({ number: 7, block: { ...block, question: "<img src=x onerror=alert(1)>?" } })]);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;?");
    expect(html).not.toContain("<img");
  });

  it("shows four and offers the rest", () => {
    const html = render([1, 2, 3, 4, 5, 6].map((n) => item({ number: n })));
    expect(html).toContain("Show all 6");
    expect(html).not.toContain("#5");
  });

  it("hides an answered card before the send finishes and restores it with the error when the send fails (#480)", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const pending = sendOptimistic(
      () => new Promise<void>((r) => (release = r)),
      () => calls.push("hide"),
      (m) => calls.push(`restore:${m}`),
    );
    expect(calls).toEqual(["hide"]);
    release();
    await pending;
    expect(calls).toEqual(["hide"]);

    const failed: string[] = [];
    await sendOptimistic(
      () => Promise.reject(new Error("boom")),
      () => failed.push("hide"),
      (m) => failed.push(`restore:${m}`),
    );
    expect(failed).toEqual(["hide", "restore:boom"]);
  });

  it("shows no 'Sending…' label on the answer buttons", () => {
    const html = render([item({ number: 7, block }), item({ kind: "suggestion", number: 8 })]);
    expect(html).not.toContain("Sending…");
    expect(html).not.toContain("Approving…");
  });
});

describe("call items on the Decisions panel (#537)", () => {
  const call = { quotes: ["[01:05] tommy: We decided the stone joker rolls toughness at random."], notesUrl: "https://github.com/o/notes/issues/100" };

  it("shows a call decision like any other, with who raised it, the transcript lines and the call notes", () => {
    const html = render([item({ number: 9, author: "tommy", channel: "dev-call", block, call })]);
    expect(html).toContain("Which port should the dev server use?");
    expect(html).toContain("✓ Yes");
    expect(html).toContain("Keep 8080 and move the CI service");
    expect(html).toContain("raised by <b>tommy</b>");
    expect(html).toContain("in #dev-call");
    expect(html).toContain("[01:05] tommy: We decided the stone joker rolls toughness at random.");
    expect(html).toContain('href="https://github.com/o/notes/issues/100"');
    expect(html).not.toContain("Source line");
  });

  it("shows a call ticket's transcript lines on its approve / decline card", () => {
    const html = render([item({ kind: "suggestion", number: 10, author: "austin", channel: "dev-call", quote: "Shop freezes", call })]);
    expect(html).toContain("✓ Approve");
    expect(html).toContain("[01:05] tommy:");
  });

  it("shows no call block on an ordinary item", () => {
    expect(render([item({ number: 7, block })])).not.toContain("From a recorded call");
  });
});

describe("the panel's guard (#565 TD10)", () => {
  const prior = { ref: "acme/game:D1", date: "2026-11-02", question: "What is the launch date?", answer: "The first of March.", current: true as const };
  const launch: DecisionBlock = { ...block, question: "When do we launch?" };

  it("shows 'Answered before' with the ref, date and answer, and a Same answer button", () => {
    const html = render([item({ number: 7, block: launch, prior })]);
    expect(html).toContain("Answered before (acme/game:D1, 2026-11-02)");
    expect(html).toContain("The first of March.");
    expect(html).toContain("Same answer");
    expect(html).toContain("Same as acme/game:D1");
  });

  it("shows no hint when the item has no prior", () => {
    const html = render([item({ number: 7, block: launch })]);
    expect(html).not.toContain("Answered before");
    expect(html).not.toContain("Same answer");
  });

  it("shows no hint on a card that is not a question with a block", () => {
    expect(render([item({ number: 7, prior })])).not.toContain("Same answer");
  });

  it("Same answer posts the existing answer endpoint with the text 'Same as <ref>' and nothing else", async () => {
    const sent = stubFetch();
    await answerDecision("derelict", 7, sameAsBody("acme/game:D1"));
    expect(sent).toEqual([{ url: "/api/projects/derelict/decisions/7", method: "POST", body: { verdict: "approve", text: "Same as acme/game:D1" } }]);
  });

  it("the rendered Same answer button, clicked, posts exactly 'Same as <ref>' on its ticket", async () => {
    const sent = stubFetch();
    let posting: Promise<void> = Promise.resolve();
    const hint = PriorHint({ prior, number: 7, busy: false, onSame: (body) => (posting = answerDecision("derelict", 7, body)) });
    const button = buttonsIn(hint).find((b) => textOf(b.props.children) === "Same answer")!;
    expect(button.props["aria-label"]).toBe("Same answer: post “Same as acme/game:D1” on #7");
    expect(button.props.disabled).toBe(false);
    button.props.onClick();
    await posting;
    expect(sent).toEqual([{ url: "/api/projects/derelict/decisions/7", method: "POST", body: { verdict: "approve", text: "Same as acme/game:D1" } }]);
  });

  it("disables the Same answer button while an answer is being sent", () => {
    const hint = PriorHint({ prior, number: 7, busy: true, onSame: () => {} });
    expect(buttonsIn(hint)[0]!.props.disabled).toBe(true);
  });

  it("shows the entry a block cites under its context, and says when it is no longer current", () => {
    const shown = { ...prior, current: true };
    const html = render([item({ number: 7, block: launch, priorShown: shown })]);
    expect(html).toContain("Prior decision (acme/game:D1, 2026-11-02)");
    expect(html).toContain("What is the launch date?");
    expect(html).toContain("The first of March.");
    expect(html).not.toContain("no longer current");
    expect(html).not.toContain("Same answer");
    const old = render([item({ number: 7, block: launch, priorShown: { ...prior, current: false } })]);
    expect(old).toContain("no longer current");
  });
});

/** the buttons of a rendered element tree (a function component called directly, so its elements can be read and its handlers called) */
function buttonsIn(node: ReactNode): ReactElement<any>[] {
  if (!isValidElement(node)) return Array.isArray(node) ? node.flatMap(buttonsIn) : [];
  const el = node as ReactElement<any>;
  return [...(el.type === "button" ? [el] : []), ...buttonsIn(el.props.children)];
}
const textOf = (n: ReactNode): string => (Array.isArray(n) ? n.map(textOf).join("") : typeof n === "string" || typeof n === "number" ? String(n) : "");

/** the browser's fetch is the system boundary: record each request and answer with `{}` */
function stubFetch(reply: unknown = {}) {
  const sent: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    sent.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  return sent;
}
afterEach(() => vi.unstubAllGlobals());

describe("the Settled section (#565 TD10)", () => {
  const entry = (over: Partial<SettledEntryView>): SettledEntryView => ({
    ref: "acme/game:D1", scope: "acme/game", question: "What is the launch date?", answer: "The first of March.", decidedOn: "2026-11-02", recordedAt: "2026-11-02T10:00:00.000Z",
    decidedBy: ["alice"], via: "hub", sources: ["https://github.com/acme/game/issues/7", "chat:2026-11-02T09:58"], recordedBy: "alice", confirmedBy: "alice", supersedes: [], supersededBy: null,
    related: [], retracted: null, tags: [], batch: null, status: "current", replacedBy: null, ...over,
  });
  const reply = (over: Partial<SettledReply> = {}): SettledReply => ({ entries: [entry({})], groups: [], partial: false, total: 1, scopes: ["acme/game", "hive"], skipped: [], readOnly: false, ...over });
  const filters = { project: "acme/game", q: "", history: false, unconfirmed: false };
  const acts: SettledActs = { confirm: async () => {}, change: async () => {}, retract: async () => {} };
  const body = (load: SettledLoad, over: { repo?: string | null; filters?: typeof filters } = {}) =>
    renderToStaticMarkup(createElement(SettledBody, { repo: over.repo === undefined ? "acme/game" : over.repo, filters: over.filters ?? filters, onFilters: () => {}, load, acts }));
  const ok = (r: SettledReply, o?: Parameters<typeof body>[1]) => body({ kind: "ok", reply: r }, o);

  it("renders an entry: question, answer, who decided, when, sources (links for URLs), who recorded it, via and its status", () => {
    const html = ok(reply());
    expect(html).toContain("Settled");
    expect(html).toContain("What is the launch date?");
    expect(html).toContain("The first of March.");
    expect(html).toContain("alice");
    expect(html).toContain("2026-11-02");
    expect(html).toContain('href="https://github.com/acme/game/issues/7"');
    expect(html).toContain("chat:2026-11-02T09:58");
    expect(html).not.toContain('href="chat:');
    expect(html).toContain("via hub");
    expect(html).toContain("recorded by <b>alice</b>");
    expect(html).toContain("confirmed by alice");
  });

  it("has a labelled search box, project filter, show-replaced-answers toggle and unconfirmed-only filter", () => {
    const html = ok(reply());
    expect(html).toContain('aria-label="Search the settled log"');
    expect(html).toContain('aria-label="Which settled log"');
    expect(html).toContain("this project");
    expect(html).toContain("hive-wide");
    expect(html).toContain("Show replaced answers");
    expect(html).toContain("Unconfirmed only");
    expect(html).toContain("1 of 1");
    expect(html).toContain('class="muted small settled-count" aria-live="polite">Showing 1 of 1');
  });

  it("links a source only when it is an http or https URL; anything else is plain text", () => {
    const html = ok(reply({ entries: [entry({ sources: ["javascript:alert(1)", "HTTP://example.com/a", "ftp://host/file", "data:text/html,x", "https://example.com/ok"] })] }));
    expect(html.match(/href="/g)).toHaveLength(1);
    expect(html).toContain('href="https://example.com/ok"');
    for (const plain of ["javascript:alert(1)", "HTTP://example.com/a", "ftp://host/file", "data:text/html,x"]) {
      expect(html, plain).toContain(plain.replace(/&/g, "&amp;"));
      expect(html, plain).not.toContain(`href="${plain}`);
    }
  });

  it("gives the ref chip its own class, not the ticket-number one", () => {
    const html = ok(reply());
    expect(html).toContain('<span class="chip settled-ref">acme/game:D1</span>');
    expect(html).not.toContain("chip num");
  });

  it("offers this project only on a project's page", () => {
    expect(ok(reply(), { repo: null, filters: { ...filters, project: "all" } })).not.toContain("this project");
  });

  it("shows Confirm, Change and Retract on a current entry, and Confirm this import when it came in a batch", () => {
    const one = ok(reply());
    expect(one).toContain('aria-label="Change acme/game:D1"');
    expect(one).toContain('aria-label="Retract acme/game:D1"');
    expect(one).not.toContain("Confirm acme/game:D1");
    const unconfirmed = ok(reply({ entries: [entry({ confirmedBy: null, batch: "import-1" })] }));
    expect(unconfirmed).toContain("unconfirmed");
    expect(unconfirmed).toContain('aria-label="Confirm acme/game:D1"');
    expect(unconfirmed).toContain("Confirm this import");
    expect(ok(reply({ entries: [entry({ confirmedBy: null })] }))).not.toContain("Confirm this import");
  });

  it("hides every action when the log is read-only and says so", () => {
    const html = ok(reply({ readOnly: true, entries: [entry({ confirmedBy: null, batch: "b" })] }));
    expect(html).not.toContain("Change acme/game:D1");
    expect(html).not.toContain("Retract acme/game:D1");
    expect(html).not.toContain("Confirm acme/game:D1");
    expect(html).toContain("read-only");
  });

  it("shows replaced and retracted entries with their badge and no action", () => {
    const html = ok(
      reply({
        entries: [
          entry({ ref: "acme/game:D1", status: "superseded", replacedBy: "acme/game:D4" }),
          entry({ ref: "acme/game:D2", status: "retracted", retracted: { by: "bob", at: "2026-12-01T00:00:00.000Z", why: "wrong game" } }),
        ],
        total: 2,
      }),
    );
    expect(html).toContain("replaced by acme/game:D4");
    expect(html).toContain("retracted by bob");
    expect(html).toContain("wrong game");
    expect(html).not.toContain("Change acme/game");
    expect(html).not.toContain("Retract acme/game");
  });

  it("groups another current answer to the same question under its lead (F3)", () => {
    const html = ok(reply({ groups: [{ lead: "acme/game:D3", also: [{ ref: "acme/game:D1", kind: "older" }, { ref: "acme/game:D2", kind: "unconfirmed" }] }], entries: [entry({ ref: "acme/game:D3" }), entry({ ref: "acme/game:D1" })], total: 2 }));
    expect(html).toContain("also current, older: acme/game:D1");
    expect(html).toContain("also current, unconfirmed: acme/game:D2");
  });

  it("warns about files it could not read, and about partial matches and a cut list", () => {
    const html = ok(reply({ skipped: [{ file: "decisions/acme-game.json", error: "bad json" }], partial: true, total: 250 }), { filters: { ...filters, q: "launch date" } });
    expect(html).toContain("decisions/acme-game.json");
    expect(html).toContain("bad json");
    expect(html).toContain("at least half");
    expect(html).toContain("1 of 250");
  });

  it("has loading, empty and error states, and renders entry text as text", () => {
    expect(body({ kind: "loading" })).toContain("Loading");
    expect(ok(reply({ entries: [], total: 0 }))).toContain("Nothing settled");
    expect(body({ kind: "error", message: "502 /api/settled" })).toContain("502 /api/settled");
    expect(ok(reply({ entries: [entry({ answer: "<img src=x onerror=alert(1)>" })] }))).not.toContain("<img");
  });

  it("asks the server with the filters in the query string", async () => {
    expect(settledQuery({ project: "acme/game", q: "  launch date ", history: true, unconfirmed: true })).toBe("project=acme%2Fgame&q=launch+date&history=1&unconfirmed=1");
    expect(settledQuery({ project: "all", q: "", history: false, unconfirmed: false })).toBe("project=all");
    const sent = stubFetch(reply());
    await getSettled({ project: "hive", q: "price", history: false, unconfirmed: true });
    expect(sent).toEqual([{ url: "/api/settled?project=hive&q=price&unconfirmed=1", method: "GET", body: undefined }]);
  });

  it("Confirm, Confirm this import, Change and Retract post the right requests", async () => {
    const sent = stubFetch();
    await confirmSettled({ ref: "acme/game:D2" });
    await confirmSettled({ batch: "import-1" });
    await changeSettled("acme/game:D1", "The first of April.");
    await retractSettled("acme/game:D1", "wrong game");
    expect(sent).toEqual([
      { url: "/api/settled/confirm", method: "POST", body: { ref: "acme/game:D2" } },
      { url: "/api/settled/confirm", method: "POST", body: { batch: "import-1" } },
      { url: "/api/settled/change", method: "POST", body: { ref: "acme/game:D1", answer: "The first of April." } },
      { url: "/api/settled/retract", method: "POST", body: { ref: "acme/game:D1", why: "wrong game" } },
    ]);
  });
});
