// The site's hive settings show the absence threshold (#458): editable by members, a plain line for everyone else.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HiveRelease } from "../src/web/App";
import { DEFAULT_MODELS, DEFAULT_ROLLOUT } from "../src/shared/core/config";

const hive = { id: "acme/acme-hive", release: "v2.0.0", autoUpgrade: true, atlas: false, absentHours: 16, rollout: DEFAULT_ROLLOUT, models: { ...DEFAULT_MODELS }, projects: [] };
const render = (editable: boolean) => renderToStaticMarkup(createElement(HiveRelease, { hive, editable, busy: false, disabled: false, onSave: () => {} }));

describe("Hive settings: absent after N hours (#458)", () => {
  it("members get a number field with the current hours, its limits and the default in the hint", () => {
    const html = render(true);
    expect(html).toContain("Absent after (hours)");
    expect(html).toContain('value="16"');
    expect(html).toContain('max="168"');
    expect(html).toContain("Default 16 h");
    expect(html).toContain("hands its tickets to the others");
  });

  it("everyone else sees the hours, with no field", () => {
    const html = render(false);
    expect(html).toContain("absent after");
    expect(html).toContain("<b>16</b>");
    expect(html).not.toContain("<input");
  });
});

describe("Hive settings: an overloaded machine is a fire after N hours (#605)", () => {
  it("members get a number field with the current hours, everyone else reads them", () => {
    const show = (editable: boolean) => renderToStaticMarkup(createElement(HiveRelease, { hive: { ...hive, overloadHours: 7 }, editable, busy: false, disabled: false, onSave: () => {} }));
    expect(show(true)).toMatch(/max="48"[^>]*value="7"|value="7"[^>]*max="48"/);
    expect(show(true)).toContain("Default 4 h");
    expect(show(false)).toContain("overload is a fire after <b>7</b> h");
  });
});

describe("Hive settings: build with Atlas (#550)", () => {
  it("members get a switch, off by default, explaining that Atlas comes through Jahnel Group", () => {
    const html = render(true);
    expect(html).toContain('aria-label="Build with Atlas"');
    expect(html).not.toMatch(/aria-label="Build with Atlas" checked=""/);
    expect(html).toContain("through Jahnel Group");
    expect(html).toContain("plain Claude Code");
    const on = renderToStaticMarkup(createElement(HiveRelease, { hive: { ...hive, atlas: true }, editable: true, busy: false, disabled: false, onSave: () => {} }));
    expect(on).toMatch(/aria-label="Build with Atlas" checked=""/);
  });

  it("everyone else reads which way the hive builds", () => {
    expect(render(false)).toContain("builds with plain Claude Code");
    expect(renderToStaticMarkup(createElement(HiveRelease, { hive: { ...hive, atlas: true }, editable: false, busy: false, disabled: false, onSave: () => {} }))).toContain("builds with Atlas");
  });
});

describe("Hive settings: automatic releases (#593)", () => {
  const trial = { release: "v2.0.1", on: "ann", running: true, silent: false, stopped: null };
  const show = (h: object, editable = true) => renderToStaticMarkup(createElement(HiveRelease, { hive: { ...hive, ...h }, editable, busy: false, disabled: false, onSave: () => {} }));
  it("shows the rollout numbers only while auto-upgrade is on", () => {
    expect(show({})).toContain("Release at most every (hours)");
    expect(show({})).toContain("First machine healthy for (minutes)");
    expect(show({ autoUpgrade: false })).not.toContain("Release at most every");
  });
  it("says whose machine is trying a release, and why one stopped", () => {
    expect(show({ trial })).toContain("ann&#x27;s machine is trying v2.0.1");
    expect(show({ trial: { ...trial, stopped: "D06 failed" } }, false)).toContain("v2.0.1 stopped: D06 failed. The other machines stay on v2.0.0.");
  });
});
