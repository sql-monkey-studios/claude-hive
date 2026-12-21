import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DECISION_MARK, newestDecision, parseDecisionBlock } from "../src/server/decision-block.js";

const TEMPLATE = [
  "<!-- hive-decision -->",
  "**Question:** Which port should the dev server use?",
  "**Context:**",
  "Port 8080 is taken on the CI box.",
  "The web proxy expects 8080.",
  "**Options:**",
  "- Keep 8080 and move the CI service",
  "- Move the dev server to 3000",
  "**Recommended:** Move the dev server to 3000: it is a one-line change.",
].join("\n");

describe("parseDecisionBlock", () => {
  it("reads the question, context, options and recommendation of the hand-off template", () => {
    expect(parseDecisionBlock(TEMPLATE)).toEqual({
      question: "Which port should the dev server use?",
      context: "Port 8080 is taken on the CI box.\nThe web proxy expects 8080.",
      options: ["Keep 8080 and move the CI service", "Move the dev server to 3000"],
      recommended: "Move the dev server to 3000: it is a one-line change.",
    });
  });

  it("takes options and context as optional; a block with no options is an open question", () => {
    expect(parseDecisionBlock(`${DECISION_MARK}\n**Question:** What colour?\n**Recommended:** Teal, it matches the logo.`)).toEqual({
      question: "What colour?",
      context: "",
      options: [],
      recommended: "Teal, it matches the logo.",
    });
  });

  it("needs a question and a recommendation: an incomplete block is no block", () => {
    expect(parseDecisionBlock(`${DECISION_MARK}\n**Question:** Which port?\n**Options:**\n- a\n- b`)).toBeNull();
    expect(parseDecisionBlock(`${DECISION_MARK}\n**Recommended:** a`)).toBeNull();
    expect(parseDecisionBlock(`${DECISION_MARK}\n**Question:**\n**Recommended:** a`)).toBeNull();
  });

  it("is no block without the marker, even with the section labels", () => {
    expect(parseDecisionBlock("**Question:** Which port?\n**Recommended:** 3000")).toBeNull();
    expect(parseDecisionBlock("")).toBeNull();
  });

  it("reads the newest marker in a text and ignores what comes before it", () => {
    const text = `${TEMPLATE}\n\nold chatter\n${DECISION_MARK}\n**Question:** Which port now?\n**Recommended:** 8080.`;
    expect(parseDecisionBlock(text)?.question).toBe("Which port now?");
    expect(parseDecisionBlock(text)?.options).toEqual([]);
  });

  it("joins a wrapped option or question onto its line and reads CRLF text", () => {
    const text = `${DECISION_MARK}\r\n**Question:** Which port should the\r\ndev server use?\r\n**Options:**\r\n* Keep 8080 and move the\r\n  CI service\r\n* Move to 3000\r\n**Recommended:** 3000.`;
    expect(parseDecisionBlock(text)).toMatchObject({
      question: "Which port should the dev server use?",
      options: ["Keep 8080 and move the CI service", "Move to 3000"],
      recommended: "3000.",
    });
  });

  it("keeps any text as text: markup stays in the strings, for the panel to show as text", () => {
    const b = parseDecisionBlock(`${DECISION_MARK}\n**Question:** <img src=x onerror=alert(1)>?\n**Recommended:** <b>yes</b>`);
    expect(b?.question).toBe("<img src=x onerror=alert(1)>?");
    expect(b?.recommended).toBe("<b>yes</b>");
  });
});

describe("the hand-off template in the hive rules", () => {
  it("is a block the hub reads (core/plugin/rules/hive.md, section 2 item 9)", () => {
    const rules = readFileSync(new URL("../../core/plugin/rules/hive.md", import.meta.url), "utf8").replace(/^ {3}/gm, "");
    const m = /```\n(<!-- hive-decision -->[\s\S]*?)\n```/.exec(rules);
    expect(m).not.toBeNull();
    expect(parseDecisionBlock(m![1]!)).toMatchObject({ options: ["<option>", "<option>"] });
  });
});

describe("newestDecision", () => {
  const members = new Set(["tk", "sam"]);
  const src = (text: string, by: string | null = "tk", at: number | null = 100) => ({ text, by, at });

  it("takes the newest member's marker: a comment after the body wins", () => {
    const body = src(TEMPLATE, "tk", 10);
    const later = src(`${DECISION_MARK}\n**Question:** Which port now?\n**Recommended:** 8080.`, "sam", 20);
    expect(newestDecision([body, later], members)).toEqual({ block: expect.objectContaining({ question: "Which port now?" }), at: 20 });
  });

  it("gives no block when the newest marker is incomplete: the older block is not shown in its place", () => {
    const body = src(TEMPLATE, "tk", 10);
    const broken = src(`${DECISION_MARK}\n**Question:** Which port now?`, "tk", 20);
    expect(newestDecision([body, broken], members)).toEqual({ block: null, at: 20 });
  });

  it("ignores a marker written by anyone who is not a member", () => {
    const body = src("No marker here.", "tk", 10);
    const stranger = src(TEMPLATE, "mallory", 20);
    expect(newestDecision([body, stranger], members)).toEqual({ block: null, at: null });
    expect(newestDecision([src(TEMPLATE, "tk", 10), stranger], members).block?.question).toBe("Which port should the dev server use?");
  });

  it("matches logins without regard to case and ignores a source with no author", () => {
    expect(newestDecision([src(TEMPLATE, "TK", 5)], members).block).not.toBeNull();
    expect(newestDecision([src(TEMPLATE, null, 5)], members).block).toBeNull();
  });

  it("is no block and no time when no source has a marker", () => {
    expect(newestDecision([src("just a ticket", "tk", 5), src("a comment", "tk", 6)], members)).toEqual({ block: null, at: null });
    expect(newestDecision([], members)).toEqual({ block: null, at: null });
  });
});

describe("parseDecisionBlock: numbered options and fences", () => {
  it("reads 1. and 2) bullets as separate options and stops at a code fence", () => {
    const text = ["<!-- hive-decision -->", "**Question:** Which?", "**Options:**", "1. Option A", "2) Option B", "**Recommended:** Option A", "```", "signature: not part of it", "```"].join("\n");
    expect(parseDecisionBlock(text)).toMatchObject({ options: ["Option A", "Option B"], recommended: "Option A" });
  });
});

describe("newestDecision: an answered block (#573)", () => {
  const members = new Set(["tk", "sam", "hub-login"]);
  const src = (text: string, by: string | null, at: number) => ({ text, by, at });
  const asked = src(TEMPLATE, "tk", 10);
  const answer = src("Decision (via site, sam): Keep 8080 and move the CI service", "Hub-Login", 20);

  it("is not open again once the hub has posted the site answer after it", () => {
    for (const reply of [answer, src("Decision (via site, sam):\n\n> one\n> two", "hub-login", 20), src("**Declined** by @sam.", "hub-login", 20)])
      expect(newestDecision([asked, reply], members, "hub-login")).toEqual({ block: null, at: null, answered: true });
  });

  it("shows a newer block asked after the answer", () => {
    const followUp = src(`${DECISION_MARK}\n**Question:** Which port now?\n**Recommended:** 8080.`, "tk", 30);
    expect(newestDecision([asked, answer, followUp], members, "hub-login").block?.question).toBe("Which port now?");
  });

  it("counts an answer only from the hub's login: nobody else can hide a question", () => {
    for (const by of ["sam", "mallory", null])
      expect(newestDecision([asked, src(answer.text, by, 20)], members, "hub-login").block).not.toBeNull();
    expect(newestDecision([asked, answer], members).block).not.toBeNull();
  });

  it("is not answered by an ordinary comment or a ticket approval from the hub", () => {
    for (const text of ["Verified live.", "**Approved** by @sam.", "> Decision (via site, sam): quoted"])
      expect(newestDecision([asked, src(text, "hub-login", 20)], members, "hub-login").block).not.toBeNull();
  });
});
