// Live session state for the chat's context (issue #250): per account in a project, what its machine is running and doing,
// built only from what the hub already receives: usage beacons (running sessions, usage), the claims behind each ticket's state,
// the channel stream (last action) and which voice runners are connected. Nothing here is sent by a machine for this purpose.
import type { ProjectState, SessionRow } from "../shared/types.js";

const HEARTBEATS = new Set(["HELLO", "USAGE", "TICK"]);
const text = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 160);

/** every account of the project with its running sessions, the tickets it holds and its last non-heartbeat channel message */
export function sessionRows(p: ProjectState, runnerConnected?: (handle: string) => boolean | null): SessionRow[] {
  const lc = (h: string | null) => (h ?? "").toLowerCase();
  return (p.accounts ?? []).map((a) => {
    const mine = (p.tickets ?? []).filter((t) => lc(t.claimedBy) === lc(a.handle) || (!t.claimedBy && lc(t.assignee) === lc(a.handle)));
    const last = [...(p.stream ?? [])].reverse().find((m) => lc(m.from) === lc(a.handle) && !HEARTBEATS.has(m.type));
    return {
      handle: a.handle,
      role: a.role,
      active: a.active,
      online: a.online,
      runnerConnected: runnerConnected?.(a.handle) ?? null,
      running: a.usage?.agents ?? null,
      weeklyUsed: a.usage?.weekly ?? null,
      fiveHourUsed: a.usage?.fiveHour ?? null,
      lastSeenAgeSec: a.lastSeen === null ? null : Math.max(0, p.now - a.lastSeen),
      working: mine.map((t) => ({ number: t.number, title: text(t.title).slice(0, 100), state: t.state, pr: t.pr?.number ?? null })),
      lastAction: last ? { type: last.type, text: text(last.text), ageSec: Math.max(0, p.now - last.time) } : null,
    };
  });
}
