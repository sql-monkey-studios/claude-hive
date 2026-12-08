// The site's Models section (#428): one select per job, the default beside it, members-only editing.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HiveModels } from "../src/web/App";
import { DEFAULT_MODELS, type ModelJob } from "../src/shared/core/config";

const render = (models: Record<ModelJob, string>, editable = true) => renderToStaticMarkup(createElement(HiveModels, { models, editable, disabled: false, onSave: () => {} }));

describe("Models section (web)", () => {
  it("shows one select per job, each with its default", () => {
    const html = render({ ...DEFAULT_MODELS });
    // the apostrophe in What's new comes out HTML-escaped
    for (const label of ["Dev pass model", "Review pass model", "Review, risky PR model", "Triagemaster pass model", "Messages only model", "Site chat model", "What&#x27;s new summary model"]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).toContain("default sonnet");
    expect(html).toContain("default opus");
    expect(html).toContain("default haiku");
    expect(html.match(/<select/g)).toHaveLength(7);
  });

  it("names a full claude-* id the file holds, so the select still shows it", () => {
    const html = render({ ...DEFAULT_MODELS, devPass: "claude-opus-4-1" });
    expect(html).toContain('value="claude-opus-4-1"');
    expect(html).toContain("claude-opus-4-1</option>");
  });

  it("disables every select for a viewer who is not a member", () => {
    expect(render({ ...DEFAULT_MODELS }, false).match(/disabled=""/g)).toHaveLength(7);
    expect(render({ ...DEFAULT_MODELS }, true)).not.toContain('disabled=""');
  });
});
