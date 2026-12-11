// An account's stops, workers and plan (#478): members get the form at all times, with no Edit or Cancel button;
// everyone else gets the read-only summary line.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Limits } from "../src/web/App";

const limits = { fiveHour: 90, weekly: 95, maxWorkers: 3 };
const render = (editable: boolean) =>
  renderToStaticMarkup(createElement(Limits, { handle: "sam", limits, plan: "max5x", running: 2, editable, busy: false, disabled: false, onSave: () => {} }));

describe("Account limits form (#478)", () => {
  it("members see the form straight away, with the current values and a Save that waits for a change", () => {
    const html = render(true);
    expect(html).toContain("<form");
    expect(html).toContain('value="90"');
    expect(html).toContain('value="95"');
    expect(html).toContain('value="3"');
    expect(html).toContain("Max workers");
    expect(html).toContain("Plan");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save<\/button>/);
  });

  it("has no Edit or Cancel button and drops the summary line for members", () => {
    const html = render(true);
    expect(html).not.toContain(">Edit<");
    expect(html).not.toContain("Cancel");
    expect(html).not.toContain("Stops at 5h");
  });

  it("everyone else sees the summary line and no form", () => {
    const html = render(false);
    expect(html).toContain("Stops at 5h 90%");
    expect(html).toContain("2 running");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<input");
    expect(html).not.toContain(">Edit<");
  });
});
