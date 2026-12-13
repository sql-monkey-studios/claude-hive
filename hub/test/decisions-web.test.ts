import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DecisionList, sendOptimistic, waitingFor } from "../src/web/App";
import type { DecisionBlock, DecisionItem } from "../src/shared/types";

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
