// Which option a decision block's recommendation names (#600): the site and the terminal mark that one.
import { describe, expect, it } from "vitest";
import { recommendedOption } from "../src/shared/decisions.js";

describe("recommendedOption", () => {
  it("names the option whose whole text the recommendation is, alone or before a full stop, whatever the case and spacing", () => {
    expect(recommendedOption(["Keep it", "Move it to Friday"], "move it  to Friday. Nobody plays on Monday.")).toBe(1);
    expect(recommendedOption(["Keep it.", "Drop it."], "Drop it")).toBe(1);
    expect(recommendedOption(["Keep it", "Drop it"], "Keep it.")).toBe(0);
    expect(recommendedOption(["Approve", "Approve. Then ship"], "Approve. Then ship. It is ready.")).toBe(1);
    expect(recommendedOption(["Yes: run it", "No"], "Yes: run it. It is safe.")).toBe(0);
  });

  it.each([
    [["Yes: delete all the data", "No: keep it"], "Yes: but only the test data."],
    [["Yes: delete all the data", "No: keep it"], "Yes. But only the test data."],
    [["Cap uploads at 1", "Cap uploads at 5"], "Cap uploads at 1.5 MB."],
    [["Approve", "Not yet"], "Approve (after the price is changed)."],
    [["Approve", "Not yet"], "Approve - after the price is changed."],
    [["Approve", "Not yet"], "Approve: once the price is changed."],
    [["Approve", "Not yet"], "Approve, with a new price."],
    [["Yes: run it", "Not now"], "Not now unless a call is planned."],
    [["Approve this text as written", "Not yet"], "Approve this text, and have it read first."],
    [["Keep", "Drop"], "Keeps going"],
    [["Go", "Go"], "Go."],
    [["", ":"], "Go."],
    [[], "Go."],
  ])("names none: %j with %j", (options, recommended) => {
    expect(recommendedOption(options, recommended)).toBeNull();
  });
});
