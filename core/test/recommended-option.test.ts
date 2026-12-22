// Which option a decision block's recommendation names (#600): the site and the terminal mark that one.
import { describe, expect, it } from "vitest";
import { recommendedOption } from "../src/shared/decisions.js";

describe("recommendedOption", () => {
  it("names the option the recommendation opens with, whatever the case and spacing", () => {
    expect(recommendedOption(["Keep it", "Move it to Friday"], "move it  to Friday. Nobody plays on Monday.")).toBe(1);
    expect(recommendedOption(["Fix it", "Leave it"], "Fix it: it is a small change.")).toBe(0);
    expect(recommendedOption(["Keep it.", "Drop it."], "Drop it")).toBe(1);
    expect(recommendedOption(["Keep it", "Drop it"], "Keep it \u2014 it works")).toBe(0);
  });

  it("reads an option's words before its colon, and prefers the option that fits longest", () => {
    expect(recommendedOption(["Yes: a member runs the checks", "Not now: stay on Chromium"], "Not now. It is already shipped.")).toBe(1);
    expect(recommendedOption(["Approve", "Approve: with changes"], "Approve: with changes. The price is wrong.")).toBe(1);
  });

  it("names none for a condition, different words, a tie or no options", () => {
    expect(recommendedOption(["Yes: run it", "Not now: wait"], "Not now unless a call is planned.")).toBeNull();
    expect(recommendedOption(["Approve", "Not yet"], "Approve with a new price.")).toBeNull();
    expect(recommendedOption(["Approve this text as written", "Not yet"], "Approve this text, and have it read first.")).toBeNull();
    expect(recommendedOption(["Yes: now", "Yes: later"], "Yes. It is ready.")).toBeNull();
    expect(recommendedOption(["Keep", "Keepsake"], "Keeps going")).toBeNull();
    expect(recommendedOption(["", ":"], "Go.")).toBeNull();
    expect(recommendedOption([], "Go.")).toBeNull();
  });
});
