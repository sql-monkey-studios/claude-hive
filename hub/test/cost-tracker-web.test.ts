// The cost tracker address on the page (#607): members set it under Hive settings; Overview links to it in a new tab
// only when it is set.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CostTrackerLink, HiveRelease } from "../src/web/App";
import { DEFAULT_MODELS, DEFAULT_ROLLOUT } from "../src/shared/core/config";
import type { StudioState } from "../src/shared/types";

const URL_ = "https://example.com/cost-tracker";
const hive: NonNullable<StudioState["hive"]> = { id: "acme/acme-hive", release: "v2.0.0", autoUpgrade: false, atlas: false, absentHours: 16, rollout: DEFAULT_ROLLOUT, models: DEFAULT_MODELS, projects: [] };
const settings = (costTrackerUrl?: string) =>
  renderToStaticMarkup(createElement(HiveRelease, { hive: { ...hive, costTrackerUrl }, editable: true, busy: false, disabled: false, onSave: () => {} }));

describe("cost tracker address (web, #607)", () => {
  it("Settings has a box for it with a Save that waits for a change", () => {
    const empty = settings();
    expect(empty).toContain("Cost tracker address");
    expect(empty).toMatch(/<input[^>]*aria-label="Cost tracker address"[^>]*value=""\/><button[^>]*disabled=""[^>]*>Save<\/button>/);
    expect(settings(URL_)).toMatch(new RegExp(`<input[^>]*aria-label="Cost tracker address"[^>]*value="${URL_}"/>`));
  });

  it("links to it in a new tab when set, and shows nothing when not", () => {
    expect(renderToStaticMarkup(createElement(CostTrackerLink, { url: URL_ }))).toMatch(
      new RegExp(`<a[^>]*href="${URL_}" target="_blank" rel="noopener noreferrer">Cost tracker</a>`),
    );
    for (const url of [undefined, ""]) expect(renderToStaticMarkup(createElement(CostTrackerLink, { url }))).toBe("");
  });
});
