// What this machine is doing right now (#423), for the site and the chat: each running child with the reason it started
// and the latest steps of its output, the tails of the daemon, fires and merger logs, and the agent-channel messages it
// holds from the last two hours. hublink.ts sends it with each report and on change (at most every ACTIVITY_MIN_MS); the
// hub keeps the latest per machine and gives it to the chat's ask.
//
// Every text is scrubbed here (shared/scrub.ts) before it leaves the machine, and each is capped (protocol.ts), so a
// log that grows for days costs the same to send as one that just started: the reads are bounded tails.
import { basename, dirname, join } from "node:path";
import { scrub } from "./shared/scrub.js";
import {
  ACTIVITY_INBOX_MAX,
  ACTIVITY_INBOX_MS,
  ACTIVITY_INBOX_TEXT_MAX,
  ACTIVITY_MAX_CHILDREN,
  ACTIVITY_MAX_LOGS,
  ACTIVITY_STEPS,
  LOG_TAIL_LINES,
  LOG_TAIL_MAX_CHARS,
  STEP_MAX_CHARS,
  STEPS_MAX_CHARS,
  type ChildActivity,
  type InboxItem,
  type LogTail,
  type MachineActivity,
} from "./shared/protocol.js";
import { readJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { readSession, sessionFiles } from "./session.js";
import { childLogFile, readChildren, type ChildRecord } from "./supervise.js";
import { firesLog } from "./notify.js";
import type { InboxEntry } from "./channel.js";

/** how much of a session pass's stream-json log is read: its last bytes, enough for the last ACTIVITY_STEPS steps */
export const ACTIVITY_TAIL_BYTES = 512 * 1024;
/** how much of a log file a tail reads before it keeps the last lines */
export const LOG_READ_BYTES = 64 * 1024;
/** one log line in a tail, at most this many characters (a stream-json line can be long) */
const LOG_LINE_MAX = 400;
/** the hub refuses a branch or ref longer than this (protocol.ts parseChild) */
const ACTIVITY_BRANCH_MAX = 200;

/** the one-line form of a text: whitespace collapsed, cut to max characters */
export function oneLine(s: string, max = STEP_MAX_CHARS): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

/** a scrubbed one-line text */
const clean = (s: string, max = STEP_MAX_CHARS) => oneLine(scrub(s).text, max);

/** a tool call as one line: the tool and what it was given (a command, a path, a pattern) */
export function toolLine(name: string, input: unknown): string {
  const i = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const pick = (...keys: string[]) => keys.map((k) => i[k]).find((v): v is string => typeof v === "string" && v.trim() !== "") ?? "";
  const arg = name === "Bash" ? pick("command") : name === "Task" ? pick("description", "subagent_type") : pick("file_path", "path", "pattern", "url", "query");
  return clean(`tool ${name}${arg ? `: ${arg}` : ""}`);
}

/** the branch a Bash command creates or pushes, when it does (checkout -b, switch -c, worktree add -b, push origin) */
const BRANCH = /(?:checkout -[bB]|switch -[cC]|worktree add (?:\S+ )?-b|push(?: -u| --set-upstream)? origin) +(?!-|HEAD\b)([A-Za-z0-9._/][A-Za-z0-9._/-]*)/;
function branchOf(name: string, input: unknown): string | null {
  const command = input && typeof input === "object" ? (input as Record<string, unknown>).command : undefined;
  if (name !== "Bash" || typeof command !== "string") return null;
  const b = BRANCH.exec(command)?.[1];
  return b ? b.slice(0, ACTIVITY_BRANCH_MAX) : null;
}

/** a ticket or PR the reason names, as owner/repo#n (wake.ts reasons name one: "assigned ticket owner/repo#3") */
const REF = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)\b/;
export const refOf = (why: string | null): string | null => (why ? (REF.exec(why)?.[1] ?? null) : null);

export interface PassSteps {
  /** the latest steps, oldest first, at most ACTIVITY_STEPS */
  steps: string[];
  /** the branch the pass created or pushed, the latest one it did */
  branch: string | null;
}

const isInit = (e: unknown): boolean => {
  const o = e as { type?: unknown; subtype?: unknown };
  return o?.type === "system" && o.subtype === "init";
};

/**
 * a session pass's steps from the end of its stream-json log (claude -p --output-format stream-json, session.ts): the
 * events after the last `system` init line, which opens each pass, so an earlier pass's steps never show. The first line
 * of the text may be cut, so it is dropped.
 */
export function passSteps(raw: string): PassSteps {
  const events: unknown[] = [];
  const lines = raw.split("\n");
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!t.startsWith("{")) continue;
    try {
      events.push(JSON.parse(t));
    } catch {
      /* a line that is not JSON is not a step */
    }
  }
  let from = 0;
  events.forEach((e, i) => {
    if (isInit(e)) from = i + 1;
  });
  const steps: string[] = [];
  let branch: string | null = null;
  for (const e of events.slice(from)) {
    const o = e as { type?: unknown; message?: { content?: unknown } };
    if (o.type !== "assistant" || !Array.isArray(o.message?.content)) continue;
    for (const c of o.message.content as { type?: unknown; text?: unknown; name?: unknown; input?: unknown }[]) {
      if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) steps.push(clean(`said: ${c.text}`));
      else if (c?.type === "tool_use" && typeof c.name === "string") {
        steps.push(toolLine(c.name, c.input));
        branch = branchOf(c.name, c.input) ?? branch;
      }
    }
  }
  return { steps: capSteps(steps.slice(-ACTIVITY_STEPS)), branch };
}

/** the newest steps that fit STEPS_MAX_CHARS together, oldest first */
export function capSteps(steps: string[]): string[] {
  const out: string[] = [];
  let size = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    size += steps[i]!.length + 1;
    if (size > STEPS_MAX_CHARS) break;
    out.unshift(steps[i]!);
  }
  return out;
}

/** the tail of a log file, scrubbed and capped: its last LOG_TAIL_LINES lines, at most LOG_TAIL_MAX_CHARS characters */
export function logTail(io: Io, file: string): string {
  const r = io.tail(file, LOG_READ_BYTES);
  if (!r.ok) return "";
  const lines = r.value.replace(/\r\n/g, "\n").split("\n");
  // the read may start inside a line: drop that part when the file was longer than the read
  if (Buffer.byteLength(r.value, "utf8") >= LOG_READ_BYTES) lines.shift();
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  let text = lines
    .slice(-LOG_TAIL_LINES)
    .map((l) => (l.length > LOG_LINE_MAX ? `${l.slice(0, LOG_LINE_MAX - 3)}...` : l))
    .join("\n");
  text = scrub(text).text;
  if (text.length > LOG_TAIL_MAX_CHARS) {
    const cut = text.slice(text.length - LOG_TAIL_MAX_CHARS);
    const nl = cut.indexOf("\n");
    text = nl >= 0 ? cut.slice(nl + 1) : cut;
  }
  return text;
}

/** the last non-empty lines of a log, one step each (a merger's and any other child's steps are its log lines) */
function logSteps(io: Io, file: string): string[] {
  const lines = logTail(io, file).split("\n").filter((l) => l.trim() !== "");
  return capSteps(lines.slice(-ACTIVITY_STEPS).map((l) => clean(l)));
}

/** one child as the machine sees it: a session by its pass (state and stream log), any other child by its log */
function childActivity(io: Io, p: Paths, rec: ChildRecord): ChildActivity {
  const spec = rec.spec;
  const running = rec.pid !== null && io.alive(rec.pid);
  const lastStart = rec.starts.length ? rec.starts[rec.starts.length - 1]! : null;
  if (spec?.kind === "session" && spec.account) {
    const f = sessionFiles(p, spec.hive, spec.account);
    const st = readSession(io, f);
    // a pass that was killed (a restart, a crash) leaves passStartedAt set: it is passing only while the child lives and no
    // pass has ended since it started (the same guard as passesRunning in cli.ts)
    const passing = running && st.passStartedAt !== null && st.passStartedAt !== undefined && (st.last === null || st.last.endedAt < st.passStartedAt);
    let steps: string[] = [];
    let branch: string | null = null;
    if (passing) {
      const raw = io.tail(f.log, ACTIVITY_TAIL_BYTES);
      if (raw.ok) {
        const got = passSteps(raw.value);
        steps = got.steps;
        branch = got.branch;
      }
    }
    const why = passing ? clean(st.passWhy ?? "a pass", 300) : null;
    return {
      id: rec.id,
      kind: rec.kind,
      hive: spec.hive,
      account: spec.account,
      project: spec.project ?? null,
      running,
      startedAt: passing ? st.passStartedAt! : lastStart,
      why,
      idle: passing ? null : clean(st.idleWhy ?? "no pass yet", 300),
      ref: refOf(why)?.slice(0, ACTIVITY_BRANCH_MAX) ?? null,
      branch,
      steps,
    };
  }
  const project = spec?.project ?? null;
  const why = clean(project ? `${rec.kind} for ${project}` : rec.kind, 300);
  return {
    id: rec.id,
    kind: rec.kind,
    hive: spec?.hive ?? null,
    account: spec?.account ?? null,
    project,
    running,
    startedAt: lastStart,
    why,
    idle: null,
    ref: refOf(why)?.slice(0, ACTIVITY_BRANCH_MAX) ?? null,
    branch: null,
    steps: logSteps(io, childLogFile(p, rec.id)),
  };
}

/** the agent-channel messages this machine holds from the last ACTIVITY_INBOX_MS, newest ACTIVITY_INBOX_MAX, from every hive */
export function inboxActivity(io: Io, p: Paths, now: number): InboxItem[] {
  const dir = dirname(p.inbox("x"));
  const names = io.list(dir);
  if (!names.ok) return [];
  const entries: InboxEntry[] = [];
  for (const n of names.value) {
    if (!n.endsWith(".inbox.json")) continue;
    const r = readJson<{ messages?: InboxEntry[] }>(io, join(dir, n));
    if (r.ok && Array.isArray(r.value?.messages)) entries.push(...r.value.messages);
  }
  return entries
    .filter((e) => e.recvAt >= now - ACTIVITY_INBOX_MS)
    .sort((a, b) => a.recvAt - b.recvAt)
    .map((e) => ({
      hive: e.hive,
      id: e.id,
      kind: e.kind,
      from: e.from,
      to: e.to,
      ref: e.ref,
      text: clean(e.text, ACTIVITY_INBOX_TEXT_MAX),
      at: e.recvAt,
    }))
    // the hub refuses an empty text: a message that is blank once cleaned is not sent
    .filter((x) => x.text !== "")
    .slice(-ACTIVITY_INBOX_MAX);
}

/** what this machine is doing now: every child (the newest ACTIVITY_MAX_CHILDREN), the log tails and the inbox */
export function buildActivity(io: Io, p: Paths, now: number = io.now()): MachineActivity {
  const records = readChildren(io, p);
  // the newest records are the ones at the end of the list
  const children = records.slice(-ACTIVITY_MAX_CHILDREN).map((rec) => childActivity(io, p, rec));
  // daemon.log and fires.log are machine-wide (hive null); a merger's log belongs to its hive
  const logFiles: { name: string; file: string; hive: string | null }[] = [
    { name: "daemon.log", file: p.daemonLog, hive: null },
    { name: "fires.log", file: firesLog(p), hive: null },
    ...records.filter((rec) => rec.kind === "merger").slice(-(ACTIVITY_MAX_LOGS - 2)).map((rec) => ({ name: basename(childLogFile(p, rec.id)), file: childLogFile(p, rec.id), hive: rec.spec?.hive ?? null })),
  ];
  const logs: LogTail[] = logFiles.slice(0, ACTIVITY_MAX_LOGS).map((l) => ({ name: l.name, text: logTail(io, l.file), hive: l.hive }));
  return { at: now, children, logs, inbox: inboxActivity(io, p, now) };
}
