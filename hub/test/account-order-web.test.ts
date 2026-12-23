// @vitest-environment jsdom
// Settings: a moved account shows its new place at once (#662); the Triagemaster pill waits for the real switch.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Settings } from "../src/web/App";
import { DEFAULT_MODELS, DEFAULT_ROLLOUT } from "../src/shared/core/config";
import { STUDIO_SETTINGS_DEFAULTS, type StudioState } from "../src/shared/types";

/** the hub's state as the page gets it: accounts in this order, `holder` being triagemaster of the one project */
const studio = (handles: string[], holder = "ann"): StudioState => ({
  accounts: handles.map((handle) => ({
    handle,
    displayName: handle[0].toUpperCase() + handle.slice(1),
    active: true,
    limits: { fiveHour: 90, weekly: 95, autoFile: null, maxWorkers: 3 },
    plan: "pro",
  })),
  settings: STUDIO_SETTINGS_DEFAULTS,
  hive: { id: "h", release: "v1", autoUpgrade: false, atlas: false, absentHours: 24, overloadHours: 2, rollout: DEFAULT_ROLLOUT, models: DEFAULT_MODELS, projects: [] },
  ticketMaker: [],
  triagemasters: [{ projectId: "g", name: "Proj", handle: holder }],
  stack: [],
  activity: [],
  progress: [],
});

/** the live stream, pushed by hand */
class LiveStream {
  static open: LiveStream;
  onerror: (() => void) | null = null;
  private listeners: ((e: { data: string }) => void)[] = [];
  constructor() {
    LiveStream.open = this;
  }
  addEventListener(name: string, f: (e: { data: string }) => void) {
    if (name === "state") this.listeners.push(f);
  }
  close() {}
  push(state: StudioState) {
    act(() => this.listeners.forEach((f) => f({ data: JSON.stringify(state) })));
  }
}

/** requests the hub has not answered yet */
let held: { url: string; method?: string; body: unknown; answer: (status: number, body: unknown) => void }[] = [];
let page: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", LiveStream);
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    new Promise((resolve) => {
      held.push({
        url,
        method: init.method,
        body: JSON.parse(String(init.body)),
        answer: (status, body) => resolve({ status, ok: status < 300, json: async () => body }),
      });
    }),
  );
  held = [];
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
  act(() => root.render(createElement(Settings, { login: "ann" })));
  LiveStream.open.push(studio(["ann", "bob", "cat"]));
});

afterEach(() => {
  act(() => root.unmount());
  page.remove();
  vi.unstubAllGlobals();
});

const cards = () => [...page.querySelectorAll('[data-tour="accounts"] li.acct')];
/** the list on screen: each card's rank number and name */
const shown = () => cards().map((c) => `${c.querySelector(".rank")!.textContent} ${c.querySelector(".acct-name b")!.textContent}`);
const pillOn = () => cards().filter((c) => c.textContent!.includes("Triagemaster")).map((c) => c.querySelector(".acct-name b")!.textContent);
const click = (label: string) => act(() => page.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
/** drag the card at one place and drop it on the card at another (jsdom has no DataTransfer) */
const dragAndDrop = (from: number, to: number) => {
  const data = new Map<string, string>();
  const dataTransfer = { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "" };
  const fire = (type: string, on: Element) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: dataTransfer });
    act(() => {
      on.dispatchEvent(e);
    });
  };
  fire("dragstart", cards()[from]);
  fire("drop", cards()[to]);
};
const answer = (status: number, body: unknown) => act(async () => held.shift()!.answer(status, body));

describe("Settings: moving an account (#662)", () => {
  it("shows the new order and rank numbers on an arrow click, before the hub answers", () => {
    click("Move Bob up");

    expect(shown()).toEqual(["1 Bob", "2 Ann", "3 Cat"]);
    expect(held).toMatchObject([{ url: "/api/studio/order", method: "PUT", body: { handles: ["bob", "ann", "cat"] } }]);
  });

  it("returns to the saved order and shows the error when the save fails", async () => {
    click("Move Bob up");

    await answer(500, { error: "config repo push refused" });

    expect(shown()).toEqual(["1 Ann", "2 Bob", "3 Cat"]);
    expect(page.querySelector(".banner")!.textContent).toBe("config repo push refused");
  });

  it("shows the new order at once on a drop, before the hub answers", () => {
    dragAndDrop(2, 0);

    expect(shown()).toEqual(["1 Cat", "2 Ann", "3 Bob"]);
    expect(held).toMatchObject([{ url: "/api/studio/order", method: "PUT", body: { handles: ["cat", "ann", "bob"] } }]);
  });

  it("keeps the Triagemaster pill on its holder until the hub reports the switch", async () => {
    click("Move Bob up");
    expect(pillOn()).toEqual(["Ann"]);

    await answer(200, studio(["bob", "ann", "cat"], "ann"));
    expect(pillOn()).toEqual(["Ann"]);

    LiveStream.open.push(studio(["bob", "ann", "cat"], "bob"));
    expect(pillOn()).toEqual(["Bob"]);
  });

  it("does not snap back on a live update that still has the old order", () => {
    click("Move Bob up");

    LiveStream.open.push(studio(["ann", "bob", "cat"]));

    expect(shown()).toEqual(["1 Bob", "2 Ann", "3 Cat"]);
  });

  it("puts an account added during the save last, and drops one that is gone", () => {
    click("Move Bob up");

    LiveStream.open.push(studio(["dan", "ann", "bob"]));

    expect(shown()).toEqual(["1 Bob", "2 Ann", "3 Dan"]);
  });

  it("keeps an added account last even when others are gone", () => {
    click("Move Bob up");

    LiveStream.open.push(studio(["dan", "cat"]));

    expect(shown()).toEqual(["1 Cat", "2 Dan"]);
  });

  it("ignores a second move while the first is saving", () => {
    click("Move Bob up");

    dragAndDrop(2, 0);

    expect(shown()).toEqual(["1 Bob", "2 Ann", "3 Cat"]);
    expect(held).toHaveLength(1);
  });

  it("goes to sign-in when the save finds the session gone", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    click("Move Bob up");

    await answer(401, {});

    expect(reload).toHaveBeenCalled();
    expect(shown()).toEqual(["1 Ann", "2 Bob", "3 Cat"]);
  });

  it("follows the hub again once the save succeeds", async () => {
    click("Move Bob up");

    await answer(200, studio(["bob", "ann", "cat"]));
    expect(shown()).toEqual(["1 Bob", "2 Ann", "3 Cat"]);

    LiveStream.open.push(studio(["cat", "bob", "ann"]));
    expect(shown()).toEqual(["1 Cat", "2 Bob", "3 Ann"]);
  });
});
