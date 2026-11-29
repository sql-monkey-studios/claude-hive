// Derives a project's dashboard from its roster, open issues/PRs and channel messages. Pure: no I/O, `now` passed in.
// Mirrors the hive scripts' rules: online = HELLO/USAGE within 1 h (hive.sh), claims = CLAIM without RELEASE in 24 h
// (hive-msg.sh claimed), triagemaster = newest unexpired TM from an account that is in, else the first account in the
// roster's order that is in (the studio's triagemaster queue; without a studio, the roster is in SUCCESSION_RANK order).
import { DECISION_RULES, STUDIO_SETTINGS_DEFAULTS, TM_SILENT_SEC, type DecidedItem, type DecisionRule, type StudioSettings } from "../shared/types.js";
import type { AccountLimits, AccountState, ChannelMessage, Epic, EpicTicket, Gate, IssueRef, ProjectProgress, Suggestion, Merge, ProjectState, PullRequest, SourceStatus, Ticket, TicketState, Control, OwnerDecision, OwnerDecisions } from "../shared/types.js";
import type { Account, GhIssue } from "./github.js";
import { isoToEpoch, linkedIssues, parseTm, parseUsage } from "./parse.js";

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
  /** handle -> epoch seconds its hub voice runner was last connected (now while connected); null = no reading */
  live?: (handle: string) => number | null;
  sources: { github: SourceStatus; channel: SourceStatus };
}

const has = (i: GhIssue, label: string) => i.labels.some((l) => l.name === label);

export function triagemaster(
  accounts: Account[],
  latest: ChannelMessage[],
  now: number,
  active?: Map<string, boolean>,
  limits?: (handle: string) => AccountLimits,
  settings: StudioSettings = STUDIO_SETTINGS_DEFAULTS,
  live?: (handle: string) => number | null,
): string | null {
  const isIn = (h: string) => active?.get(h) ?? true;
  const tms = latest
    .filter((m) => m.type === "TM")
    .map((m) => ({ m, tm: parseTm(m.text) }))
    .filter((x) => x.tm && x.tm.until !== null && x.tm.until > now)
    .sort((a, b) => b.m.time - a.m.time);
  const known = new Set(accounts.filter((a) => isIn(a.handle)).map((a) => a.handle));
  const held = tms.find((x) => known.has(x.tm!.holder) && viable(x.tm!.holder, latest, now, limits, settings, live));
  if (held) return held.tm!.holder;
  // the queue: the highest account that is in and viable; with nobody viable, the highest that is in
  const queue = accounts.filter((a) => isIn(a.handle));
  return (queue.find((a) => viable(a.handle, latest, now, limits, settings, live)) ?? queue[0])?.handle ?? null;
}

/**
 * Can this account hold the triagemaster role right now? The hub's copy of the scripts' hive_viable: the role follows the
 * same stops as taking tickets. Its machine has checked in (HELLO, USAGE or a TM claim) within offline_hours, and its last
 * usage report shows none of these (a window whose reset has passed counts as fresh):
 * - 5-hour at or over its own 5h stop;
 * - weekly at or over its own weekly stop, with the reset more than reset_spend_hours away (that last stretch spends what is left);
 * - weekly at 100%.
 * It also has to be live: when the hub knows its voice runner's connection (`live`: now while connected, else when it
 * was last connected), a runner gone TM_SILENT_SEC (30 min) loses the role however fresh its HELLO or USAGE is. The
 * connection costs no ntfy message. With no reading (no runner, hub just restarted) the checks above decide alone.
 */
export function viable(
  handle: string,
  latest: ChannelMessage[],
  now: number,
  limits?: (handle: string) => AccountLimits,
  settings: StudioSettings = STUDIO_SETTINGS_DEFAULTS,
  live?: (handle: string) => number | null,
): boolean {
  const seen = live?.(handle) ?? null;
  if (seen !== null && now - seen > TM_SILENT_SEC) return false;
  const mine = latest.filter((m) => m.from === handle && (m.type === "HELLO" || m.type === "USAGE" || m.type === "TM"));
  if (!mine.some((m) => now - m.time <= settings.offlineHours * HOUR)) return false;
  const report = mine.filter((m) => m.type === "USAGE").sort((a, b) => b.time - a.time)[0];
  if (!report) return true;
  const u = parseUsage(report.text);
  const own = limits?.(handle);
  const r5 = isoToEpoch(u.fiveHourReset ?? undefined) ?? Infinity;
  if (u.fiveHour !== null && u.fiveHour >= Math.min(own?.fiveHour ?? 100, 100) && r5 > now) return false;
  if (u.weekly === null) return true;
  const rw = isoToEpoch(u.weeklyReset ?? undefined) ?? Infinity;
  if (rw <= now) return true;
  if (u.weekly >= 100) return false;
  return !(u.weekly >= (own?.weekly ?? 100) && rw - now > settings.resetSpendHours * HOUR);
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

const STATE_ORDER: TicketState[] = ["review blocked", "working", "in review", "review passed", "queued"];
const prio = (t: Ticket) => (t.priority ? Number(t.priority[1]) : 9);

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
    const p = (["p1", "p2", "p3"] as const).find((l) => has(i, l)) ?? null;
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
      const prio = s.labels.map((l) => l.name).find((n) => /^p[123]$/.test(n)) as EpicTicket["priority"] | undefined;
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

export function deriveState(s: StateInput): ProjectState {
  const tm = triagemaster(s.accounts, s.latest, s.now, s.hasStudio ? s.active : undefined, s.limits, s.settings, s.live);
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
    stream: day.filter((m) => m.type !== "HELLO" && m.type !== "USAGE").slice(-STREAM_MAX),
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
