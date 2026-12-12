// The Overview lanes (#493): a lane per switched-in account, even empty, a switched-out account only while it holds a
// ticket, then Humans naming the member; each card shows the project, the ticket and the time since its last push.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HiveLanes } from "../src/web/App";
import type { Lane } from "../src/shared/types";

const NOW = 1_800_000_000;
const card = (number: number, extra: Partial<Lane["cards"][number]> = {}): Lane["cards"][number] => ({
  project: "pf", projectName: "Pickfight", number, title: `Ticket ${number}`, url: `https://github.com/o/pf/issues/${number}`, state: "working", lastPush: NOW - 2 * 3600, member: null, ...extra,
});
const lanes: Lane[] = [
  { kind: "account", handle: "tk", label: "TK", active: true, cards: [card(1), card(2, { state: "review blocked", lastPush: NOW - 20 })] },
  { kind: "account", handle: "sam", label: "Sam", active: true, cards: [] },
  { kind: "account", handle: "out", label: "Out", active: false, cards: [card(3, { lastPush: null })] },
  { kind: "humans", handle: null, label: "Humans", active: true, cards: [card(4, { member: "ann", lastPush: NOW - 3 * 86400 })] },
];
const html = renderToStaticMarkup(createElement(HiveLanes, { lanes, now: NOW }));

describe("Overview lanes (#493)", () => {
  it("renders a lane per entry in order, an empty one saying so, and a switched-out one marked", () => {
    const names = [...html.matchAll(/<h3>(.*?)<span/g)].map((m) => m[1]!.trim());
    expect(names).toEqual(["TK", "Sam", "Out", "Humans"]);
    expect(html).toContain("Nothing in development.");
    expect(html).toContain("switched out");
    expect(html.match(/class="hive-lane humans"/g)).toHaveLength(1);
  });

  it("shows each card's project, ticket number and title, and time since the last push", () => {
    expect(html).toContain("Pickfight");
    expect(html).toContain("#1 Ticket 1");
    expect(html).toContain("pushed 2h ago");
    expect(html).toContain("pushed just now");
    expect(html).toContain("pushed 3d ago");
    expect(html).toContain("no push yet");
  });

  it("flags a review blocked card, and names the member only in the Humans lane", () => {
    expect(html).toContain("review blocked");
    expect(html.match(/class="lane-member"/g)).toHaveLength(1);
    expect(html).toContain('<span class="lane-member">ann</span>');
  });
});
