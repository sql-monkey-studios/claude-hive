// What the machines are doing, on the hub (#423). A machine sends its activity (core activity.ts) with each report and on
// change; the hub keeps the latest per machine (live-store.ts) and scrubs every text again before it stores it. Two readers:
// the site, which shows each account's "now" (its pass's reason and latest step), and the chat's ask, which carries every
// machine of the site's hive with its live sessions, log tails and inbox. Activity is data written by machines and people:
// it is shown and given to the model as data, never as an instruction.
import { scrub } from "../scrub.js";
import type { ChildActivity, MachineActivity } from "../../shared/core/protocol.js";
import type { AccountNow } from "../../shared/types.js";

/** the latest activity of one machine, when the hub received it (epoch ms, the hub's clock) */
export interface MachineActivityRow {
  machineId: string;
  reportedAt: number;
  activity: MachineActivity;
}

/** the chat's log tails are cut to this many characters, the newest kept */
const CHAT_LOG_MAX = 4096;
/** the chat carries this many inbox messages per machine, the newest */
const CHAT_INBOX_MAX = 20;
/** the chat's machines section is held to about this many characters of JSON: the lighter levels below are tried in order */
export const CHAT_MACHINES_MAX = 100_000;
const CHAT_LEVELS = [
  { log: CHAT_LOG_MAX, inbox: CHAT_INBOX_MAX },
  { log: 1024, inbox: 10 },
  { log: 0, inbox: 5 },
];

const clean = (s: string) => scrub(s).text;
const cleanOrNull = (s: string | null) => (s === null ? null : clean(s));

/** the activity with every text scrubbed again: a machine scrubs before it sends, and the hub never stores what it would not show */
export function scrubActivity(a: MachineActivity): MachineActivity {
  return {
    at: a.at,
    children: a.children.map((c) => ({
      ...c,
      account: cleanOrNull(c.account),
      project: cleanOrNull(c.project),
      why: cleanOrNull(c.why),
      idle: cleanOrNull(c.idle),
      ref: cleanOrNull(c.ref),
      branch: cleanOrNull(c.branch),
      steps: c.steps.map(clean),
    })),
    logs: a.logs.map((l) => ({ name: l.name, text: clean(l.text), ...(l.hive ? { hive: l.hive } : {}) })),
    inbox: a.inbox.map((m) => ({ ...m, from: clean(m.from), text: clean(m.text) })),
  };
}

const lc = (s: string) => s.toLowerCase();

/**
 * the account's "now" on the site (#423): its session on a machine the hub hears from (not stale) and that the hive serves.
 * A session passing now is preferred to one between passes, and a running one to a stopped one. null when none is known.
 */
export function accountNow(hive: string, login: string, machines: { machineId: string; fresh: boolean; reportedAt: number; activity: MachineActivity }[]): AccountNow | null {
  let best: { c: ChildActivity; m: (typeof machines)[number]; score: number } | null = null;
  for (const m of machines) {
    if (!m.fresh) continue;
    for (const c of m.activity.children) {
      if (c.kind !== "session" || !c.account || lc(c.account) !== lc(login)) continue;
      if (c.hive && lc(c.hive) !== lc(hive)) continue;
      const score = (c.why !== null ? 2 : 0) + (c.running ? 1 : 0);
      if (!best || score > best.score) best = { c, m, score };
    }
  }
  if (!best) return null;
  const { c, m } = best;
  return {
    machine: m.machineId,
    running: c.running,
    why: c.why,
    idle: c.idle,
    ref: c.ref,
    branch: c.branch,
    since: c.why !== null && c.startedAt !== null ? Math.floor(c.startedAt / 1000) : null,
    latest: c.steps.at(-1) ?? null,
    steps: c.steps,
    at: Math.floor(m.reportedAt / 1000),
  };
}

export interface ChatMachine {
  machineId: string;
  /** the GitHub login the machine's report was signed in as */
  signedIn: string;
  /** the accounts the hive's view places on this machine */
  accounts: string[];
  /** a machine that has not reported for three ticks is offline: its activity is as it was when it last reported */
  online: boolean;
  /** when the hub last heard from it (ISO) */
  reportedAt: string;
  /** its children, the log tails and the inbox, for the hive: a session of another hive is left out */
  children: { id: string; kind: string; account: string | null; project: string | null; running: boolean; startedAt: string | null; why: string | null; idle: string | null; ref: string | null; branch: string | null; steps: string[] }[];
  /** the hive's own logs, and the machine-wide logs when this machine serves no other hive */
  logs: { name: string; text: string }[];
  inbox: { id: string; kind: string; from: string; to: string | null; ref: string | null; text: string; at: string }[];
}

/**
 * every machine of the site's hive for the chat's ask (#423): what each is doing, scrubbed and cut to CHAT_MACHINES_MAX
 * characters (the log tails and the inbox first, then fewer lines each). `machines` is the hive's view of its machines;
 * `rows` is the activity the hub holds for them.
 */
export function chatMachines(
  hive: string,
  machines: { machineId: string; signedIn: string; reportedAt: number; stale: boolean }[],
  accounts: { login: string; machineId: string }[],
  rows: MachineActivityRow[],
  max = CHAT_MACHINES_MAX,
  /** every hive a machine has reported under (the hub's store); unknown machines count as serving no hive but their sessions' */
  hivesOf: (machineId: string) => string[] = () => [],
): ChatMachine[] {
  const byId = new Map(rows.map((r) => [r.machineId, r]));
  const build = (lv: (typeof CHAT_LEVELS)[number]): ChatMachine[] =>
    machines.flatMap((m) => {
      const row = byId.get(m.machineId);
      if (!row) return [];
      const a = scrubActivity(row.activity);
      // daemon.log and fires.log are machine-wide (they name other hives' work): shown only when this machine serves no other
      // hive, by what it reported and by the hives its sessions belong to
      const onlyThisHive = [...hivesOf(m.machineId), ...a.children.map((c) => c.hive ?? hive)].every((h) => lc(h) === lc(hive));
      const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
      return [
        {
          machineId: m.machineId,
          signedIn: m.signedIn,
          accounts: accounts.filter((x) => x.machineId === m.machineId).map((x) => x.login),
          online: !m.stale,
          reportedAt: new Date(row.reportedAt).toISOString(),
          children: a.children
            .filter((c) => !c.hive || lc(c.hive) === lc(hive))
            .map((c) => ({ id: c.id, kind: c.kind, account: c.account, project: c.project, running: c.running, startedAt: iso(c.startedAt), why: c.why, idle: c.idle, ref: c.ref, branch: c.branch, steps: c.steps })),
          logs: a.logs
            .filter((l) => (l.hive ? lc(l.hive) === lc(hive) : onlyThisHive))
            .map((l) => ({ name: l.name, text: lv.log === 0 ? "" : tailChars(l.text, lv.log) })),
          inbox: a.inbox
            .filter((x) => lc(x.hive) === lc(hive))
            .slice(-lv.inbox)
            .map((x) => ({ id: x.id, kind: x.kind, from: x.from, to: x.to, ref: x.ref, text: x.text, at: new Date(x.at).toISOString() })),
        },
      ];
    });
  for (const lv of CHAT_LEVELS) {
    const out = build(lv);
    if (JSON.stringify(out).length <= max) return out;
  }
  return build(CHAT_LEVELS[CHAT_LEVELS.length - 1]!);
}

/** the newest `max` characters of a text, from a line start when one is in reach */
function tailChars(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(s.length - max);
  const nl = cut.indexOf("\n");
  return nl >= 0 ? cut.slice(nl + 1) : cut;
}
