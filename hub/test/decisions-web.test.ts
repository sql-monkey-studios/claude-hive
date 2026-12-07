import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DecisionList } from "../src/web/App";
import type { DecisionItem } from "../src/shared/types";

const item = (over: Partial<DecisionItem>): DecisionItem => ({
  kind: "question", number: 1, title: "T", url: "https://github.com/o/r/issues/1", author: "bot", channel: null, quote: "Which port?", discordId: null, labels: [], ...over,
});
const render = (items: DecisionItem[]) => renderToStaticMarkup(createElement(DecisionList, { project: "derelict", items }));

describe("Decisions panel (web)", () => {
  it("groups questions and Discord suggestions, each with its ticket link and answer buttons", () => {
    const html = render([item({ number: 7 }), item({ kind: "suggestion", number: 8, author: "sam_p", channel: "bugs", quote: "Floor gap" })]);
    expect(html).toContain("Waiting on a human");
    expect(html).toContain("From Discord");
    expect(html).toContain("✓ Answer");
    expect(html).toContain("✓ Approve");
    expect(html).toContain("in #bugs");
    expect(html).toContain("#7");
    expect(html).toContain("#8");
  });

  it("shows four and offers the rest", () => {
    const html = render([1, 2, 3, 4, 5, 6].map((n) => item({ number: n })));
    expect(html).toContain("Show all 6");
    expect(html).not.toContain("#5");
  });
});
