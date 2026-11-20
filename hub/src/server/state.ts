// Derives a project's dashboard from its roster, open issues/PRs and channel messages. Pure: no I/O, `now` passed in.
// Mirrors the hive scripts' rules: online = HELLO/USAGE within 1 h (hive.sh), claims = CLAIM without RELEASE in 24 h
// (hive-msg.sh claimed), triagemaster = newest unexpired TM, else SUCCESSION_RANK 1 (hive-succession.sh, hive_rank1).
import type { AccountState, ChannelMessage, Epic, IssueRef, ProjectProgress, Suggestion, Merge, ProjectState, PullRequest, SourceStatus, Ticket, TicketState } from "../shared/types.js";
import type { Account, GhIssue } from "./github.js";
import { linkedIssues, parseTm, parseUsage } from "./parse.js";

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
  roadmapDoc?: string | null;
  epics?: GhIssue[];
  /** channel messages from the last 24 h, oldest first */
  recent: ChannelMessage[];
  /** the newest message per sender and type, any age */
  latest: ChannelMessage[];
  sources: { github: SourceStatus; channel: SourceStatus };
}

const has = (i: GhIssue, label: string) => i.labels.some((l) => l.name === label);

export function triagemaster(accounts: Account[], latest: ChannelMessage[], now: number): string | null {
  const tms = latest
    .filter((m) => m.type === "TM")
    .map((m) => ({ m, tm: parseTm(m.text) }))
    .filter((x) => x.tm && x.tm.until !== null && x.tm.until > now)
    .sort((a, b) => b.m.time - a.m.time);
  const known = new Set(accounts.map((a) => a.handle));
  const live = tms.find((x) => known.has(x.tm!.holder));
  if (live) return live.tm!.holder;
  return accounts.find((a) => a.rank === 1)?.handle ?? null;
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

export function toEpics(issues: GhIssue[], inFlight: Set<number> = new Set()): Epic[] {
  return issues
    .map((i) => {
      const closed = i.state === "closed";
      const total = i.sub_issues_summary?.total ?? 0;
      const completed = i.sub_issues_summary?.completed ?? 0;
      return {
        number: i.number,
        title: i.title.replace(/^\s*epic\s*[:\-]\s*/i, ""),
        url: i.html_url,
        closed,
        total,
        completed,
        percent: closed ? 100 : total > 0 ? Math.round((completed / total) * 100) : 0,
        active: !closed && inFlight.has(i.number),
      };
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
  const tm = triagemaster(s.accounts, s.latest, s.now);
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
    roadmap: {
      doc: s.roadmapDoc ?? null,
      issues: s.issues.filter((i) => !i.pull_request && has(i, "roadmap")).map(issueRef),
    },
    suggestions: suggestions(s.issues),
    epics: toEpics(s.epics ?? [], new Set(flight.filter((t) => t.state !== "queued").map((t) => t.number))),
    sources: s.sources,
  };
}
