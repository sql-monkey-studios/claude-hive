// What a machine is doing (#423): the steps of a session pass read from its stream-json log, the log tails, the inbox
// and the activity the daemon builds from its children. Every text is scrubbed and capped before it leaves the machine.
import { describe, expect, it } from "vitest";
import { buildActivity, capSteps, inboxActivity, logTail, oneLine, passSteps, refOf, toolLine, LOG_READ_BYTES } from "../src/activity.js";
import { fakeIo } from "../src/io/fake.js";
import { sessionFiles, type SessionState } from "../src/session.js";
import { PROJ, HIVE, P, world } from "./helpers.js";
import { ACTIVITY_MAX_CHILDREN, ACTIVITY_INBOX_MAX, ACTIVITY_INBOX_MS, LOG_TAIL_LINES, LOG_TAIL_MAX_CHARS, STEPS_MAX_CHARS, STEP_MAX_CHARS, ACTIVITY_STEPS } from "../src/shared/protocol.js";
import type { InboxEntry } from "../src/channel.js";
import { MACHINE_TYPES, parseMachineMessage } from "../src/shared/protocol.js";

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const init = JSON.stringify({ type: "system", subtype: "init", session_id: "s1" });
const said = (text: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });
const tool = (name: string, input: unknown) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } });
/** a tool result: a user event, which is not a step */
const result = (text: string) => JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: text }] } });

describe("toolLine and oneLine", () => {
  it("names the tool and what it was given", () => {
    expect(toolLine("Bash", { command: "gh pr view 12\n--json title" })).toBe("tool Bash: gh pr view 12 --json title");
    expect(toolLine("Read", { file_path: "/x/core/src/ask.ts" })).toBe("tool Read: /x/core/src/ask.ts");
    expect(toolLine("Grep", { pattern: "chatAllowed" })).toBe("tool Grep: chatAllowed");
    expect(toolLine("Task", { description: "review the diff", subagent_type: "general" })).toBe("tool Task: review the diff");
    expect(toolLine("TodoWrite", {})).toBe("tool TodoWrite");
  });

  it("cuts a long line to the step width, on one line", () => {
    const s = oneLine(`a\n\n${"x".repeat(300)}`);
    expect(s.length).toBe(STEP_MAX_CHARS);
    expect(s.endsWith("...")).toBe(true);
    expect(s.includes("\n")).toBe(false);
  });
});

describe("passSteps: the latest steps of a session pass from its stream-json log", () => {
  it("keeps the assistant's text and tool calls, one line each, and not the tool results", () => {
    const raw = ["cut", init, said("Checking the PR."), tool("Bash", { command: "gh pr view 12" }), result("a huge file body"), said("Done.")].join("\n");
    expect(passSteps(raw).steps).toEqual(["said: Checking the PR.", "tool Bash: gh pr view 12", "said: Done."]);
  });

  it("reads only the current pass: the events after the last init line", () => {
    const raw = ["cut", init, said("old pass"), init, said("new pass")].join("\n");
    expect(passSteps(raw).steps).toEqual(["said: new pass"]);
  });

  it("drops the first line, which may be cut, and skips lines that are not JSON", () => {
    const raw = [tool("Read", { file_path: "/cut/away" }), "not json at all", tool("Read", { file_path: "/kept" })].join("\n");
    expect(passSteps(raw).steps).toEqual(["tool Read: /kept"]);
  });

  it("names the branch the pass created or pushed, the latest one", () => {
    const raw = [
      "cut",
      tool("Bash", { command: "git checkout -b feat/old" }),
      tool("Bash", { command: "git worktree add ./work/alice/x -b feat/423-chat" }),
      tool("Bash", { command: "git push -u origin feat/423-chat" }),
    ].join("\n");
    expect(passSteps(raw).branch).toBe("feat/423-chat");
  });

  it("keeps the last 20 steps only", () => {
    const lines = ["cut", init];
    for (let i = 0; i < 30; i++) lines.push(said(`step ${i}`));
    const steps = passSteps(lines.join("\n")).steps;
    expect(steps).toHaveLength(ACTIVITY_STEPS);
    expect(steps[0]).toBe("said: step 10");
    expect(steps[19]).toBe("said: step 29");
  });

  it("holds the step list to its character budget", () => {
    const long = Array.from({ length: 20 }, (_, i) => `said: ${i} ${"y".repeat(STEP_MAX_CHARS - 10)}`);
    expect(JSON.stringify(capSteps(long)).length).toBeLessThanOrEqual(STEPS_MAX_CHARS + 200);
    expect(capSteps(long).at(-1)).toBe(long.at(-1));
  });
});

describe("refOf: the ticket or PR a reason names", () => {
  it("finds owner/repo#n in a pass reason", () => {
    expect(refOf("assigned ticket tkneeland/claude-hive#336")).toBe("tkneeland/claude-hive#336");
    expect(refOf("PR acme/game#12 needs review")).toBe("acme/game#12");
    expect(refOf("idle: nothing to triage")).toBeNull();
    expect(refOf(null)).toBeNull();
  });
});

describe("logTail: the last lines of a log, scrubbed and capped", () => {
  it("keeps the last 50 lines", () => {
    const io = fakeIo({ files: { "/l/daemon.log": Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n") + "\n" } });
    const lines = logTail(io, "/l/daemon.log").split("\n");
    expect(lines).toHaveLength(LOG_TAIL_LINES);
    expect(lines[0]).toBe("line 30");
    expect(lines.at(-1)).toBe("line 79");
  });

  it("is empty for a log that does not exist", () => {
    expect(logTail(fakeIo(), "/nope.log")).toBe("");
  });

  it("scrubs secrets out of the text", () => {
    const io = fakeIo({ files: { "/l/m.log": "merged ok\nGH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n" } });
    const text = logTail(io, "/l/m.log");
    expect(text).not.toContain("ghp_");
    expect(text).toContain("merged ok");
  });

  it("caps the characters, cutting at a line", () => {
    const line = "z".repeat(300);
    const io = fakeIo({ files: { "/l/big.log": Array.from({ length: 50 }, () => line).join("\n") } });
    const text = logTail(io, "/l/big.log");
    expect(text.length).toBeLessThanOrEqual(LOG_TAIL_MAX_CHARS);
    expect(text.split("\n").every((l) => l === line || l === "")).toBe(true);
  });

  it("reads a log that outgrew the read window from its end, dropping the cut first line", () => {
    const head = "old ".repeat(LOG_READ_BYTES / 4);
    const io = fakeIo({ files: { "/l/grown.log": `${head}\nlast line\n` } });
    expect(logTail(io, "/l/grown.log")).toBe("last line");
  });
});

describe("the branch a command names (review)", () => {
  const b = (command: string) => passSteps(["cut", tool("Bash", { command })].join("\n")).branch;
  it("does not take a flag or HEAD for a branch", () => {
    expect(b("git push origin --force-with-lease feat/x")).toBeNull();
    expect(b("git push origin HEAD")).toBeNull();
    expect(b("git push -u origin HEAD:feat/x")).toBeNull();
    expect(b("git push origin feat/real")).toBe("feat/real");
  });
  it("cuts a branch to what the hub accepts", () => {
    expect(b(`git checkout -b ${"x".repeat(300)}`)!.length).toBe(200);
  });
});

describe("inboxActivity: the agent-channel messages of the last two hours", () => {
  const entry = (id: string, recvAt: number, over: Partial<InboxEntry> = {}): InboxEntry => ({
    id, hive: HIVE, kind: "INFO", from: "alice", to: null, ref: null, text: `text ${id}`, at: recvAt, recvAt, ...over,
  });

  it("lists the messages from the last 2 hours of every hive, scrubbed, newest kept", () => {
    const io = world({
      [P.inbox(HIVE)]: JSON.stringify({ messages: [entry("old", NOW - ACTIVITY_INBOX_MS - 1000), entry("a", NOW - 5000, { text: "key ghp_abcdefghijklmnopqrstuvwxyz0123456789" }), entry("b", NOW - 1000, { kind: "ASK", to: "tm" })] }),
      [P.inbox("acme/other")]: JSON.stringify({ messages: [entry("c", NOW - 2000, { hive: "acme/other" })] }),
    });
    const items = inboxActivity(io, P, NOW);
    expect(items.map((i) => i.id)).toEqual(["a", "c", "b"]);
    expect(items[0]!.text).not.toContain("ghp_");
    expect(items[2]).toMatchObject({ kind: "ASK", to: "tm", at: NOW - 1000 });
  });

  it("drops a message whose text is empty once cleaned, so the hub never refuses the report (review)", () => {
    const io = world({ [P.inbox(HIVE)]: JSON.stringify({ messages: [entry("blank", NOW - 3000, { text: " \n " }), entry("ok", NOW - 1000)] }) });
    expect(inboxActivity(io, P, NOW).map((i) => i.id)).toEqual(["ok"]);
  });

  it("keeps the newest messages up to the cap", () => {
    const many = Array.from({ length: ACTIVITY_INBOX_MAX + 5 }, (_, i) => entry(`m${i}`, NOW - 1000 - i));
    const io = world({ [P.inbox(HIVE)]: JSON.stringify({ messages: many }) });
    const items = inboxActivity(io, P, NOW);
    expect(items).toHaveLength(ACTIVITY_INBOX_MAX);
    expect(items.at(-1)!.id).toBe("m0");
  });
});

describe("buildActivity: a machine's children, logs and inbox", () => {
  const sessionId = `session:${HIVE}:alice`;

  it("shows a running session pass: its reason, ticket, branch, start time and latest steps", () => {
    const f = sessionFiles(P, HIVE, "alice");
    const state: SessionState = { passStartedAt: NOW - 60_000, short: 0, crashLoop: false, backoffMs: 0, last: null, idleWhy: null, passWhy: `assigned ticket ${PROJ}#336` };
    const io = world({
      [P.children]: JSON.stringify([{ id: sessionId, kind: "session", pid: 1234, starts: [NOW - 3_600_000], crashLoop: false, lastError: null, spec: { id: sessionId, kind: "session", hive: HIVE, account: "alice", cmd: "node", args: [] } }]),
      [f.state]: JSON.stringify(state),
      [f.log]: [init, said("Reading the ticket."), tool("Bash", { command: "git checkout -b feat/336-x" }), tool("Bash", { command: `gh issue view 336 -R ${PROJ} --token ghp_abcdefghijklmnopqrstuvwxyz0123456789` })].join("\n") + "\n",
    });
    io.procs.set(1234, { pid: 1234, ppid: 1, command: "node" });
    const a = buildActivity(io, P, NOW);
    expect(a.at).toBe(NOW);
    expect(a.children).toHaveLength(1);
    const c = a.children[0]!;
    expect(c).toMatchObject({ id: sessionId, kind: "session", hive: HIVE, account: "alice", running: true, startedAt: NOW - 60_000, why: `assigned ticket ${PROJ}#336`, idle: null, ref: `${PROJ}#336`, branch: "feat/336-x" });
    expect(c.steps).toEqual(["said: Reading the ticket.", "tool Bash: git checkout -b feat/336-x", expect.stringContaining("tool Bash: gh issue view 336")]);
    expect(c.steps.join("\n")).not.toContain("ghp_");
  });

  it("shows a session between passes as idle, with why no pass runs and no steps", () => {
    const f = sessionFiles(P, HIVE, "alice");
    const state: SessionState = { passStartedAt: null, short: 0, crashLoop: false, backoffMs: 0, last: null, idleWhy: "idle: nothing to triage" };
    const io = world({
      [P.children]: JSON.stringify([{ id: sessionId, kind: "session", pid: null, starts: [], crashLoop: false, lastError: null, spec: { id: sessionId, kind: "session", hive: HIVE, account: "alice", cmd: "node", args: [] } }]),
      [f.state]: JSON.stringify(state),
      [f.log]: [init, said("an old pass")].join("\n"),
    });
    const c = buildActivity(io, P, NOW).children[0]!;
    expect(c).toMatchObject({ running: false, why: null, idle: "idle: nothing to triage", steps: [] });
  });

  it("shows a merger by its log: its steps are the log's last lines, and its log is in the logs", () => {
    const merger = `merger:${HIVE}:${PROJ}`;
    const logFile = `${P.logs}/merger_acme_acme-hive_acme_game.log`;
    const io = world({
      [P.children]: JSON.stringify([{ id: merger, kind: "merger", pid: null, starts: [NOW - 5000], crashLoop: false, lastError: null, spec: { id: merger, kind: "merger", hive: HIVE, account: "alice", project: PROJ, cmd: "node", args: [] } }]),
      [logFile]: "merger acme/game: merged [7] asked [] skipped 2\n",
      [`${P.logs}/daemon.log`]: "tick: 0 actions, 40 pass, 0 not passing\n",
      [`${P.logs}/fires.log`]: "",
    });
    const a = buildActivity(io, P, NOW);
    expect(a.children[0]).toMatchObject({ kind: "merger", project: PROJ, why: `merger for ${PROJ}`, startedAt: NOW - 5000, steps: ["merger acme/game: merged [7] asked [] skipped 2"] });
    expect(a.logs.map((l) => l.name)).toEqual(["daemon.log", "fires.log", "merger_acme_acme-hive_acme_game.log"]);
    expect(a.logs[0]!.text).toBe("tick: 0 actions, 40 pass, 0 not passing");
    // review: a merger's log belongs to its hive, the daemon's and fires logs are machine-wide
    expect(a.logs.map((l) => l.hive)).toEqual([null, null, HIVE]);
  });

  it("a session whose pass was killed (state still has passStartedAt, child gone or pass ended) is not passing (review)", () => {
    const f = sessionFiles(P, HIVE, "alice");
    const mk = (pid: number | null, last: SessionState["last"]) => {
      const state: SessionState = { passStartedAt: NOW - 60_000, short: 0, crashLoop: false, backoffMs: 0, last, idleWhy: "idle: restarted", passWhy: `assigned ticket ${PROJ}#336` };
      const io = world({
        [P.children]: JSON.stringify([{ id: sessionId, kind: "session", pid, starts: [NOW - 3_600_000], crashLoop: false, lastError: null, spec: { id: sessionId, kind: "session", hive: HIVE, account: "alice", cmd: "node", args: [] } }]),
        [f.state]: JSON.stringify(state),
        [f.log]: [init, said("old steps")].join("\n") + "\n",
      });
      io.procs.set(1234, { pid: 1234, ppid: 1, command: "node" });
      return buildActivity(io, P, NOW).children[0]!;
    };
    // the child is dead: no old reason or steps
    expect(mk(null, null)).toMatchObject({ running: false, why: null, steps: [], idle: "idle: restarted" });
    expect(mk(999, null)).toMatchObject({ running: false, why: null, steps: [] });
    // the child lives but a pass ended after this one started
    expect(mk(1234, { endedAt: NOW - 1000 } as SessionState["last"])).toMatchObject({ why: null, steps: [] });
    // a live child with the last pass ended before this one started is passing
    expect(mk(1234, { endedAt: NOW - 120_000 } as SessionState["last"])).toMatchObject({ why: `assigned ticket ${PROJ}#336`, steps: ["said: old steps"] });
  });

  it("keeps the newest children, not the first (review)", () => {
    const recs = Array.from({ length: ACTIVITY_MAX_CHILDREN + 3 }, (_, i) => ({ id: `merger:${HIVE}:p${i}`, kind: "merger", pid: null, starts: [], crashLoop: false, lastError: null, spec: { id: `merger:${HIVE}:p${i}`, kind: "merger", hive: HIVE, account: "alice", project: `a/p${i}`, cmd: "node", args: [] } }));
    const io = world({ [P.children]: JSON.stringify(recs) });
    const a = buildActivity(io, P, NOW);
    expect(a.children).toHaveLength(ACTIVITY_MAX_CHILDREN);
    expect(a.children.at(-1)!.id).toBe(`merger:${HIVE}:p${ACTIVITY_MAX_CHILDREN + 2}`);
    expect(a.children[0]!.id).toBe(`merger:${HIVE}:p3`);
  });

  it("a machine with no children, logs or inbox reports empty lists, never an error", () => {
    expect(buildActivity(fakeIo(), P, NOW)).toEqual({ at: NOW, children: [], logs: [{ name: "daemon.log", text: "", hive: null }, { name: "fires.log", text: "", hive: null }], inbox: [] });
  });

  it("writes nothing: building the activity only reads", () => {
    const io = world({ [P.children]: "[]" });
    const before = new Map(io.files);
    buildActivity(io, P, NOW);
    expect([...io.files]).toEqual([...before]);
  });
});

describe("the activity on the wire: parsed by the hub and the core alike", () => {
  const activity = {
    at: NOW,
    children: [{ id: `session:${HIVE}:alice`, kind: "session", hive: HIVE, account: "alice", project: null, running: true, startedAt: NOW, why: "assigned ticket acme/game#3", idle: null, ref: "acme/game#3", branch: null, steps: ["said: hi"] }],
    logs: [{ name: "daemon.log", text: "tick" }],
    inbox: [{ hive: HIVE, id: "a-1", kind: "ASK" as const, from: "alice", to: "tm", ref: null, text: "hello", at: NOW }],
  };
  const report = (over: Record<string, unknown> = {}) => ({ type: "report", machineId: "m-1", release: "v2.0.0", at: NOW, accounts: [], children: [], checks: [], ...over });

  it("a report without activity is still valid (an older core)", () => {
    const r = parseMachineMessage(report());
    expect(r.ok).toBe(true);
    expect(r.ok && "activity" in r.value).toBe(false);
  });

  it("a report with activity keeps it", () => {
    const r = parseMachineMessage(report({ activity }));
    expect(r.ok).toBe(true);
    if (r.ok && r.value.type === "report") expect(r.value.activity).toEqual(activity);
    else throw new Error("not a report");
  });

  it("a bad activity drops only the activity: the report stays (review)", () => {
    const acc = [{ login: "alice", hives: [HIVE], live: true, usage: null }];
    for (const bad of [
      { ...activity, inbox: [{ ...activity.inbox[0], text: "" }] },
      { ...activity, children: [{ ...activity.children[0], branch: "b".repeat(201) }] },
      { ...activity, children: [{ ...activity.children[0], ref: "r".repeat(201) }] },
      "not an object",
    ]) {
      const r = parseMachineMessage(report({ accounts: acc, activity: bad }));
      expect(r.ok).toBe(true);
      if (r.ok && r.value.type === "report") {
        expect(r.value.accounts[0]!.login).toBe("alice");
        expect("activity" in r.value).toBe(false);
      }
    }
  });

  it("a log's hive is optional and checked when present (review)", () => {
    const withHive = { ...activity, logs: [{ name: "m.log", text: "x", hive: HIVE }, { name: "daemon.log", text: "y", hive: null }, { name: "old.log", text: "z" }] };
    const r = parseMachineMessage({ type: "activity", machineId: "m-1", activity: withHive });
    expect(r.ok && r.value.type === "activity" && r.value.activity.logs.map((l) => l.hive ?? null)).toEqual([HIVE, null, null]);
    expect(parseMachineMessage({ type: "activity", machineId: "m-1", activity: { ...activity, logs: [{ name: "m.log", text: "x", hive: "not a repo" }] } }).ok).toBe(false);
  });

  it("an activity frame is parsed", () => {
    expect(parseMachineMessage({ type: "activity", machineId: "m-1", activity })).toEqual({ ok: true, value: { type: "activity", machineId: "m-1", activity } });
  });

  it("an activity that breaks a limit is refused, and says which field", () => {
    const bad = { ...activity, children: [{ ...activity.children[0], steps: Array.from({ length: 101 }, () => "x") }] };
    const r = parseMachineMessage({ type: "activity", machineId: "m-1", activity: bad });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/activity\.children\[0\]\.steps/);
  });

  it("a log tail or a step that is too long is refused", () => {
    expect(parseMachineMessage({ type: "activity", machineId: "m-1", activity: { ...activity, logs: [{ name: "x", text: "y".repeat(20_000) }] } }).ok).toBe(false);
    expect(parseMachineMessage({ type: "activity", machineId: "m-1", activity: { ...activity, children: [{ ...activity.children[0], steps: ["z".repeat(500)] }] } }).ok).toBe(false);
  });

  it("an inbox message from a sender that is not a login is refused", () => {
    expect(parseMachineMessage({ type: "activity", machineId: "m-1", activity: { ...activity, inbox: [{ ...activity.inbox[0], from: "not a login!" }] } }).ok).toBe(false);
  });

  it("the machine's own frames include activity", () => {
    expect(MACHINE_TYPES).toContain("activity");
  });
});

// #689: the account's `workflow` scope rides on its report
describe("a report's workflowScope (#689)", () => {
  const withScope = (workflowScope: unknown) =>
    parseMachineMessage({ type: "report", machineId: "m-1", release: "v2.0.0", at: 1, accounts: [{ login: "alice", hives: [], live: true, usage: null, ...(workflowScope === undefined ? {} : { workflowScope }) }], children: [], checks: [] });

  it("takes true, false, null or absent", () => {
    for (const v of [true, false, null]) expect(withScope(v)).toMatchObject({ ok: true, value: { accounts: [{ workflowScope: v }] } });
    const absent = withScope(undefined);
    expect(absent.ok && absent.value.type === "report" && "workflowScope" in absent.value.accounts[0]!).toBe(false);
  });

  it("refuses anything else like any bad field", () => {
    for (const v of ["false", 0, {}]) expect(withScope(v)).toMatchObject({ ok: false, error: expect.stringContaining("accounts[0].workflowScope") });
  });
});
