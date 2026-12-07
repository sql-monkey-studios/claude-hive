// Derives a project's dashboard from its roster, open issues/PRs and channel messages. Pure: no I/O, `now` passed in.
// Mirrors the hive scripts' rules: online = HELLO/USAGE within 1 h (hive.sh), claims = CLAIM without RELEASE in 24 h
// (hive-msg.sh claimed), triagemaster = the one rule in shared/tmliveness.ts (issue #185) over the roster's order of accounts
// that are in (the studio's triagemaster queue; without a studio, the roster is in SUCCESSION_RANK order).
import { DECISION_RULES, PRIORITIES, STUDIO_SETTINGS_DEFAULTS, priorityOf, type DecidedItem, type DecisionRule, type StudioSettings } from "../shared/types.js";
import type { AccountLimits, AccountState, ChannelMessage, Epic, EpicTicket, Gate, IssueRef, ProjectProgress, Suggestion, Merge, ProjectState, PullRequest, SourceStatus, Ticket, TicketState, Control, OwnerDecision, OwnerDecisions } from "../shared/types.js";
import type { Account, GhIssue } from "./github.js";
import { isoToEpoch, linkedIssues, parseTm, parseUsage } from "./parse.js";
import { tmHolder, type TmFacts } from "../shared/tmliveness.js";

const HOUR = 3600;
const DAY = 24 * HOUR;
const STREAM_MAX = 300;

export interface StateInput {
  id: string;
  name: string;
  repo: string;
  now: number;
  accounts: Account[];
  /** handle -> switched into the studio hive */
  active?: Map<string, boolean>;
  /** false when the instance has no studio repo: accounts then show active as null */
  hasStudio?: boolean;
  issues: GhIssue[];
  merges?: Merge[];
  epics?: GhIssue[];
  /** GitHub blocked-by links per epic */
  epicLinks?: Map<number, number[]>;
  /** plain tickets the epics depend on */
  gates?: Gate[];
  controls?: Control[];
  decisions?: OwnerDecisions | null;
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
  active?: Map<string, boolean>,
  limits?: (handle: string) => AccountLimits,
  settings: StudioSettings = STUDIO_SETTINGS_DEFAULTS,
  ticks?: (handle: string) => number | null,
): string | null {
  return tmHolder(tmFacts(accounts, latest, now, active, limits, settings, ticks)).holder;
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
  active?: Map<string, boolean>,
  limits?: (handle: string) => AccountLimits,
  settings: StudioSettings = STUDIO_SETTINGS_DEFAULTS,
  ticks?: (handle: string) => number | null,
): TmFacts {
  const isIn = (h: string) => active?.get(h) ?? true;
  const lc = (h: string) => h.toLowerCase();
  const queue = accounts.filter((a) => isIn(a.handle)).map((a) => {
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
    if (!pr && !claimedBy && !has(i, "ready-for-agent")) continue;
    let state: TicketState = "queued";
    if (pr) state = has(pr, "review-blocked") ? "review blocked" : has(pr, "review-passed") ? "review passed" : "in review";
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
      draft: !!(i as { draft?: boolean }).draft,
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

/** open needs-triage issues filed from a Discord report and not yet approved in the hub */
export function suggestions(issues: GhIssue[]): Suggestion[] {
  return issues
    .filter((i) => !i.pull_request && has(i, "needs-triage") && !has(i, "approved"))
    .flatMap((i) => {
      const body = i.body ?? "";
      const id = DISCORD_ID.exec(body);
      if (!id) return [];
      const src = SOURCE.exec(body);
      const firstPara = body
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .find((p) => p && !DISCORD_ID.test(p) && !/^source:/i.test(p));
      const quote = (QUOTED.exec(body)?.[1] ?? firstPara ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
      return [{
        number: i.number,
        title: i.title,
        url: i.html_url,
        author: src?.[1]?.trim() ?? null,
        channel: src?.[2] ?? null,
        quote,
        discordId: id[1],
        labels: i.labels.map((l) => l.name),
      }];
    })
    .sort((a, b) => a.number - b.number);
}

// "Depends on: #35", "Blocked by #12 and #14", "Requires #3, #4", "After #9", "Follow-up to #335", "Builds on #2".
// "Prerequisite for X" and "Related: #N" are deliberately not dependencies.
const DEP = /\b(?:depends\s+on|blocked\s+by|requires|after|follow-?up\s+(?:to|of)|builds\s+on)\b[:\s]*((?:#\d+(?:\s*(?:,|and|&|\+)?\s*)?)+)/gi;

/** issue numbers a ticket says it waits on, from its title and body */
export function parseDeps(text: string, self?: number): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(DEP)) for (const n of m[1].matchAll(/#(\d+)/g)) out.add(Number(n[1]));
  if (self !== undefined) out.delete(self);
  return [...out].sort((a, b) => a - b);
}

const depsOf = (i: GhIssue, links?: number[]) =>
  [...new Set([...parseDeps(`${i.title}\n${i.body ?? ""}`, i.number), ...(links ?? [])])].filter((n) => n !== i.number).sort((a, b) => a - b);

export function toEpics(issues: GhIssue[], inFlight: Set<number> = new Set(), links: Map<number, number[]> = new Map(), gates: Gate[] = []): Epic[] {
  const closed = new Set(issues.filter((i) => i.state === "closed").map((i) => i.number));
  const epicNums = new Set(issues.map((i) => i.number));
  const gateDone = new Map(gates.map((g) => [g.number, g.done]));
  const done = (n: number) => (epicNums.has(n) ? closed.has(n) : gateDone.get(n) ?? false);
  return issues
    .map((i) => {
      const isClosed = i.state === "closed";
      const total = i.sub_issues_summary?.total ?? 0;
      const completed = i.sub_issues_summary?.completed ?? 0;
      const deps = depsOf(i, links.get(i.number));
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
        locked: !isClosed && deps.some((n) => !done(n)),
      };
    })
    .sort((a, b) => a.number - b.number);
}

/** the plain tickets (not epics) the epics depend on */
export function gateNumbers(epics: GhIssue[], links: Map<number, number[]> = new Map()): number[] {
  const epicNums = new Set(epics.map((e) => e.number));
  return [...new Set(epics.flatMap((e) => depsOf(e, links.get(e.number))))].filter((n) => !epicNums.has(n)).sort((a, b) => a - b);
}

/** an epic's sub-issues as a tree: who waits on whom, and what can start now */
export function epicTickets(subs: GhIssue[], inFlight: Set<number>, links: Map<number, number[]> = new Map()): EpicTicket[] {
  const nums = new Set(subs.map((s) => s.number));
  const open = new Set(subs.filter((s) => s.state !== "closed").map((s) => s.number));
  return subs
    .map((s) => {
      const all = depsOf(s, links.get(s.number));
      const deps = all.filter((n) => nums.has(n));
      const closed = s.state === "closed";
      const prio = priorityOf(s.labels.map((l) => l.name));
      return {
        number: s.number,
        title: s.title,
        url: s.html_url,
        state: closed ? "done" : inFlight.has(s.number) ? "active" : deps.some((n) => open.has(n)) ? "locked" : "ready",
        deps,
        external: all.filter((n) => !nums.has(n)),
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
  const tm = triagemaster(s.accounts, s.latest, s.now, s.hasStudio ? s.active : undefined, s.limits, s.settings, s.ticks);
  const accounts: AccountState[] = s.accounts.map((a) => {
    const mine = s.latest.filter((m) => m.from === a.handle);
    const seen = mine.filter((m) => m.type === "HELLO" || m.type === "USAGE").map((m) => m.time);
    const lastSeen = seen.length ? Math.max(...seen) : null;
    const usageMsg = mine.find((m) => m.type === "USAGE");
    return {
      handle: a.handle,
      displayName: a.displayName,
      role: a.handle === tm ? "triagemaster" : a.reserve ? "reserve" : "dev",
      lastSeen,
      online: lastSeen !== null && s.now - lastSeen <= HOUR,
      active: s.hasStudio ? (s.active?.get(a.handle) ?? true) : null,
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
    suggestions: suggestions(s.issues),
    gates: s.gates ?? [],
    controls: s.controls ?? [],
    decisions: s.decisions ?? null,
    epics: toEpics(s.epics ?? [], new Set(flight.filter((t) => t.state !== "queued").map((t) => t.number)), s.epicLinks, s.gates),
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
    suggestions: suggestions(s.issues),
    gates: s.gates ?? [],
    controls: [],
    decisions: s.decisions ?? null,
    epics: toEpics(s.epics ?? [], new Set(flight.filter((t) => t.state !== "queued").map((t) => t.number)), s.epicLinks, s.gates),
    sources: s.sources,
  };
}

/** OWNER and DECISIONS_ISSUE from a hive.conf (KEY=value, optional quotes, # comments) */
export function parseHiveConf(text: string): { owner: string | null; decisionsIssue: number | null } {
  const get = (k: string) => {
    const m = new RegExp(`^\\s*(?:export\\s+)?${k}=(?:"([^"]*)"|'([^']*)'|([^\\s#]*))`, "m").exec(text);
    const v = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
    return v || null;
  };
  const n = Number(get("DECISIONS_ISSUE"));
  return { owner: get("OWNER"), decisionsIssue: Number.isInteger(n) && n > 0 ? n : null };
}

// a tag counts only at the start of the item or after sentence-ending punctuation, exactly cased, optionally in bold
const TAG_RE = /(?:^|(?<=[.?!;])\s+)(?:\*\*)?(Options|Recommended|Next|Rule)\s*(?:\*\*)?:(?:\*\*)?\s*/g;

/** why the hive asks, inferred from the label when the item has no `Rule:` tag */
export function inferRule(label: string): DecisionRule {
  if (/\[review-bug\]|\breview[- ]bug\b/i.test(label)) return "review-bug";
  if (/\b(api keys?|credentials?|passwords?|store submission)\b/i.test(label)) return "secret";
  if (/\b(contradicts?|supersede[sd]?)\b/i.test(label)) return "contradiction";
  if (/\bticket-maker\b|\bfile as (a )?tickets?\b/i.test(label)) return "ticket-maker";
  return "owner-call";
}

/** split a decision line into its question and optional Options/Recommended/Next/Rule tags */
export function parseQuestion(label: string, text: string): Omit<OwnerDecision, "key" | "label" | "answered"> {
  const marks = [...text.matchAll(TAG_RE)];
  const tags: Record<string, string> = {};
  marks.forEach((m, i) => {
    const start = m.index! + m[0].length;
    const end = i + 1 < marks.length ? marks[i + 1].index! : text.length;
    const name = m[1].toLowerCase();
    if (!(name in tags)) tags[name] = text.slice(start, end).trim().replace(/[.;!?]+$/, "").trim();
  });
  const question = (marks.length ? text.slice(0, marks[0].index!) : text).trim();
  const rule = tags.rule?.toLowerCase() as DecisionRule | undefined;
  return {
    text: question,
    options: tags.options ? tags.options.split(/\s*;\s*/).filter(Boolean) : [],
    recommended: tags.recommended || null,
    next: tags.next || null,
    rule: rule && rule in DECISION_RULES ? rule : inferRule(label),
  };
}

function itemsUnder(body: string, heading: RegExp, box: " " | "x"): { label: string; text: string }[] {
  const out: { label: string; text: string }[] = [];
  let on = false;
  for (const line of body.split(/\r?\n/)) {
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) {
      on = heading.test(h[1].trim());
      continue;
    }
    const m = on && (box === "x" ? /^\s*[-*]\s+\[[xX]\]\s+(.+)$/ : /^\s*[-*]\s+\[ \]\s+(.+)$/).exec(line);
    if (!m) continue;
    const item = m[1].trim();
    const b = /^\*\*(.+?)\*\*\s*:?\s*(.*)$/.exec(item);
    const label = (b ? b[1] : item.split(/\s+/).slice(0, 8).join(" ")).replace(/:$/, "").trim();
    if (label) out.push({ label, text: b ? b[2].replace(/^:\s*/, "") : item });
  }
  return out;
}

/** the unchecked "- [ ]" items under the decisions issue's "## Open" heading, up to the next heading */
export function openDecisions(body: string): Omit<OwnerDecision, "answered">[] {
  const out: Omit<OwnerDecision, "answered">[] = [];
  for (const { label, text } of itemsUnder(body, /^open\b/i, " ")) {
    if (!out.some((o) => o.key === label)) out.push({ key: label, label, ...parseQuestion(label, text) });
  }
  return out;
}

/** the checked "- [x]" items under "## Decided" */
export function decidedDecisions(body: string): DecidedItem[] {
  return itemsUnder(body, /^decided\b/i, "x").map(({ label, text }) => {
    const q = parseQuestion(label, text);
    return { label, text: q.text, rule: q.rule };
  });
}
