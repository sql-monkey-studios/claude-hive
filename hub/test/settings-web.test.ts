import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Settings } from "../src/web/App";
import { STUDIO_SETTINGS_DEFAULTS } from "../src/shared/types";

// #92: the hub's Hive settings looked read-only to a studio member (only the old single owner could edit; the triagemaster order was open to everyone)
const render = (editable: boolean) =>
  renderToStaticMarkup(createElement(Settings, { settings: STUDIO_SETTINGS_DEFAULTS, editable, busy: false, disabled: false, onSave: () => {} }));

describe("Hive settings (web)", () => {
  it("shows an editable number input per setting, and Save, to a member who may edit", () => {
    const html = render(true);
    expect(html.match(/<input type="number"/g)).toHaveLength(4);
    for (const label of ["Reset-day spend, hours", "Offline after, hours", "Ready tickets, minimum", "Daily digest, hour, ET (0-23)"]) expect(html).toContain(`aria-label="${label}"`);
    expect(html).not.toMatch(/<input[^>]*(readonly|disabled)/);
    expect(html).toContain('type="submit"');
    expect(html).not.toContain("chat");
  });

  it("shows plain values and no Save to someone who may not", () => {
    const html = render(false);
    expect(html).not.toContain("<input");
    expect(html).not.toContain('type="submit"');
  });
});
