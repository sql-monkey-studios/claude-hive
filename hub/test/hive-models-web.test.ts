// The site's Models section (#428, effort per job): a model and an effort select per job, the defaults and a one-line
// description under each row, members-only editing.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HiveModels } from "../src/web/App";
import { DEFAULT_MODELS, type HiveModels as Models } from "../src/shared/core/config";

const render = (models: Models, editable = true) => renderToStaticMarkup(createElement(HiveModels, { models, editable, disabled: false, onSave: () => {} }));

describe("Models section (web)", () => {
  it("shows a model select and an effort select per job, each row with its default and a description", () => {
    const html = render({ ...DEFAULT_MODELS });
    for (const label of ["Dev pass", "Review pass", "Review, risky PR", "Triagemaster pass", "Messages only", "Site chat", "What's new summary"]) {
      // the apostrophe in What's new comes out HTML-escaped
      const esc = label.replace("'", "&#x27;");
      expect(html).toContain(`aria-label="${esc} model"`);
      expect(html).toContain(`aria-label="${esc} effort"`);
    }
    expect(html.match(/<select/g)).toHaveLength(14);
    expect(html).toContain("default sonnet, high");
    expect(html).toContain("default haiku, medium");
    expect(html).toContain("default opus, high");
    expect(html).toContain("default sonnet, high");
    expect(html).toContain("default haiku, low");
    expect(html).toContain("Works its assigned ticket: plans, starts workers, opens the PR.");
    expect(html).toContain("Coordinator: assigns tickets, spots stalls, files tickets from epics, writes decision items.");
    expect(html).toContain("Writes the site&#x27;s What&#x27;s new paragraph.");
  });

  it("shows the effort the hive chose, and names a full claude-* id the file holds", () => {
    const html = render({ ...DEFAULT_MODELS, devPass: { model: "claude-opus-4-1", effort: "max" } });
    expect(html).toContain('value="claude-opus-4-1"');
    expect(html).toContain("claude-opus-4-1</option>");
    expect(html).toMatch(/aria-label="Dev pass effort"[^>]*>.*<option value="max" selected="">max<\/option>/);
  });

  it("disables every select for a viewer who is not a member", () => {
    expect(render({ ...DEFAULT_MODELS }, false).match(/disabled=""/g)).toHaveLength(14);
    expect(render({ ...DEFAULT_MODELS }, true)).not.toContain('disabled=""');
  });
});
