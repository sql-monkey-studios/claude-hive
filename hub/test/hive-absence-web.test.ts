// The site's hive settings show the absence threshold (#458): editable by members, a plain line for everyone else.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HiveRelease } from "../src/web/App";
import { DEFAULT_MODELS } from "../src/shared/core/config";

const hive = { id: "acme/acme-hive", release: "v2.0.0", autoUpgrade: true, absentHours: 16, models: { ...DEFAULT_MODELS }, projects: [] };
const render = (editable: boolean) => renderToStaticMarkup(createElement(HiveRelease, { hive, editable, busy: false, disabled: false, onSave: () => {} }));

describe("Hive settings: absent after N hours (#458)", () => {
  it("members get a number field with the current hours, its limits and the default in the tooltip", () => {
    const html = render(true);
    expect(html).toContain("Absent after (hours)");
    expect(html).toContain('value="16"');
    expect(html).toContain('max="168"');
    expect(html).toContain("Default 16 h");
    expect(html).toContain("title=\"An account with no machine report for this long counts as absent");
  });

  it("everyone else sees the hours, with no field", () => {
    const html = render(false);
    expect(html).toContain("absent after");
    expect(html).toContain("<b>16</b>");
    expect(html).not.toContain("<input");
  });
});
