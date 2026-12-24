// An overloaded machine is a status on its account's card (#605): a pill, and why in the small print.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AccountCard } from "../src/web/App";

const NOW = 1_800_000_000;
const noop = () => {};
export const cardHtml = (overloaded: string | null, workflowFix: string | null = null) => {
  const card = { handle: "sam", displayName: "Sam", role: "dev" as const, lastSeen: NOW - 30, online: true, active: true, usage: null, machines: ["m2"], overloaded, workflowFix };
  const a = { handle: "sam", displayName: "Sam", active: true, limits: { fiveHour: 90, weekly: 95, autoFile: null, maxWorkers: 3 }, plan: "pro" as const, card };
  return renderToStaticMarkup(
    createElement(AccountCard, { a, rank: 1, now: NOW, tmGames: null, locked: false, busy: { toggle: false, limits: false }, canEdit: false, onToggle: noop, onSave: noop, drag: { draggable: false, onDragStart: noop, onDragOver: noop, onDrop: noop } }),
  );
};

describe("AccountCard: an overloaded machine (#605)", () => {
  it("shows the pill and why, and neither when the machine is fine", () => {
    expect(cardHtml("hot, slowed to 73%")).toContain(">Overloaded</span>");
    expect(cardHtml("hot, slowed to 73%")).toContain("overloaded: hot, slowed to 73%");
    expect(cardHtml(null).toLowerCase()).not.toContain("overloaded");
  });
});

describe("AccountCard: an account without the workflow scope (#689)", () => {
  it("shows the chip with what it means and the fix, and neither when the scope is not known to be missing", () => {
    const html = cardHtml(null, "on that account's machine, run `gh auth refresh -h github.com -s workflow`");
    expect(html).toContain(">No workflow scope</span>");
    expect(html).toContain('title="It is given no tickets that change GitHub workflows"');
    expect(html).toContain("<code>gh auth refresh -h github.com -s workflow</code>");
    expect(cardHtml(null).toLowerCase()).not.toContain("workflow");
  });
});
