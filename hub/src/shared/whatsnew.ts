// What's new (issue #178): the ranges, which merges fall in one, and which are monumental. Shared by the server and the web app.

export const RANGES = [
  { key: "day", label: "Last day", days: 1 },
  { key: "3days", label: "3 days", days: 3 },
  { key: "week", label: "Week", days: 7 },
  { key: "2weeks", label: "2 weeks", days: 14 },
  { key: "month", label: "Month", days: 30 },
  { key: "quarter", label: "Quarter", days: 91 },
  { key: "year", label: "Year", days: 365 },
] as const;
export type RangeKey = (typeof RANGES)[number]["key"];
export const DEFAULT_RANGE: RangeKey = "week";
/** the ranges the normal 30-day read covers; quarter and year are fetched only when picked */
export const SHORT_DAYS = 30;

export const isRange = (v: unknown): v is RangeKey => RANGES.some((r) => r.key === v);
export const rangeDays = (k: RangeKey): number => RANGES.find((r) => r.key === k)!.days;

export interface NewsItem {
  number: number;
  title: string;
  url: string;
  author: string | null;
  /** epoch seconds */
  mergedAt: number;
  /** why it is monumental (shown on its chip), or null for a routine merge */
  monumental: string | null;
}

export interface NewsEpic {
  number: number;
  title: string;
  url: string;
  /** epoch seconds */
  closedAt: number;
}

export interface WhatsNewResult {
  range: RangeKey;
  items: NewsItem[];
  epics: NewsEpic[];
  /** 2-5 plain-language bullets, or null (no model key, the call failed, or nothing merged) */
  summary: string[] | null;
}

/** priority labels that make a closed issue monumental: today's p1 and the names #132 migrates to */
export const MONUMENTAL_LABELS = new Set(["p1", "critical", "priority:critical", "priority/critical", "priority-critical", "c"]);
export const isMonumentalLabel = (l: string): boolean => MONUMENTAL_LABELS.has(l.toLowerCase());

/** a merge that records grill decisions or changes hive rules, judged from its title and body */
export const RULES_RE = /grill[-\s]decisions|\bgrill (?:round|decisions?)\b|\bhive rules?\b|template\/docs\/agents\/hive\.md|\bhive\.md\b/i;

/** issue numbers a pull request body closes ("Closes #178", "fixes #3") */
export function closedNumbers(body: string | null): number[] {
  const out: number[] = [];
  for (const m of (body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)/gi)) out.push(Number(m[1]));
  return out;
}

/** merges inside the last `days` days of `now` (epoch seconds), boundary inclusive */
export function inRange<T extends { mergedAt: number }>(items: T[], range: RangeKey, now: number): T[] {
  const since = now - rangeDays(range) * 86400;
  return items.filter((i) => i.mergedAt >= since && i.mergedAt <= now);
}

/** monumental first, then newest first */
export function sortNews<T extends { mergedAt: number; monumental: string | null }>(items: T[]): T[] {
  return [...items].sort((a, b) => Number(!!b.monumental) - Number(!!a.monumental) || b.mergedAt - a.mergedAt);
}
