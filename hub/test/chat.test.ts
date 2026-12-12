import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { askContext, ChatLog, STUDIO_STREAM } from "../src/server/chat.js";
import { TmStore } from "../src/server/tmstate.js";
import type { ChatMessage, ProjectState, StudioState, TmContext } from "../src/shared/types.js";

let dir: string | null = null;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

const msg = (id: string, fields: Partial<ChatMessage> = {}): ChatMessage => ({
  id, time: 1795600000, author: "tom", text: `text ${id}`, tab: "derelict", status: "done", replyTo: null, host: null, redacted: false, ...fields,
});

describe("chat: the transcript", () => {
  it("starts with the history already stored, then appends each message once it is finished", () => {
    dir = mkdtempSync(join(tmpdir(), "hub-chat-"));
    const db = new Database(":memory:");
    const before = new ChatLog(db);
    before.add(msg("old1", { text: "from before the transcript" }));
    before.add(msg("old2", { author: "hive", status: "queued", text: "" }));
    const path = join(dir, "chat-transcript.txt");
    const chat = new ChatLog(db, path);
    let t = readFileSync(path, "utf8");
    expect(t).toContain("from before the transcript");
    expect(t).not.toContain("old2"); // still waiting: written when it finishes

    chat.add(msg("q1", { tab: "match3", author: "austin", text: "how is match3?" }));
    chat.add(msg("r1", { tab: "match3", author: "hive", status: "queued", text: "", replyTo: "q1" }));
    chat.update("r1", { status: "answering", text: "Go", host: "austin" });
    expect(readFileSync(path, "utf8")).not.toContain("id r1");
    chat.update("r1", { status: "done", text: "Going well." });
    chat.update("r1", { text: "Going well!" });
    t = readFileSync(path, "utf8");
    expect(t).toMatch(/=== \d{4}-\d\d-\d\d \d\d:\d\d:\d\d E[SD]T \| match3 \| austin \| id q1\nhow is match3\?\n\n/);
    expect(t).toMatch(/\| match3 \| hive via austin \| id r1 re q1\nGoing well\.\n\n/);
    expect(t).toMatch(/\| match3 \| hive via austin \| edited \| id r1 re q1\nGoing well!\n\n/);
    expect(t.match(/id r1 /g)).toHaveLength(2);
  });

  it("keeps no file for an in-memory hub, and a broken path never stops the chat", () => {
    const db = new Database(":memory:");
    expect(new ChatLog(db).transcriptPath).toBeNull();
    const chat = new ChatLog(db, "/nonexistent-dir/x/chat.txt");
    expect(() => chat.add(msg("a"))).not.toThrow();
    expect(chat.get("a")?.text).toBe("text a");
  });
});

describe("chat: tabs", () => {
  it("gives every tab the studio health light and the hive fixes being verified", () => {
    const chat = new ChatLog(new Database(":memory:"));
    const health = { level: "red" as const, reasons: [{ level: "red" as const, key: "fix-failed:272", text: "hive fix #272 did not work" }] };
    const fixes = [{ issue: 272, pr: 280, title: "relays", status: "failed" as const, liveKey: "tm-quiet", mergedAt: 1, deployedAt: 2, doneAt: 3 }];
    const store = { state: (id: string) => ({ id, name: id, stream: [] }) as unknown as ProjectState, studioState: () => ({}) as StudioState, projectIds: () => ["derelict"], health: () => health, fixes: () => fixes };
    const names = { hiveName: "the hive", studioName: "S" };
    for (const tab of ["studio", "derelict"]) {
      const c = askContext(names, store, chat, tab, "x");
      expect(c.health).toEqual(health);
      expect(c.fixes).toEqual(fixes);
    }
    expect(askContext(names, { ...store, health: () => null, fixes: undefined }, chat, "studio", "x")).not.toHaveProperty("health");
  });

  it("keeps each tab's last n messages, and an ask sees only its own tab's history", () => {
    const chat = new ChatLog(new Database(":memory:"));
    for (let i = 0; i < 5; i++) chat.add(msg(`d${i}`, { tab: "derelict" }));
    chat.add(msg("m0", { tab: "match3" }));
    expect(chat.recentPerTab(2).map((m) => m.id)).toEqual(["d3", "d4", "m0"]);
    expect(chat.recentIn("match3", 30).map((m) => m.id)).toEqual(["m0"]);
  });

  it("gives the studio tab every game's state, each with its newest channel messages", () => {
    const chat = new ChatLog(new Database(":memory:"));
    const stream = Array.from({ length: 50 }, (_, i) => ({ id: `s${i}` }));
    const game = (id: string) => ({ id, name: id, stream }) as unknown as ProjectState;
    const store = { state: (id: string) => game(id), studioState: () => ({}) as StudioState, projectIds: () => ["derelict", "match3"] };
    const names = { hiveName: "the hive", studioName: "SQL Monkey Studios" };
    const studio = askContext(names, store, chat, "studio", "x");
    expect(studio.project).toBeNull();
    expect(studio.projects!.map((p) => p.id)).toEqual(["derelict", "match3"]);
    expect(studio.projects![0].stream).toHaveLength(STUDIO_STREAM);
    const one = askContext(names, store, chat, "match3", "x");
    expect(one.project?.id).toBe("match3");
    expect(one.projects).toBeUndefined();
  });

  it("gives a game's tab its triagemaster report and the studio tab one per game that has reported", () => {
    const chat = new ChatLog(new Database(":memory:"));
    const tm = (holder: string) => ({ holder }) as unknown as TmContext;
    const store = {
      state: (id: string) => ({ id, name: id, stream: [] }) as unknown as ProjectState,
      studioState: () => ({}) as StudioState,
      projectIds: () => ["derelict", "match3"],
      tm: (id: string) => (id === "derelict" ? tm("tom") : null),
    };
    const names = { hiveName: "the hive", studioName: "S" };
    expect(askContext(names, store, chat, "derelict", "x").tm).toMatchObject({ holder: "tom" });
    expect(askContext(names, store, chat, "match3", "x").tm).toBeNull();
    expect(askContext(names, store, chat, "derelict", "x").tms).toBeUndefined();
    const studio = askContext(names, store, chat, "studio", "x");
    expect(Object.keys(studio.tms!)).toEqual(["derelict"]);
    expect(studio.tm).toBeUndefined();
  });

  it("puts every project's live session state in the context: running sessions, work, last action, role (issue #250)", () => {
    const chat = new ChatLog(new Database(":memory:"));
    const NOW = 1_800_000_000;
    const usage = (agents: number) => ({ fiveHour: 10, fiveHourReset: null, weekly: 40, weeklyReset: null, agents, at: NOW - 60 });
    const proj = {
      id: "derelict", name: "Derelict", repo: "o/derelict", now: NOW, triagemaster: "tom",
      accounts: [
        { handle: "tom", displayName: "tom", role: "triagemaster", lastSeen: NOW - 30, online: true, active: true, usage: usage(2) },
        { handle: "bob", displayName: "bob", role: "dev", lastSeen: NOW - 7200, online: false, active: true, usage: null },
      ],
      tickets: [
        { number: 12, title: "Fix  the spawn", url: "", priority: null, assignee: "bob", claimedBy: "bob", state: "working", pr: null, conflictRisk: false, human: false, lastPush: null },
        { number: 13, title: "Other", url: "", priority: null, assignee: "tom", claimedBy: null, state: "in review", pr: { number: 40, url: "" }, conflictRisk: false, human: false, lastPush: null },
      ],
      stream: [
        { id: "1", time: NOW - 900, from: "bob", type: "CLAIM", text: "#12 starting" },
        { id: "2", time: NOW - 100, from: "bob", type: "USAGE", text: "5h=1" },
      ],
    } as unknown as ProjectState;
    const store = { state: () => proj, studioState: () => ({}) as StudioState, projectIds: () => ["derelict"], runnerConnected: (h: string) => h === "tom" };
    const names = { hiveName: "the hive", studioName: "S" };
    for (const tab of ["derelict", "studio"]) {
      const rows = askContext(names, store, chat, tab, "x").sessions!.derelict;
      expect(rows.map((r) => r.handle)).toEqual(["tom", "bob"]);
      expect(rows[0]).toMatchObject({ role: "triagemaster", running: 2, runnerConnected: true, lastSeenAgeSec: 30, working: [{ number: 13, state: "in review", pr: 40 }] });
      expect(rows[1]).toMatchObject({ role: "dev", online: false, running: null, runnerConnected: false, working: [{ number: 12, title: "Fix the spawn", state: "working" }] });
      expect(rows[1].lastAction).toEqual({ type: "CLAIM", text: "#12 starting", ageSec: 900 }); // the USAGE heartbeat is not an action
    }
  });

  it("the context's tm is non-null while a TM exists, from a real TmStore with and without a report (issue #250)", () => {
    const db = new Database(":memory:");
    const tms = new TmStore(db, () => 1_800_000_000);
    const chat = new ChatLog(db);
    const proj = (id: string) => ({ id, name: id, stream: [], accounts: [{ handle: "tom", role: "triagemaster", usage: null, lastSeen: null, online: false, active: true, displayName: "tom" }] }) as unknown as ProjectState;
    const store = {
      state: proj, studioState: () => ({}) as StudioState, projectIds: () => ["derelict", "match3"],
      tm: (id: string) => tms.context(id, proj(id).accounts, id === "nogame" ? null : "tom"),
    };
    const names = { hiveName: "the hive", studioName: "S" };
    expect(askContext(names, store, chat, "derelict", "x").tm).toMatchObject({ holder: "tom", reported: false }); // never reported, still not null
    tms.put("derelict", { holder: "tom", tickAt: 1_800_000_000 - 60, repo: "o/derelict" });
    expect(askContext(names, store, chat, "derelict", "x").tm).toMatchObject({ holder: "tom", reported: true, tickAgeSec: 60 });
    expect(Object.keys(askContext(names, store, chat, "studio", "x").tms!)).toEqual(["derelict", "match3"]);
  });
});
