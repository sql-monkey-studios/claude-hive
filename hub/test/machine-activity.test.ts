// What the machines are doing, as the hub reads it (#423): the hub scrubs it again before it stores it, the site's account
// rows show each account's session ("now"), and the chat's ask carries every machine of the site's hive, cut to a budget.
import { describe, expect, it } from "vitest";
import { CHAT_MACHINES_MAX, accountNow, chatMachines, scrubActivity, type MachineActivityRow } from "../src/server/hives/machine-activity.js";
import type { ChildActivity, MachineActivity } from "../src/shared/core/protocol.js";
import { siteAccounts, type SiteSnapshot } from "../src/server/sitehive.js";

const HIVE = "acme/acme-hive";
const NOW = 1_800_000_000_000;

const session = (over: Partial<ChildActivity> = {}): ChildActivity => ({
  id: `session:${HIVE}:tk`, kind: "session", hive: HIVE, account: "tk", project: null, running: true, startedAt: NOW - 60_000,
  why: "assigned ticket acme/game#3", idle: null, ref: "acme/game#3", branch: "feat/3-x", steps: ["said: on it", "tool Bash: gh pr view 9"], ...over,
});
const activity = (over: Partial<MachineActivity> = {}): MachineActivity => ({ at: NOW, children: [session()], logs: [{ name: "daemon.log", text: "tick ok" }], inbox: [], ...over });
const row = (machineId: string, a: MachineActivity = activity(), reportedAt = NOW): MachineActivityRow => ({ machineId, reportedAt, activity: a });

describe("scrubActivity", () => {
  it("scrubs every text again: steps, why, branch, logs and inbox", () => {
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const a = scrubActivity(
      activity({
        children: [session({ why: `assigned ticket acme/game#3 ${secret}`, steps: [`tool Bash: curl -H "Authorization: Bearer ${secret}"`] })],
        logs: [{ name: "merger.log", text: `password=hunter2hunter2 ${secret}` }],
        inbox: [{ hive: HIVE, id: "a-1", kind: "INFO", from: "tk", to: null, ref: null, text: `key ${secret}`, at: NOW }],
      }),
    );
    expect(JSON.stringify(a)).not.toContain(secret);
    expect(JSON.stringify(a)).not.toContain("hunter2hunter2");
    expect(a.children[0]!.why).toContain("[redacted]");
    expect(a.children[0]!.steps[0]).toContain("[redacted]");
    expect(a.logs[0]!.text).toContain("[redacted]");
    expect(a.inbox[0]!.text).toContain("[redacted]");
  });

  it("leaves ordinary text alone", () => {
    expect(scrubActivity(activity())).toEqual(activity());
  });
});

describe("accountNow: an account's session on the site", () => {
  const fresh = (machineId: string, a: MachineActivity = activity()) => ({ machineId, fresh: true, reportedAt: NOW, activity: a });

  it("shows the reason its pass started, its ticket, branch, start and latest step", () => {
    const now = accountNow(HIVE, "tk", [fresh("m1")]);
    expect(now).toEqual({
      machine: "m1", running: true, why: "assigned ticket acme/game#3", idle: null, ref: "acme/game#3", branch: "feat/3-x",
      since: Math.floor((NOW - 60_000) / 1000), latest: "tool Bash: gh pr view 9", steps: ["said: on it", "tool Bash: gh pr view 9"], at: Math.floor(NOW / 1000),
    });
  });

  it("matches the account by login, whatever its case", () => {
    expect(accountNow(HIVE, "TK", [fresh("m1")])?.machine).toBe("m1");
    expect(accountNow(HIVE, "sam", [fresh("m1")])).toBeNull();
  });

  it("says why an account between passes is idle", () => {
    const idle = accountNow(HIVE, "tk", [fresh("m1", activity({ children: [session({ why: null, idle: "idle: nothing to triage", ref: null, branch: null, startedAt: null, steps: [] })] }))]);
    expect(idle).toMatchObject({ why: null, idle: "idle: nothing to triage", latest: null, since: null, steps: [] });
  });

  it("uses a machine the hub hears from, not a silent one", () => {
    expect(accountNow(HIVE, "tk", [{ ...fresh("m1"), fresh: false }])).toBeNull();
  });

  it("prefers a pass under way, then a running session, over one that stopped or is idle", () => {
    const idle = session({ why: null, idle: "idle", steps: [] });
    const stopped = session({ running: false });
    const a = accountNow(HIVE, "tk", [fresh("m1", activity({ children: [idle] })), fresh("m2", activity({ children: [stopped] })), fresh("m3")]);
    expect(a?.machine).toBe("m3");
  });

  it("ignores another hive's session and a merger", () => {
    expect(accountNow(HIVE, "tk", [fresh("m1", activity({ children: [session({ hive: "rival/rival-hive" })] }))])).toBeNull();
    expect(accountNow(HIVE, "tk", [fresh("m1", activity({ children: [session({ kind: "merger" })] }))])).toBeNull();
  });
});

describe("chatMachines: every machine of the site's hive, for the chat's ask", () => {
  const view = {
    machines: [
      { machineId: "m1", signedIn: "tk", reportedAt: NOW, stale: false },
      { machineId: "m2", signedIn: "sam", reportedAt: NOW - 600_000, stale: true },
      { machineId: "m3", signedIn: "ann", reportedAt: NOW, stale: false },
    ],
    accounts: [{ login: "tk", machineId: "m1" }, { login: "sam", machineId: "m2" }],
  };

  it("lists each machine with its accounts, online state, sessions, logs and inbox, times as ISO", () => {
    const rows = [row("m1", activity({ inbox: [{ hive: HIVE, id: "a-1", kind: "ASK", from: "sam", to: "tm", ref: null, text: "hi", at: NOW - 5000 }] })), row("m2", activity({ children: [session({ account: "sam", id: `session:${HIVE}:sam` })] }), NOW - 600_000)];
    const out = chatMachines(HIVE, view.machines, view.accounts, rows);
    expect(out.map((m) => m.machineId)).toEqual(["m1", "m2"]);
    expect(out[0]).toMatchObject({ signedIn: "tk", accounts: ["tk"], online: true, reportedAt: new Date(NOW).toISOString() });
    expect(out[0]!.children[0]).toMatchObject({ id: `session:${HIVE}:tk`, running: true, why: "assigned ticket acme/game#3", ref: "acme/game#3", branch: "feat/3-x", startedAt: new Date(NOW - 60_000).toISOString() });
    expect(out[0]!.children[0]!.steps).toEqual(["said: on it", "tool Bash: gh pr view 9"]);
    expect(out[0]!.logs).toEqual([{ name: "daemon.log", text: "tick ok" }]);
    expect(out[0]!.inbox).toEqual([{ id: "a-1", kind: "ASK", from: "sam", to: "tm", ref: null, text: "hi", at: new Date(NOW - 5000).toISOString() }]);
    expect(out[1]).toMatchObject({ online: false, accounts: ["sam"] });
  });

  it("leaves out a machine with no activity and another hive's sessions and messages", () => {
    const rows = [row("m1", activity({ children: [session(), session({ id: "session:rival/rival-hive:tk", hive: "rival/rival-hive" })], inbox: [{ hive: "rival/rival-hive", id: "x", kind: "INFO", from: "tk", to: null, ref: null, text: "secret plan", at: NOW }] }))];
    const out = chatMachines(HIVE, view.machines, view.accounts, rows);
    expect(out.map((m) => m.machineId)).toEqual(["m1"]);
    expect(out[0]!.children.map((c) => c.id)).toEqual([`session:${HIVE}:tk`]);
    expect(out[0]!.inbox).toEqual([]);
  });

  it("a log of another hive is left out, and machine-wide logs only when the machine serves just this hive (review)", () => {
    const other = "rival/rival-hive";
    const logs = [
      { name: "daemon.log", text: "tick: rival/rival-hive FIRE", hive: null },
      { name: "merger_mine.log", text: "mine", hive: HIVE },
      { name: "merger_theirs.log", text: "their plan", hive: other },
    ];
    const rows = [row("m1", activity({ logs }))];
    // a machine that serves both hives: only this hive's merger log
    const both = chatMachines(HIVE, view.machines, view.accounts, rows, CHAT_MACHINES_MAX, () => [HIVE.toLowerCase(), other]);
    expect(both[0]!.logs.map((l) => l.name)).toEqual(["merger_mine.log"]);
    expect(JSON.stringify(both)).not.toContain("their plan");
    // a machine whose sessions belong to another hive too, though only this one reported
    const sessions = chatMachines(HIVE, view.machines, view.accounts, [row("m1", activity({ logs, children: [session(), session({ id: "s2", hive: other })] }))], CHAT_MACHINES_MAX, () => [HIVE]);
    expect(sessions[0]!.logs.map((l) => l.name)).toEqual(["merger_mine.log"]);
    // a machine that serves just this hive: machine-wide logs too, never the other hive's
    const only = chatMachines(HIVE, view.machines, view.accounts, rows, CHAT_MACHINES_MAX, () => [HIVE]);
    expect(only[0]!.logs.map((l) => l.name)).toEqual(["daemon.log", "merger_mine.log"]);
  });

  it("holds the section to its budget: log tails and the inbox go first, then the machines' steps stay", () => {
    const big = "line of a log that keeps going\n".repeat(2000);
    const rows = ["m1", "m3"].map((id) => row(id, activity({ logs: [{ name: "daemon.log", text: big }, { name: "fires.log", text: big }], inbox: Array.from({ length: 40 }, (_, i) => ({ hive: HIVE, id: `i${i}`, kind: "INFO" as const, from: "tk", to: null, ref: null, text: "x".repeat(400), at: NOW - i })) })));
    const out = chatMachines(HIVE, view.machines, view.accounts, rows, 20_000);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(20_000);
    expect(out[0]!.children[0]!.steps).toEqual(["said: on it", "tool Bash: gh pr view 9"]);
  });

  it("keeps the newest log lines when a tail is cut", () => {
    const text = Array.from({ length: 2000 }, (_, i) => `row ${i}`).join("\n");
    const out = chatMachines(HIVE, view.machines, view.accounts, [row("m1", activity({ logs: [{ name: "daemon.log", text }] }))]);
    expect(out[0]!.logs[0]!.text.endsWith("row 1999")).toBe(true);
    expect(out[0]!.logs[0]!.text.length).toBeLessThanOrEqual(4096);
  });

  it("the default budget is one the section fits in for a realistic site", () => {
    const out = chatMachines(HIVE, view.machines, view.accounts, [row("m1"), row("m3")]);
    expect(JSON.stringify(out).length).toBeLessThan(CHAT_MACHINES_MAX);
  });
});

describe("siteAccounts: each account row carries its now (#423)", () => {
  // a snapshot with the view and decisions siteAccounts reads, and nothing else
  const snapshot = {
    hive: HIVE,
    at: NOW,
    error: null,
    decisions: { accounts: { tk: { limits: {}, paused: false, maxWorkers: null, reserve: false } } },
    view: {
      tm: null,
      machines: [{ machineId: "m1", signedIn: "tk", reportedAt: NOW, stale: false }],
      accounts: [{ login: "tk", machineId: "m1", live: true, usage: null, reportedAt: NOW }],
      failing: [],
      noWorkflowScope: [],
    },
  } as unknown as SiteSnapshot;

  it("the account's now comes from its machine's activity; an account with no session has none", () => {
    const [tk] = siteAccounts(snapshot, [], [row("m1")]);
    expect(tk!.now).toMatchObject({ machine: "m1", why: "assigned ticket acme/game#3", latest: "tool Bash: gh pr view 9" });
    const [none] = siteAccounts(snapshot, [], []);
    expect(none!.now).toBeNull();
  });
});
