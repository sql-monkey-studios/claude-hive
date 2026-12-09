// What's new (issue #178): a project's merged PRs for a range, monumental ones flagged and first, plus a plain-language
// headline summary written by a model. Merges are read through a cache (5 minutes for the 30-day read behind day..month,
// 24 hours for quarter and year, which are fetched only when someone picks them). The summary is cached per project and
// range and rewritten only when the set of merges changes. Who writes it: the direct model call when ANTHROPIC_API_KEY is set,
// else a connected voice host (the project's triagemaster first), else a plain list built from the titles. The headline is
// never missing while there are merges.
import type { GhIssue, GhMergedPull } from "./github.js";
import {
  RULES_RE,
  SHORT_DAYS,
  closedNumbers,
  inRange,
  isMonumentalLabel,
  rangeDays,
  sortNews,
  type NewsEpic,
  type NewsItem,
  type RangeKey,
  type WhatsNewResult,
} from "../shared/whatsnew.js";

export const SHORT_TTL_MS = 5 * 60_000;
export const LONG_TTL_MS = 24 * 3600_000;
/** after a failed summary call, wait this long before asking the model again for the same merge set */
export const SUMMARY_RETRY_MS = 10 * 60_000;

export type Summarizer = (input: { projectId: string; project: string; range: string; items: { title: string; body: string }[]; epics: string[] }) => Promise<string[]>;

export interface NewsSource {
  mergedPulls(repo: string, days: number): Promise<GhMergedPull[]>;
  closedIssues(repo: string, days: number): Promise<GhIssue[]>;
}

export interface WhatsNewDeps {
  github: NewsSource;
  projects: () => { id: string; name: string; repo: string }[];
  /** the direct model call (ANTHROPIC_API_KEY); null: none */
  summarize?: Summarizer | null;
  /** a connected voice host, tried when there is no direct call or it fails; null: none */
  voice?: Summarizer | null;
  /** epoch ms */
  now?: () => number;
}

interface Raw {
  items: (NewsItem & { body: string })[];
  epics: NewsEpic[];
}

const epoch = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/** the epics closed, and every merge with its monumental reason (closed epic, closed p1/critical, grill decisions or hive rules) */
export function classify(pulls: GhMergedPull[], closed: GhIssue[]): Raw {
  const labels = (i: GhIssue) => i.labels.map((l) => l.name);
  const epicIssues = closed.filter((i) => labels(i).some((l) => l.toLowerCase() === "epic"));
  const epicNums = new Set(epicIssues.map((i) => i.number));
  const critical = new Set(closed.filter((i) => labels(i).some(isMonumentalLabel)).map((i) => i.number));
  const items = pulls.map((p) => {
    const closes = closedNumbers(p.body);
    const text = `${p.title}\n${p.body ?? ""}`;
    const monumental = closes.some((n) => epicNums.has(n))
      ? `closed epic #${closes.find((n) => epicNums.has(n))}`
      : closes.some((n) => critical.has(n))
        ? `closed critical #${closes.find((n) => critical.has(n))}`
        : RULES_RE.test(text)
          ? "hive rules or grill decisions"
          : null;
    return { number: p.number, title: p.title, url: p.html_url, author: p.user?.login ?? null, mergedAt: epoch(p.merged_at), monumental, body: p.body ?? "" };
  });
  const epics = epicIssues.map((i) => ({ number: i.number, title: i.title.replace(/^\s*epic\s*[:\-]\s*/i, ""), url: i.html_url, closedAt: epoch(i.closed_at ?? "") }));
  return { items, epics };
}

export class WhatsNew {
  private raw = new Map<string, { at: number; value: Raw }>();
  private summaries = new Map<string, { sig: string; at: number; summary: string[]; fallback: boolean }>();
  private summarizing = new Map<string, { sig: string; p: Promise<string[]> }>();
  private inflight = new Map<string, Promise<Raw>>();
  private now: () => number;

  constructor(private deps: WhatsNewDeps) {
    this.now = deps.now ?? Date.now;
  }

  private async read(repo: string, range: RangeKey): Promise<Raw> {
    const long = rangeDays(range) > SHORT_DAYS;
    const key = long ? `${repo}|${range}` : `${repo}|short`;
    const hit = this.raw.get(key);
    if (hit && this.now() - hit.at < (long ? LONG_TTL_MS : SHORT_TTL_MS)) return hit.value;
    let p = this.inflight.get(key);
    if (!p) {
      const days = long ? rangeDays(range) : SHORT_DAYS;
      p = (async () => {
        const [pulls, closed] = await Promise.all([this.deps.github.mergedPulls(repo, days), this.deps.github.closedIssues(repo, days).catch(() => [] as GhIssue[])]);
        const value = classify(pulls, closed);
        this.raw.set(key, { at: this.now(), value });
        return value;
      })().finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    try {
      return await p;
    } catch (e) {
      if (hit) return hit.value; // GitHub hiccup: the last read is better than nothing
      throw e;
    }
  }

  /** null for an unknown project */
  async project(id: string, range: RangeKey): Promise<WhatsNewResult | null> {
    const p = this.deps.projects().find((x) => x.id === id);
    if (!p) return null;
    const raw = await this.read(p.repo, range);
    const nowS = Math.floor(this.now() / 1000);
    const items = sortNews(inRange(raw.items, range, nowS));
    const epics = inRange(raw.epics.map((e) => ({ ...e, mergedAt: e.closedAt })), range, nowS).map(({ mergedAt: _m, ...e }) => e);
    return {
      range,
      items: items.map(({ body: _b, ...i }) => i),
      epics,
      summary: await this.summary(p, range, items, epics),
    };
  }

  private async summary(p: { id: string; name: string }, range: RangeKey, items: (NewsItem & { body: string })[], epics: NewsEpic[]): Promise<string[] | null> {
    if (items.length === 0 && epics.length === 0) return null;
    const chain = [this.deps.summarize, this.deps.voice].filter((f): f is Summarizer => !!f);
    const key = `${p.id}|${range}`;
    const sig = [...items.map((i) => i.number), "|", ...epics.map((e) => e.number)].sort().join(",");
    const hit = this.summaries.get(key);
    // a model answer stands until the merge set changes; a fallback (nothing could answer) is tried again after SUMMARY_RETRY_MS
    // when something could have, and is final when nothing is configured
    if (hit && hit.sig === sig && (!hit.fallback || chain.length === 0 || this.now() - hit.at < SUMMARY_RETRY_MS)) return hit.summary;
    const running = this.summarizing.get(key);
    if (running && running.sig === sig) return running.p;
    const p2 = (async () => {
      let summary: string[] | null = null;
      const input = { projectId: p.id, project: p.name, range, items: items.slice(0, 60).map((i) => ({ title: i.title, body: i.body.slice(0, 600) })), epics: epics.map((e) => e.title) };
      for (const fn of chain) {
        try {
          const out = (await fn(input)).filter(Boolean);
          if (out.length) {
            summary = out.slice(0, 5);
            break;
          }
        } catch {
          /* try the next source */
        }
      }
      const fallback = summary === null;
      summary ??= fallbackSummary(items, epics);
      this.summaries.set(key, { sig, at: this.now(), summary, fallback });
      return summary;
    })().finally(() => {
      if (this.summarizing.get(key)?.p === p2) this.summarizing.delete(key);
    });
    this.summarizing.set(key, { sig, p: p2 });
    return p2;
  }

  /** every project's panel for the studio tab; one project's GitHub failure leaves that project with an error, not the whole tab */
  async studio(range: RangeKey): Promise<{ range: RangeKey; projects: { id: string; name: string; result: WhatsNewResult | null; error: string | null }[] }> {
    const projects = await Promise.all(
      this.deps.projects().map(async (p) => {
        try {
          return { id: p.id, name: p.name, result: await this.project(p.id, range), error: null };
        } catch (e) {
          return { id: p.id, name: p.name, result: null, error: e instanceof Error ? e.message : String(e) };
        }
      }),
    );
    return { range, projects };
  }
}

const FEW = 5;

/** a PR title as a headline: conventional-commit prefix ("feat(hub):") and a trailing "(#123)" removed, first letter capital */
export function cleanTitle(t: string): string {
  const c = t.replace(/^\s*\w+(?:\([^)]*\))?!?:\s*/, "").replace(/(?:\s*\(#\d+\))+\s*$/, "").trim();
  return c ? c[0]!.toUpperCase() + c.slice(1) : t.trim();
}

/** no model to ask: up to 5 bullets, closed epics and monumental merges first, then the newest routine titles */
export function fallbackSummary(items: { title: string; mergedAt: number; monumental: string | null }[], epics: { title: string }[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (t: string) => {
    const c = cleanTitle(t);
    if (c && !seen.has(c.toLowerCase()) && out.length < FEW) {
      seen.add(c.toLowerCase());
      out.push(c);
    }
  };
  for (const e of epics) add(e.title);
  for (const i of sortNews(items)) add(i.title);
  return out;
}

export function summaryPrompt({ project, range, items, epics }: Parameters<Summarizer>[0]): string {
  return (
    `You write a "what's new" catch-up for ${project}, covering ${range}. Below are the merged pull requests (title, then description)` +
    (epics.length ? ` and the epics that were closed` : ``) +
    `.\n\nWrite 2 to 5 short bullets, one per line, each starting with "- ". Say what a player or teammate would notice, in plain language, for someone who missed the work ` +
    `(for example "Overworld map is playable"). Lead with the biggest changes. No PR numbers, no jargon, no preamble. Answer with the bullets only; do not use any tools.\n\n` +
    (epics.length ? `Closed epics:\n${epics.map((e) => `- ${e}`).join("\n")}\n\n` : "") +
    `Merged:\n${items.map((i) => `* ${i.title}\n  ${i.body.replace(/\s+/g, " ")}`).join("\n")}`
  );
}

export const bullets = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-*\u2022]|\d+[.)])\s*/, "").trim())
    .filter(Boolean);

/** a Summarizer that asks a connected voice host (voice.ts summarize): the project's tab picks the host, its triagemaster first */
export function voiceSummarizer(voice: { summarize(tab: string, prompt: string, timeoutMs?: number): Promise<string> }): Summarizer {
  return async (input) => bullets(await voice.summarize(input.projectId, summaryPrompt(input), 60_000));
}

/** a Summarizer that calls the Anthropic Messages API with `key` (set ANTHROPIC_API_KEY on the hub) */
export function anthropicSummarizer(key: string, model = "claude-haiku-5-5", fetchImpl: typeof fetch = fetch): Summarizer {
  return async (input) => {
    const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 400, messages: [{ role: "user", content: summaryPrompt(input) }] }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`model ${res.status}`);
    const j = (await res.json()) as { stop_reason?: string; content?: { type: string; text?: string }[] };
    // haiku-5-5 thinks by default and thinking counts toward max_tokens; it can also decline (refusal). Anything but a
    // finished reply falls through to the next summarizer instead of caching a cut-off bullet (harness audit 2026-12-09)
    if (j.stop_reason !== "end_turn") throw new Error(`model stopped: ${j.stop_reason ?? "unknown"}`);
    return bullets((j.content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : "")).join(""));
  };
}
