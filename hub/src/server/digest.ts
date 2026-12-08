// The daily digest (issue #384): once a day, at 9:00 ET, the hive posts to the site's chat what is waiting on people: open ready-for-human issues, Discord suggestions waiting for a yes or no, PRs the review blocked,
// open FIREs, failing checks, silent machines, no triagemaster, and what merged in the last day. The content comes from
// the hub's own view (the site's snapshot and each project's state), the same lists the hub's Decisions panel shows.
// Delivery is the site's chat only; phone push is a follow-up.
import type { DecisionItem, Merge, PullRequest } from "../shared/types.js";

/** the digest posts once a day from this hour, New York time (9:00 ET); a fixed value, not a setting */
export const DIGEST_HOUR = 9;
/** the digest's header, from DIGEST_HOUR */
export const DIGEST_HEADER = `Daily at ${DIGEST_HOUR}:00 ET: what is waiting on people.`;
/** a digest counts what merged in the last day */
export const DIGEST_DAY_S = 24 * 3600;
/** items listed per section; the rest are counted */
export const DIGEST_LIST = 10;

export interface DigestItem {
  /** "#12" */
  ref: string;
  title: string;
}

/** one project's items that wait on people (or merged since the last digest) */
export interface DigestProject {
  name: string;
  /** open ready-for-human issues */
  questions: DigestItem[];
  /** Discord reports (needs-triage) waiting for a yes or no */
  suggestions: DigestItem[];
  /** open PRs the review blocked */
  blocked: DigestItem[];
  /** PRs merged in the last day */
  merged: DigestItem[];
}

/** the hive-wide items, from the site's snapshot */
export interface DigestHive {
  fires: { from: string; text: string }[];
  failing: { machine: string; check: string; status: string; detail: string }[];
  silent: { machine: string; signedIn: string }[];
  noTriagemaster: boolean;
  /** why the config repo read failed, when it did */
  configError: string | null;
}

/** one project's state as the mapper reads it */
export interface DigestSource {
  name: string;
  /** what waits on a human: the hub's decisions list (questions and suggestions) */
  decisions: DecisionItem[];
  prs: PullRequest[];
  merges: Merge[];
}

const item = (n: number, title: string): DigestItem => ({ ref: `#${n}`, title });

/** a project's digest items; `now` is epoch seconds */
export function digestProject(p: DigestSource, now: number): DigestProject {
  const dayAgo = now - DIGEST_DAY_S;
  return {
    name: p.name,
    questions: p.decisions.filter((d) => d.kind === "question").map((d) => item(d.number, d.title)),
    suggestions: p.decisions.filter((d) => d.kind === "suggestion").map((d) => item(d.number, d.title)),
    blocked: p.prs.filter((x) => x.state === "review blocked").map((x) => item(x.number, x.title)),
    merged: p.merges.filter((m) => m.mergedAt >= dayAgo).map((m) => item(m.number, m.title)),
  };
}

const ET_DAY_HOUR = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

/** the New York calendar day ("2026-12-07") and hour (0-23) of an epoch-seconds time */
export function etDayHour(epochS: number): { day: string; hour: number } {
  const p: Record<string, string> = {};
  for (const x of ET_DAY_HOUR.formatToParts(new Date(epochS * 1000))) p[x.type] = x.value;
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}

/** one line, at most 160 characters */
const clip = (s: string) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > 160 ? `${one.slice(0, 159).trimEnd()}…` : one;
};

const perProject = (projects: DigestProject[], key: "questions" | "suggestions" | "blocked" | "merged"): string[] =>
  projects.flatMap((p) => p[key].map((i) => `${p.name} ${i.ref}: ${clip(i.title)}`));

/** the digest's text: a header, the waiting sections, then what merged */
export function buildDigest(projects: DigestProject[], hive: DigestHive): string {
  const waiting: { title: string; lines: string[] }[] = [
    { title: "ready-for-human issues", lines: perProject(projects, "questions") },
    { title: "Suggestions waiting for a yes or no", lines: perProject(projects, "suggestions") },
    { title: "PRs blocked in review", lines: perProject(projects, "blocked") },
    { title: "FIREs open", lines: hive.fires.map((f) => `${f.from}: ${clip(f.text)}`) },
    { title: "Failing checks", lines: hive.failing.map((c) => `${c.machine} ${c.check} is ${c.status}: ${clip(c.detail)}`) },
    { title: "Silent machines", lines: hive.silent.map((m) => `${m.machine} (${m.signedIn}) is silent`) },
    { title: "Triagemaster", lines: hive.noTriagemaster ? ["no triagemaster is alive"] : [] },
    { title: "Config repo", lines: hive.configError ? [`cannot be read: ${clip(hive.configError)}`] : [] },
  ];
  const merged = { title: "Merged in the last 24 hours", lines: perProject(projects, "merged") };
  const count = waiting.reduce((n, s) => n + s.lines.length, 0);
  const block = (s: { title: string; lines: string[] }): string[] =>
    s.lines.length === 0
      ? []
      : [
          `${s.title} (${s.lines.length}):`,
          ...s.lines.slice(0, DIGEST_LIST).map((l) => `- ${l}`),
          ...(s.lines.length > DIGEST_LIST ? [`- and ${s.lines.length - DIGEST_LIST} more`] : []),
        ];
  return [
    DIGEST_HEADER,
    ...(count === 0 ? ["Nothing is waiting on people."] : waiting.flatMap(block)),
    ...block(merged),
  ].join("\n");
}

export interface DailyDigestDeps {
  /** the digest's inputs; null while the site's hive is not read yet */
  input(now: number): { projects: DigestProject[]; hive: DigestHive } | null;
  /** whether the chat already has this message id */
  has(id: string): boolean;
  /** add the digest to the site's chat */
  post(m: { id: string; text: string }): void;
  /** epoch ms; the clock the tests replace */
  now?: () => number;
}

/**
 * Posts today's digest once the New York hour has reached DIGEST_HOUR. The message id is the day, so a restart or a
 * second check never posts it twice; a check that throws (a failed read or post) is retried by the next one.
 */
export class DailyDigest {
  constructor(private d: DailyDigestDeps) {}

  /** posts today's digest if it is due and not yet posted; returns its id, or null */
  check(): string | null {
    const now = Math.floor((this.d.now ?? Date.now)() / 1000);
    const { day, hour } = etDayHour(now);
    if (hour < DIGEST_HOUR) return null;
    const id = `digest-${day}`;
    if (this.d.has(id)) return null;
    const input = this.d.input(now);
    if (!input) return null;
    this.d.post({ id, text: buildDigest(input.projects, input.hive) });
    return id;
  }
}
