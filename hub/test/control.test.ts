import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { ControlError, Controls, CONTROL_TTL_S, isControl } from "../src/server/control.js";
import type { ChatMessage, HubToHost } from "../src/shared/types.js";

let online: Set<string>;
let sent: { to: string; msg: HubToHost }[];
let chat: Map<string, ChatMessage>;
let changed: string[];
let applied: { id: string; state: unknown }[];
let t: number;
let c: Controls;

const project = {
  name: "Derelict",
  repo: "o/derelict",
  accounts: [
    { handle: "tk", displayName: "TK", role: "triagemaster" },
    { handle: "sam", displayName: "Sam", role: "dev" },
  ],
};

beforeEach(() => {
  online = new Set();
  sent = [];
  chat = new Map();
  changed = [];
  applied = [];
  t = 1_800_000_000_000;
  let n = 0;
  c = new Controls({
    db: new Database(":memory:"),
    send: (to, msg) => {
      if (!online.has(to)) return false;
      sent.push({ to, msg });
      return true;
    },
    post: (f) => {
      const m = { ...f, id: `m${++n}`, time: 0 };
      chat.set(m.id, m);
      return m;
    },
    revise: (id, text) => chat.set(id, { ...chat.get(id)!, text }),
    project: (id) => (id === "derelict" ? project : null),
    changed: (id) => changed.push(id),
    onApplied: (ctl, state) => applied.push({ id: ctl.id, state }),
    now: () => t,
  });
});

const lastChat = () => [...chat.values()].at(-1)!.text;

describe("controls", () => {
  it("only lets the allowlisted verbs through", () => {
    expect(isControl("ticketmaker", "off")).toBe(true);
    expect(isControl("ticketmaker", "rm -rf")).toBe(false);
    expect(isControl("mode", "MT")).toBe(false); // AT/MT is gone: the studio's in/out switch replaced it
    expect(isControl("shell", "on")).toBe(false);
    expect(() => c.request("tk", "derelict", "ticketmaker", "XX")).toThrow(ControlError);
    expect(() => c.request("tk", "nope", "ticketmaker", "on")).toThrow(/no such project/);
    expect(sent).toEqual([]);
  });

  it("sends the ticket-maker to the triagemaster's machine and announces each step in one chat line", () => {
    online.add("tk");
    const ctl = c.request("sam", "derelict", "ticketmaker", "off");
    expect(ctl).toMatchObject({ target: "tk", status: "sent", by: "sam" });
    expect(sent).toEqual([{ to: "tk", msg: { type: "control", id: ctl.id, repo: "o/derelict", action: "ticketmaker", value: "off" } }]);
    expect(lastChat()).toBe("sam turned the ticket-maker off on Derelict. Sent to TK's machine.");
    c.result("sam", { id: ctl.id, ok: true }); // the wrong machine is ignored
    expect(c.forProject("derelict")[0].status).toBe("sent");
    c.result("tk", { id: ctl.id, ok: true, state: { mode: "AT", ticketmaker: "off" } });
    expect(c.forProject("derelict")[0].status).toBe("done");
    expect(chat.size).toBe(1);
    expect(lastChat()).toBe("sam turned the ticket-maker off on Derelict. Done on TK's machine.");
    expect(applied).toEqual([{ id: ctl.id, state: { ticketmaker: "off" } }]);
    expect(changed).toContain("derelict");
  });

  it("queues for an offline machine, delivers on hello, and reports a failure", () => {
    const ctl = c.request("sam", "derelict", "ticketmaker", "on");
    expect(ctl).toMatchObject({ target: "tk", status: "queued" });
    expect(lastChat()).toBe("sam turned the ticket-maker on on Derelict. Waiting for TK's machine to come online.");
    online.add("tk");
    c.online("TK");
    expect(sent.map((s) => s.msg)).toEqual([{ type: "control", id: ctl.id, repo: "o/derelict", action: "ticketmaker", value: "on" }]);
    c.result("tk", { id: ctl.id, ok: false, error: "no o/derelict checkout on this machine" });
    expect(lastChat()).toBe("sam turned the ticket-maker on on Derelict. It failed on TK's machine: no o/derelict checkout on this machine.");
  });

  it("a newer press replaces one still waiting, and old presses expire", () => {
    const a = c.request("sam", "derelict", "ticketmaker", "off");
    const b = c.request("sam", "derelict", "ticketmaker", "on");
    expect(c.forProject("derelict").map((x) => [x.id, x.status])).toEqual([
      [a.id, "replaced"],
      [b.id, "queued"],
    ]);
    expect(chat.get("m1")!.text).toMatch(/Replaced by a newer press\.$/);
    t += (CONTROL_TTL_S + 1) * 1000;
    c.expire();
    expect(chat.get("m2")!.text).toMatch(/Dropped: TK's machine did not come online within a day\.$/);
    // finished presses leave the project state after ten minutes
    t += 601_000;
    expect(c.forProject("derelict")).toEqual([]);
  });
});
