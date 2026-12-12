// Who is building what, and what is left to take (human claims, epic #488). Pure: no I/O, the caller passes each project's
// issues and derived tickets.
// - lanes: the Overview's lanes, one per switched-in account (shown empty too), then Humans (a ticket under a human claim).
// - board: the tickets in development (GLOSSARY.md), with who holds each.
// - available: the ready tickets to take, in the hive's order of work, each flagged when its Touches overlap a ticket in
//   development (the same file comparison triage uses for `conflict-risk`).
import { LANE_STATES, PRIORITIES, priorityOf, type Lane, type LaneCard, type Priority, type Ticket, type TicketState } from "../shared/types.js";
import type { GhIssue } from "./github.js";
import { foreignKey, parseDepRefs } from "./state.js";
import { isoToEpoch } from "./parse.js";

/** one project as the lanes, the board and the available list read it, in the hive's priority order */
export interface WorkProject {
  id: string;
  name: string;
  /** owner/name */
  repo: string;
  issues: GhIssue[];
  tickets: Ticket[];
  /** the hub's last GitHub read of this project succeeded: false means `issues` is empty or stale */
  read: boolean;
}

export interface LaneAccount {
  handle: string;
  displayName: string;
  /** switched in */
  active: boolean;
}

const lc = (s: string) => s.toLowerCase();
const inLane = (t: Ticket) => LANE_STATES.includes(t.state);

/**
 * The Overview lanes. An account's lane holds its tickets in development (queued, working, review blocked), and is shown
 * when the account is switched in, even empty, or when it still holds such a ticket. The Humans lane is always last and
 * names the member on each card. A ticket held by a login that is no account of the hive has no lane.
 */
export function lanes(accounts: LaneAccount[], projects: WorkProject[]): Lane[] {
  const cardOf = (p: WorkProject, t: Ticket, member: string | null): LaneCard => ({
    project: p.id,
    projectName: p.name,
    number: t.number,
    title: t.title,
    url: t.url,
    state: t.state,
    lastPush: t.lastPush,
    member,
  });
  const held = projects.flatMap((p) => p.tickets.filter((t) => inLane(t) && t.assignee).map((t) => ({ p, t })));
  const out: Lane[] = accounts
    .map((a) => ({
      kind: "account" as const,
      handle: a.handle,
      label: a.displayName || a.handle,
      active: a.active,
      cards: held.filter((h) => !h.t.human && lc(h.t.assignee!) === lc(a.handle)).map((h) => cardOf(h.p, h.t, null)),
    }))
    .filter((l) => l.active || l.cards.length > 0);
  out.push({
    kind: "humans",
    handle: null,
    label: "Humans",
    active: true,
    // a human claim with no assignee yet still shows: it is held, by a member not named
    cards: projects.flatMap((p) => p.tickets.filter((t) => inLane(t) && t.human).map((t) => cardOf(p, t, t.assignee))),
  });
  return out;
}

// ---- Touches ----

/**
 * The files a ticket says it touches: the backticked paths under its **Touches** heading, either on the heading's own line
 * (`**Touches:** `a`, `b``) or in the list below it. Paths are normalised (no leading `./` or `/`, no trailing `/`).
 */
export function parseTouches(body: string | null): string[] {
  if (!body) return [];
  const lines = body.split(/\r?\n/);
  // a heading (`## Touches`), bold (`**Touches**`, `**Touches:**`) or `Touches:`: not a prose line that starts with the word
  const at = lines.findIndex((l) => /^\s*(?:#+\s*touches\b|\*\*touches\b|touches\s*:)/i.test(l));
  if (at < 0) return [];
  const out: string[] = [];
  const take = (line: string) => {
    for (const m of line.matchAll(/`([^`]+)`/g)) out.push(normalise(m[1]!));
  };
  take(lines[at]!.replace(/^[^:]*touches[^`]*/i, ""));
  for (const line of lines.slice(at + 1)) {
    if (/^\s*$/.test(line)) {
      if (out.length) break;
      continue;
    }
    // a list item or a continuation of the heading's own line; anything else (a new heading or paragraph) ends the section
    if (!/^\s*(?:[-*]|\d+\.)\s/.test(line) && !/^\s+\S/.test(line)) break;
    take(line);
  }
  return [...new Set(out.filter(Boolean))];
}

const normalise = (p: string) => p.trim().replace(/^\.?\//, "").replace(/\/+$/, "");

/** two paths overlap when they are the same file, or one is a directory holding the other */
const pathsOverlap = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** the touches the two lists share (a directory counts as every file below it); each overlap is named by the narrower path */
export function touchesOverlap(a: string[], b: string[]): string[] {
  const out = new Set<string>();
  for (const x of a.map(normalise)) for (const y of b.map(normalise)) if (pathsOverlap(x, y)) out.add(x.length >= y.length ? x : y);
  return [...out].sort();
}

// ---- the board and the available list ----

export interface BoardEntry {
  project: string;
  projectName: string;
  number: number;
  title: string;
  url: string;
  /** the account's login, or the member's for a human claim; null when nobody is assigned */
  holder: string | null;
  human: boolean;
  state: TicketState;
  lastPush: number | null;
  pr: { number: number; url: string } | null;
  touches: string[];
}

export interface AvailableEntry {
  project: string;
  projectName: string;
  number: number;
  title: string;
  url: string;
  priority: Priority | null;
  /** an account it is assigned to but has no PR yet; null when nobody holds it. Unheld tickets come first. */
  assignee: string | null;
  /** epoch seconds the issue last changed (an assignment, a [CLAIM] comment): how fresh an assigned ticket is */
  updatedAt: number | null;
  touches: string[];
  /** tickets in development (same project) sharing a Touches path, with the shared paths */
  overlaps: { number: number; paths: string[] }[];
  conflictRisk: boolean;
}

const has = (i: GhIssue, label: string) => i.labels.some((l) => l.name === label);
const SKIP = ["epic", "verifying", "needs-info", "review-blocked", "ready-for-human", "needs-triage", "claimed-by-human"];

/** the tickets in development, in project order then ticket order */
export function board(projects: WorkProject[]): BoardEntry[] {
  return projects.flatMap((p) => {
    const body = new Map(p.issues.map((i) => [i.number, i.body]));
    return p.tickets
      .filter((t) => inLane(t) && (t.assignee || t.human))
      .sort((x, y) => x.number - y.number)
      .map((t) => ({
        project: p.repo,
        projectName: p.name,
        number: t.number,
        title: t.title,
        url: t.url,
        holder: t.assignee,
        human: t.human,
        state: t.state,
        lastPush: t.lastPush,
        pr: t.pr,
        touches: parseTouches(body.get(t.number) ?? null),
      }));
  });
}

/**
 * The tickets a member could take now: open `ready-for-agent`, not an epic, no PR, no open dependency, nobody under a human
 * claim. Those nobody holds come first, then the ones assigned to an account that has no PR yet. The hub reads no comments,
 * so it cannot tell an assigned ticket an account has started from one it has not: each carries `updatedAt`, and the member's
 * claim checks for the account's [CLAIM], its branch and its PR before it takes over. Within each, the hive's order of work: priority (unlabelled
 * counts as medium), then the project's place in the hive, then the oldest. `project` limits it to one repo.
 */
export function available(projects: WorkProject[], inDevelopment: BoardEntry[], project?: string): AvailableEntry[] {
  const open = new Set(projects.flatMap((p) => p.issues.filter((i) => !i.pull_request && (i.state ?? "open") === "open").map((i) => `${lc(p.repo)}#${i.number}`)));
  // a dependency nobody can read counts as open (hive-triage): an issue in a repo the hive does not list, or in a project the
  // hub has not read. Open issues are all the hub holds, so a read project's missing issue is closed.
  const readable = new Set(projects.filter((p) => p.read).map((p) => lc(p.repo)));
  const blocks = (repo: string, key: string) => open.has(key) || !readable.has(repo);
  const rows = projects.flatMap((p, place) =>
    project && lc(p.repo) !== lc(project)
      ? []
      : p.issues
          .filter((i) => !i.pull_request && (i.state ?? "open") === "open" && has(i, "ready-for-agent") && !SKIP.some((l) => has(i, l)))
          .filter((i) => !p.tickets.some((t) => t.number === i.number && t.pr))
          .filter((i) => !parseDepRefs(`${i.title}\n${i.body ?? ""}`, i.number, p.repo).some((d) => (typeof d === "number" ? blocks(lc(p.repo), `${lc(p.repo)}#${d}`) : blocks(lc(d.repo), foreignKey(d)))))
          .map((i) => {
            const touches = parseTouches(i.body);
            const t = p.tickets.find((x) => x.number === i.number);
            return {
              place,
              created: isoToEpoch(i.created_at) ?? Number.MAX_SAFE_INTEGER,
              entry: {
                project: p.repo,
                projectName: p.name,
                number: i.number,
                title: i.title,
                url: i.html_url,
                priority: priorityOf(i.labels.map((l) => l.name)),
                assignee: i.assignees[0]?.login ?? null,
                updatedAt: isoToEpoch(i.updated_at),
                touches,
                overlaps: inDevelopment
                  .filter((b) => lc(b.project) === lc(p.repo) && b.number !== i.number)
                  .map((b) => ({ number: b.number, paths: touchesOverlap(touches, b.touches) }))
                  .filter((o) => o.paths.length > 0),
                conflictRisk: t?.conflictRisk ?? has(i, "conflict-risk"),
              } satisfies AvailableEntry,
            };
          }),
  );
  const prio = (e: AvailableEntry) => PRIORITIES.indexOf(e.priority ?? "medium");
  return rows
    .sort(
      (a, b) =>
        Number(!!a.entry.assignee) - Number(!!b.entry.assignee) || prio(a.entry) - prio(b.entry) || a.place - b.place || a.created - b.created || a.entry.number - b.entry.number,
    )
    .map((r) => r.entry);
}
