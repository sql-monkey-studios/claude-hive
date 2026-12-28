// Derives a project's dashboard from its roster, open issues/PRs and channel messages. Pure: no I/O, `now` passed in.
// Mirrors the hive scripts' rules: online = HELLO/USAGE within 1 h (hive.sh), claims = CLAIM without RELEASE in 24 h
// (hive-msg.sh claimed), triagemaster = the one rule in shared/tmliveness.ts (issue #185) over the roster's order of accounts
// that are in (the studio's triagemaster queue; without a studio, the roster is in SUCCESSION_RANK order).
import { PRIORITIES, STUDIO_SETTINGS_DEFAULTS, priorityOf, type StudioSettings } from "../shared/types.js";
import type { AccountLimits, AccountState, ChannelMessage, Epic, EpicTicket, Gate, IntakeStatus, IssueRef, PriorDecision, ProjectProgress, DecisionBlock, DecisionItem, Merge, ProjectState, PullRequest, SourceStatus, Ticket, TicketState } from "../shared/types.js";
import type { Account, GhIssue } from "./github.js";
import { hasPriorLine, parseRef, priorRefs, sameScope, similar, type SettledItem } from "../shared/core/settled.js";
import { parseDecisionBlock, type DecisionRead } from "./decision-block.js";
import { FEEDBACK_TYPES } from "./feedback.js";
import { isoToEpoch, linkedIssues, parseTm, parseUsage } from "./parse.js";
import { tmHolder, type TmFacts } from "../shared/tmliveness.js";
import { foreignKey, parseDepRefs, parseDeps, parseForeignDeps, sameRepo, type Dep, type ForeignDep } from "../shared/core/deps.js";

const HOUR = 3600;
const DAY = 24 * HOUR;
const STREAM_MAX = 300;

export interface StateInput {
  id: string;
  name: string;
  repo: string;
  now: number;
  accounts: Account[];
  issues: GhIssue[];
  merges?: Merge[];
  epics?: GhIssue[];
  /** GitHub blocked-by links per epic */
  epicLinks?: Map<number, Dep[]>;
  /** open issues and epics in other hive projects that wait on this project's issues, by issue number (store.ts) */
  foreignWaiting?: Map<number, number>;
  /** plain tickets the epics depend on */
  gates?: Gate[];
  /** each open question's newest decision block, read from its comments (store.ts); missing: none yet */
  decisionReads?: Map<number, DecisionRead>;
  /** every entry of the hive's settled log, as last read (settled-site.ts SettledSite.peek, #565); missing: the panel shows no prior decisions */
  settled?: SettledItem[];
  /** the Discord bug-channel intake of this project (discord.ts); null or missing: the site shows no intake line */
  intake?: IntakeStatus | null;
  /** channel messages from the last 24 h, oldest first */
  recent: ChannelMessage[];
  /** the newest message per sender and type, any age */
  latest: ChannelMessage[];
  /** each account's own stops (the studio limits file); without it only the hive.conf handoff levels apply */
  limits?: (handle: string) => AccountLimits;
  /** studio settings (reset_spend_hours, offline_hours); defaults without */
  settings?: StudioSettings;
  /** handle -> epoch seconds of its newest tick the hub recorded (hive-tm-tick.sh over its voice runner); null = none */
  ticks?: (handle: string) => number | null;
  sources: { github: SourceStatus; channel: SourceStatus; hive?: SourceStatus };
  /**
   * the new hive (sitehive.ts), when the site shows one: its accounts, elected TM, open FIREs and events replace what
   * the old channel said; a ticket is in dev when it is assigned (the TM assigns, the holder claims on the issue)
   */
  site?: { accounts: AccountState[]; tm: string | null; fires: ChannelMessage[]; events: ChannelMessage[] };
}

const has = (i: GhIssue, label: string) => i.labels.some((l) => l.name === label);

export function triagemaster(
  accounts: Account[],
  latest: ChannelMessage[],
  now: number,
  limits?: (handle: string) => AccountLimits,
  settings: StudioSettings = STUDIO_SETTINGS_DEFAULTS,
  ticks?: (handle: string) => number | null,
): string | null {
  return tmHolder(tmFacts(accounts, latest, now, limits, settings, ticks)).holder;
}

/**
 * The facts the one triagemaster rule (shared/tmliveness.ts, issue #185) runs on, as the hub sees them. The scripts build
 * the same facts from the same channel (hive-env.sh hive_tm_facts). Per account that is in, in queue order:
 * - heard: its newest channel message of any type;
 * - tick: its newest tick, the hub's own record (`ticks`, sent over its voice runner's socket) or a channel TICK, whichever is newer;
 * - stopUntil: from its last usage report (see stopUntil);
 * - repoAccess: false when that report says repo_access=0 (#242).
 * Plus the newest unexpired #hive failover takeover ("TM <h> until failover <exp>").
 */
export function tmFacts(
  accounts: Account[],
  latest: ChannelMessage[],
  now: number,
  limits?: (handle: string) => AccountLimits,
  settings: StudioSettings = STUDIO_SETTINGS_DEFAULTS,
  ticks?: (handle: string) => number | null,
): TmFacts {
  const lc = (h: string) => h.toLowerCase();
  const queue = accounts.map((a) => {
    const mine = latest.filter((m) => lc(m.from) === lc(a.handle));
    const heard = mine.length ? Math.max(...mine.map((m) => m.time)) : null;
    // the hub is the one source of truth (owner 2026-12-01): a lease is a tick that reached the hub over the account's own runner.
    // A channel TICK (ntfy) no longer counts: a machine whose runner is down steps down (hive-succession.sh), so the hub must not
    // keep the role there. With no hub tick record at all (a hub test or an old caller), channel TICKs still count.
    const hubTick = ticks ? ticks(a.handle) : undefined;
    const chTick = ticks ? [] : mine.filter((m) => m.type === "TICK").map((m) => m.time);
    const all = [...chTick, ...(hubTick === null || hubTick === undefined ? [] : [hubTick])];
    const report = mine.filter((m) => m.type === "USAGE").sort((x, y) => y.time - x.time)[0];
    return {
      handle: a.handle,
      heard,
      tick: all.length ? Math.max(...all) : null,
      stopUntil: report ? stopUntil(report.text, now, limits?.(a.handle), settings) : 0,
      // (#242) its newest beacon says repo_access=0: not eligible; no field (an old install) is no fact
      ...(report && parseUsage(report.text).repoAccess === false ? { repoAccess: false } : {}),
    };
  });
  const takeover = latest
    .filter((m) => m.type === "TM")
    .map((m) => ({ m, tm: parseTm(m.text) }))
    .filter((x) => x.tm?.failover && x.tm.until !== null && x.tm.until > now)
    .sort((a, b) => b.m.time - a.m.time)[0];
  return { now, queue, takeover: takeover ? { holder: takeover.tm!.holder, at: takeover.m.time, until: takeover.tm!.until! } : null };
}

/**
 * When an account's stop lifts, from its last usage report: 0 when it is at none (a window whose reset has passed counts as
 * fresh). The same stops as taking tickets, and as the scripts' hive_tm_stop:
 * - 5-hour at or over its own 5h stop, until the 5h reset;
 * - weekly at 100%, until the weekly reset;
 * - weekly at or over its own weekly stop with the reset more than reset_spend_hours away, until reset_spend_hours before it.
 * A stop with no reset time reads as -1 (stopped, lift unknown).
 */
export function stopUntil(text: string, now: number, own?: AccountLimits, settings: StudioSettings = STUDIO_SETTINGS_DEFAULTS): number {
  const u = parseUsage(text);
  let until = 0;
  const r5 = isoToEpoch(u.fiveHourReset ?? undefined) ?? Infinity;
  if (u.fiveHour !== null && u.fiveHour >= Math.min(own?.fiveHour ?? 100, 100) && r5 > now) until = r5;
  if (u.weekly !== null) {
    const rw = isoToEpoch(u.weeklyReset ?? undefined) ?? Infinity;
    if (rw > now) {
      if (u.weekly >= 100) until = Math.max(until, rw);
      else if (u.weekly >= (own?.weekly ?? 100) && rw - now > settings.resetSpendHours * HOUR) until = Math.max(until, rw - settings.resetSpendHours * HOUR);
    }
  }
  return until === Infinity ? -1 : until;
}

/** issue number -> handle holding a CLAIM on it (newest claim wins; a RELEASE by the claimer clears it) */
export function claims(recent: ChannelMessage[], now: number): Map<number, string> {
  const out = new Map<number, string>();
  for (const m of recent) {
    if (m.time + DAY < now) continue;
    const n = Number(m.text.trim().split(/\s+/)[0]?.replace(/^#/, ""));
    if (!Number.isInteger(n) || n <= 0) continue;
    if (m.type === "CLAIM") out.set(n, m.from);
    else if (m.type === "RELEASE" && out.get(n) === m.from) out.delete(n);
  }
  return out;
}

/** issue number -> its first assignee, for open tickets (the new hive: the TM assigns, and only the assignee works it) */
export function assigneeClaims(issues: GhIssue[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const i of issues) if (!i.pull_request && i.state !== "closed" && i.assignees[0]) out.set(i.number, i.assignees[0].login);
  return out;
}

const STATE_ORDER: TicketState[] = ["review blocked", "working", "in review", "review passed", "queued"];
// unlabelled counts as medium (grill R4)
const prio = (t: Ticket) => PRIORITIES.indexOf(t.priority ?? "medium");

export function tickets(issues: GhIssue[], claimMap: Map<number, string>): Ticket[] {
  const prs = issues.filter((i) => i.pull_request);
  const prFor = new Map<number, GhIssue>();
  for (const pr of prs) for (const n of linkedIssues(`${pr.title}\n${pr.body ?? ""}`)) if (!prFor.has(n)) prFor.set(n, pr);
  const out: Ticket[] = [];
  for (const i of issues) {
    if (i.pull_request) continue;
    const pr = prFor.get(i.number);
    const claimedBy = claimMap.get(i.number) ?? null;
    // an epic has its own view, and a `verifying` ticket is done but for the hub's live check (#457): neither is work in flight
    if (has(i, "epic") || (has(i, "verifying") && !has(i, "fix-failed"))) continue;
    if (!pr && !claimedBy && !has(i, "ready-for-agent")) continue;
    const human = has(i, "claimed-by-human");
    // a member's draft PR is ignored by the hive (epic #488): the ticket stays in the member's hands, not in review
    const live = pr && !(human && pr.draft);
    let state: TicketState = "queued";
    if (live) state = has(pr, "review-blocked") ? "review blocked" : has(pr, "review-passed") ? "review passed" : "in review";
    else if (claimedBy) state = "working";
    const p = priorityOf(i.labels.map((l) => l.name));
    out.push({
      number: i.number,
      title: i.title,
      url: i.html_url,
      priority: p,
      assignee: i.assignees[0]?.login ?? null,
      claimedBy,
      state,
      pr: pr ? { number: pr.number, url: pr.html_url } : null,
      conflictRisk: has(i, "conflict-risk"),
      human,
      lastPush: isoToEpoch((pr ?? i).updated_at) ?? null,
    });
  }
  return out.sort(
    (a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || prio(a) - prio(b) || a.number - b.number,
  );
}

const PR_ORDER: PullRequest["state"][] = ["review blocked", "review passed", "awaiting review"];

export function pullRequests(issues: GhIssue[]): PullRequest[] {
  return issues
    .filter((i) => i.pull_request)
    .map((i) => ({
      number: i.number,
      title: i.title,
      url: i.html_url,
      author: i.user?.login ?? null,
      state: (has(i, "review-blocked") ? "review blocked" : has(i, "review-passed") ? "review passed" : "awaiting review") as PullRequest["state"],
      draft: !!i.draft,
      updatedAt: i.updated_at ? isoToEpoch(i.updated_at) : null,
      issues: linkedIssues(`${i.title}\n${i.body ?? ""}`),
    }))
    .sort((a, b) => PR_ORDER.indexOf(a.state) - PR_ORDER.indexOf(b.state) || a.number - b.number);
}

export function issueRef(i: GhIssue): IssueRef {
  return { number: i.number, title: i.title, url: i.html_url, labels: i.labels.map((l) => l.name) };
}

const DISCORD_ID = /Discord message:\s*(\d{5,})/i;
const SOURCE = /Source:\s*([^,\n]+?)\s+in\s+#([\w-]+)/i;
const QUOTED = /[“"]([^”"\n]{8,600})[”"]/;
/**
 * an in-game report's body (feedback.ts, in discord.ts intakeBody's shape): the player's words, between its Type/Build lines
 * and the game state or intakeBody's closing line. Anchored to the start of the body, so the game state is never picked up
 */
const IN_GAME = new RegExp(
  `^Discord message:[^\\n]*\\n\\nSource:[^\\n]*\\n\\nType: (?:${FEEDBACK_TYPES.join("|")})\\n(?:Build: [^\\n]*\\n)?\\n([\\s\\S]*?)\\n\\n(?:Context:\\n|A message is a player's report)`,
);
/**
 * the FIRST line of an issue the hub filed from a recorded call's notes (#483, calls.ts). Anchored to the start of the
 * body, so a quote or a pasted line further down never makes an issue look like one
 */
export const CALL_NOTES = /^\s*Call notes:\s*([\w.-]+\/[\w.-]+)#(\d+)/i;
/** the placeholder line a call item holds when its repo is public and the detail stays on the private notes (calls.ts itemBody) */
const NO_DETAIL = /^(?:\(details are in the (?:private )?call notes|A (?:ticket|decision) the triagemaster proposed from a recorded dev call|Possibly related:)/i;
const FROM_CALL = /From the call:\s*\n+~~~text\n([\s\S]*?)\n~~~/;
const NOTES_URL = /Source:[^\n]*?,\s*(https:\/\/github\.com\/\S+)/i;

/** the transcript lines and call-notes link a call item's body carries (calls.ts itemBody) */
export function callSource(body: string): { quotes: string[]; notesUrl: string | null } {
  const text = body.replace(/\r\n/g, "\n");
  const quotes = (FROM_CALL.exec(text)?.[1] ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return { quotes, notesUrl: NOTES_URL.exec(text)?.[1] ?? null };
}

/**
 * How many open issues and epics wait on each issue: a dependency named in their title or body, or a GitHub blocked-by
 * link (epics only, from the store's readDeps). Closed issues and pull requests wait on nothing.
 */
export function waitingOn(issues: GhIssue[], links: Map<number, Dep[]> = new Map(), repo?: string, foreign: Map<number, number> = new Map()): Map<number, number> {
  const out = new Map(foreign);
  for (const i of issues) {
    if (i.pull_request || i.state === "closed") continue;
    for (const n of depsOf(i, links.get(i.number), repo)) out.set(n, (out.get(n) ?? 0) + 1);
  }
  return out;
}

const priorOf = (it: SettledItem): PriorDecision => ({ ref: it.ref, date: it.entry.decidedOn, question: it.entry.question, answer: it.entry.answer, current: it.status === "current" });

/**
 * The settled log beside a question's block (#565 TD10). A block with a `Prior decision:` line gets `priorShown`, the entry it
 * cites, as it stands now, and never a hint. A block without one gets `prior` when its question looks like a current entry of
 * this project or the hive (`similar` in hint mode, best match): never a replaced or retracted one, never another project's.
 */
function settledNotes(block: DecisionBlock | null, settled: SettledItem[] | undefined, repo: string | undefined): { prior?: DecisionItem["prior"]; priorShown?: PriorDecision } {
  if (!block || !settled?.length) return {};
  const text = [block.context, block.recommended, ...block.options].join("\n");
  if (hasPriorLine(text)) {
    for (const ref of priorRefs(text)) {
      const p = parseRef(ref);
      const hit = p && settled.find((s) => s.ref === ref || (sameScope(s.scope, p.scope) && s.entry.id === p.id));
      if (hit) return { priorShown: priorOf(hit) };
    }
    return {};
  }
  const near = similar(block.question, settled.filter((s) => s.scope === "hive" || (repo !== undefined && sameScope(s.scope, repo))), "hint")[0];
  return near ? { prior: { ...priorOf(near), current: true } } : {};
}

/**
 * What waits on a human: open ready-for-human issues, and needs-triage issues filed from a Discord report or a recorded
 * call's notes. Most blocking
 * first (waitingOn), then the one waiting longest, then by number.
 */
export function decisionItems(
  issues: GhIssue[],
  opts: { links?: Map<number, Dep[]>; reads?: Map<number, DecisionRead>; repo?: string; foreignWaiting?: Map<number, number>; settled?: SettledItem[] } = {},
): DecisionItem[] {
  const waiting = waitingOn(issues, opts.links, opts.repo, opts.foreignWaiting);
  return issues
    .filter((i) => !i.pull_request && (i.state ?? "open") === "open")
    .flatMap((i): DecisionItem[] => {
      const body = i.body ?? "";
      const labels = i.labels.map((l) => l.name);
      const base = { number: i.number, title: i.title, url: i.html_url, labels, blocking: waiting.get(i.number) ?? 0 };
      const opened = isoToEpoch(i.created_at);
      // an epic waiting on a human is a decision too (#427: the TM writes blocks on the most-blocking epics first)
      if (has(i, "epic") && !has(i, "ready-for-human")) return [];
      if (has(i, "ready-for-human")) {
        const first = body.split(/\n\s*\n/).map((p) => p.trim()).find(Boolean) ?? "";
        const read = opts.reads?.get(i.number);
        if (read?.answered) return [];
        return [{ ...base, kind: "question", author: i.user?.login ?? null, channel: null, quote: first.replace(/\s+/g, " ").slice(0, 400), discordId: null, block: read?.block ?? null, waitingSince: read?.at ?? opened, ...(read?.hubRaised ? {} : settledNotes(read?.block ?? null, opts.settled, opts.repo)) }];
      }
      // "approved" is a report a member approved before the hub relabelled it itself: the triagemaster has it
      // a suggestion is a Discord report (intake, feedback) or an item the triagemaster filed from a recorded call (#483)
      // never a `verifying` ticket: the hub's `needs-triage` on one asks the triagemaster, not a member (#710)
      const triage = has(i, "needs-triage") && !has(i, "approved") && !has(i, "ready-for-agent") && !has(i, "verifying");
      // a call item is checked first: its body holds model-written text, which must never pass as a Discord report
      const call = triage ? CALL_NOTES.exec(body) : null;
      const id = triage && !call ? DISCORD_ID.exec(body) : null;
      if (!id && !call) return [];
      const src = SOURCE.exec(body);
      const firstPara = body
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .find((p) => p && !DISCORD_ID.test(p) && !CALL_NOTES.test(p) && !/^source:/i.test(p) && !NO_DETAIL.test(p));
      const inGame = IN_GAME.exec(body.replace(/\r\n/g, "\n"))?.[1];
      const quote = (inGame ?? QUOTED.exec(body)?.[1] ?? firstPara ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
      if (call) {
        // a decision the call settled carries a decision block (#537): it shows like any other decision, with its options and
        // recommendation. A ticket stays an approve / decline suggestion. Both show the transcript lines they came from.
        const block = parseDecisionBlock(body);
        const from = { author: src?.[1]?.trim() ?? null, channel: src?.[2] ?? null, quote, discordId: null, waitingSince: opened, call: callSource(body) };
        return [block ? { ...base, ...from, kind: "question", block, ...settledNotes(block, opts.settled, opts.repo) } : { ...base, ...from, kind: "suggestion", block: null }];
      }
      return [{ ...base, kind: "suggestion", author: src?.[1]?.trim() ?? null, channel: src?.[2] ?? null, quote, discordId: id?.[1] ?? null, block: null, waitingSince: opened }];
    })
    .sort((a, b) => b.blocking - a.blocking || (a.waitingSince ?? Number.MAX_SAFE_INTEGER) - (b.waitingSince ?? Number.MAX_SAFE_INTEGER) || a.number - b.number);
}

// What a ticket waits on is read by core/src/shared/deps.ts (#556), so the core's wake gate reads it the same way.
export { foreignKey, parseDepRefs, parseDeps, parseForeignDeps, sameRepo, type Dep, type ForeignDep };

/** what an issue waits on: parsed from its title and body, plus GitHub blocked-by links */
function splitDeps(i: GhIssue, links?: Dep[], repo?: string): { same: number[]; foreign: ForeignDep[] } {
  const all = [...parseDepRefs(`${i.title}\n${i.body ?? ""}`, i.number, repo), ...(links ?? [])];
  const same = new Set<number>();
  const foreign = new Map<string, ForeignDep>();
  for (const d of all) {
    if (typeof d === "number") {
      if (d !== i.number) same.add(d);
    } else if (repo && sameRepo(d.repo, repo)) {
      if (d.number !== i.number) same.add(d.number);
    } else foreign.set(foreignKey(d), { repo: d.repo.toLowerCase(), number: d.number });
  }
  return { same: [...same].sort((a, b) => a - b), foreign: [...foreign.values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number) };
}

const depsOf = (i: GhIssue, links?: Dep[], repo?: string) => splitDeps(i, links, repo).same;

export function toEpics(issues: GhIssue[], inFlight: Set<number> = new Set(), links: Map<number, Dep[]> = new Map(), gates: Gate[] = [], repo?: string): Epic[] {
  const closed = new Set(issues.filter((i) => i.state === "closed").map((i) => i.number));
  const epicNums = new Set(issues.map((i) => i.number));
  const gateDone = new Map(gates.filter((g) => !g.repo).map((g) => [g.number, g.done]));
  const foreignDone = new Map(gates.filter((g) => g.repo).map((g) => [foreignKey({ repo: g.repo!, number: g.number }), g.done]));
  const done = (n: number) => (epicNums.has(n) ? closed.has(n) : gateDone.get(n) ?? false);
  return issues
    .map((i) => {
      const isClosed = i.state === "closed";
      const total = i.sub_issues_summary?.total ?? 0;
      const completed = i.sub_issues_summary?.completed ?? 0;
      const { same: deps, foreign } = splitDeps(i, links.get(i.number), repo);
      return {
        number: i.number,
        title: i.title.replace(/^\s*epic\s*[:\-]\s*/i, ""),
        url: i.html_url,
        closed: isClosed,
        total,
        completed,
        percent: isClosed ? 100 : total > 0 ? Math.round((completed / total) * 100) : 0,
        active: !isClosed && inFlight.has(i.number),
        deps,
        foreign: foreign.map(foreignKey),
        locked: !isClosed && (deps.some((n) => !done(n)) || foreign.some((f) => !(foreignDone.get(foreignKey(f)) ?? false))),
      };
    })
    .sort((a, b) => a.number - b.number);
}

/** the plain tickets (not epics) the epics depend on */
export function gateNumbers(epics: GhIssue[], links: Map<number, Dep[]> = new Map(), repo?: string): number[] {
  const epicNums = new Set(epics.map((e) => e.number));
  return [...new Set(epics.flatMap((e) => depsOf(e, links.get(e.number), repo)))].filter((n) => !epicNums.has(n)).sort((a, b) => a - b);
}

/** the issues in other repos the epics depend on */
export function foreignGates(epics: GhIssue[], links: Map<number, Dep[]> = new Map(), repo?: string): ForeignDep[] {
  const out = new Map<string, ForeignDep>();
  for (const e of epics) for (const f of splitDeps(e, links.get(e.number), repo).foreign) out.set(foreignKey(f), f);
  return [...out.values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
}

/** the foreign dependencies of any issue (the cross-repo waiting counts of the store) */
export const foreignDepsOf = (i: GhIssue, repo?: string): ForeignDep[] => splitDeps(i, undefined, repo).foreign;

/** an epic's sub-issues as a tree: who waits on whom, and what can start now */
export function epicTickets(subs: GhIssue[], inFlight: Set<number>, links: Map<number, Dep[]> = new Map(), repo?: string, foreignDone: Map<string, boolean> = new Map()): EpicTicket[] {
  const nums = new Set(subs.map((s) => s.number));
  const open = new Set(subs.filter((s) => s.state !== "closed").map((s) => s.number));
  return subs
    .map((s) => {
      const { same: all, foreign } = splitDeps(s, links.get(s.number), repo);
      const deps = all.filter((n) => nums.has(n));
      const closed = s.state === "closed";
      const prio = priorityOf(s.labels.map((l) => l.name));
      return {
        number: s.number,
        title: s.title,
        url: s.html_url,
        // an issue in another repo that is not known to be closed keeps the ticket waiting
        state: closed ? "done" : inFlight.has(s.number) ? "active" : deps.some((n) => open.has(n)) || foreign.some((f) => !foreignDone.get(foreignKey(f))) ? "locked" : "ready",
        deps,
        external: all.filter((n) => !nums.has(n)),
        foreign: foreign.map(foreignKey),
        assignee: s.assignees[0]?.login ?? null,
        priority: prio ?? null,
      } satisfies EpicTicket;
    })
    .sort((a, b) => a.number - b.number);
}

export function progressOf(id: string, name: string, epics: Epic[]): ProjectProgress {
  return {
    id,
    name,
    percent: epics.length ? Math.round(epics.reduce((n, e) => n + e.percent, 0) / epics.length) : 0,
    epics: epics.length,
    done: epics.filter((e) => e.percent === 100).length,
    underway: epics.filter((e) => e.percent < 100 && (e.percent > 0 || e.active)).length,
  };
}

/** merges as activity-feed entries */
export const mergeEvents = (merges: Merge[]): ChannelMessage[] =>
  merges.map((m) => ({ id: `merge-${m.number}`, time: m.mergedAt, from: m.author ?? "", type: "MERGE", text: `#${m.number} ${m.title}` }));

/** the activity feed covers this long: as far back as the merges go */
export const ACTIVITY_S = 7 * DAY;

export function deriveState(s: StateInput): ProjectState {
  if (s.site) return deriveSiteState(s, s.site);
  const tm = triagemaster(s.accounts, s.latest, s.now, s.limits, s.settings, s.ticks);
  const accounts: AccountState[] = s.accounts.map((a) => {
    const mine = s.latest.filter((m) => m.from === a.handle);
    const seen = mine.filter((m) => m.type === "HELLO" || m.type === "USAGE").map((m) => m.time);
    const lastSeen = seen.length ? Math.max(...seen) : null;
    const usageMsg = mine.find((m) => m.type === "USAGE");
    return {
      handle: a.handle,
      displayName: a.displayName,
      role: a.handle === tm ? "triagemaster" : "dev",
      lastSeen,
      online: lastSeen !== null && s.now - lastSeen <= HOUR,
      active: null,
      usage: usageMsg ? parseUsage(usageMsg.text) : null,
    };
  });
  const day = s.recent.filter((m) => m.time + DAY >= s.now);
  const flight = tickets(s.issues, claims(day, s.now));
  return {
    id: s.id,
    name: s.name,
    repo: s.repo,
    now: s.now,
    triagemaster: tm,
    accounts,
    tickets: flight,
    fires: day.filter((m) => m.type === "FIRE"),
    stream: day.filter((m) => m.type !== "HELLO" && m.type !== "USAGE" && m.type !== "TICK").slice(-STREAM_MAX),
    prs: pullRequests(s.issues),
    merges: s.merges ?? [],
    gates: s.gates ?? [],
    decisions: decisionItems(s.issues, { links: s.epicLinks, reads: s.decisionReads, repo: s.repo, foreignWaiting: s.foreignWaiting, ...(s.settled ? { settled: s.settled } : {}) }),
    intake: s.intake ?? null,
    epics: toEpics(s.epics ?? [], new Set(flight.filter((t) => t.state !== "queued").map((t) => t.number)), s.epicLinks, s.gates, s.repo),
    sources: s.sources,
  };
}

/** a project on the new hive: the same dashboard, with the hive's accounts, TM, FIREs and activity feed */
function deriveSiteState(s: StateInput, site: NonNullable<StateInput["site"]>): ProjectState {
  const flight = tickets(s.issues, assigneeClaims(s.issues));
  const stream = [...mergeEvents(s.merges ?? []), ...site.events]
    .filter((m) => m.time + ACTIVITY_S >= s.now)
    .sort((a, b) => a.time - b.time)
    .slice(-STREAM_MAX);
  return {
    id: s.id,
    name: s.name,
    repo: s.repo,
    now: s.now,
    triagemaster: site.tm,
    accounts: site.accounts,
    tickets: flight,
    fires: site.fires,
    stream,
    prs: pullRequests(s.issues),
    merges: s.merges ?? [],
    gates: s.gates ?? [],
    decisions: decisionItems(s.issues, { links: s.epicLinks, reads: s.decisionReads, repo: s.repo, foreignWaiting: s.foreignWaiting, ...(s.settled ? { settled: s.settled } : {}) }),
    intake: s.intake ?? null,
    epics: toEpics(s.epics ?? [], new Set(flight.filter((t) => t.state !== "queued").map((t) => t.number)), s.epicLinks, s.gates, s.repo),
    sources: s.sources,
  };
}
