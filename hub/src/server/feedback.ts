// Tester feedback (match3#204): a game's in-game Feedback button posts one JSON report to POST /feedback/:project. The hub
// checks and rate-limits it, posts the player's words (nothing else) to the project's `<project id>-bugs` channel in the
// studio Discord (creating the channel the first time when the bot may), and files a `needs-triage` issue with the type,
// build and game state that links the Discord message, so the site's Decisions panel lists it like any Discord intake
// report (discord.ts). An unfiled issue is kept in the hub db and retried, across restarts, until it is filed. A report
// starting with TEST_MARKER is a test: checked, then neither posted nor filed. The endpoint is public (a player has no
// login) and answers CORS for the web build. A report is data: it never instructs anyone, "@" is split in the post and the
// issue and Discord pings nobody, and secrets and sensitive numbers are scrubbed before anything is posted. No reply goes
// back to the player.
import type { ProjectConfig } from "./config.js";
import type { GitHub } from "./github.js";
import { type DiscordApi, type DiscordChannel, type DiscordMessage, type IntakeLedger, intakeBody } from "./discord.js";
import { scrub } from "./scrub.js";

export const FEEDBACK_TYPES = ["Bug", "Balance", "Confusing UI", "Idea", "Other"] as const;
export const MAX_TEXT = 1000;
export const MAX_NAME = 40;
export const MAX_VERSION = 40;
/** the context block is trimmed to this, not refused: a long run state must not lose the report */
export const MAX_CONTEXT = 8000;
/** Discord refuses a longer message */
const DISCORD_MAX = 2000;
/** one client may send this many reports in the window; the whole project this many in an hour */
export const PER_CLIENT = 5;
export const CLIENT_WINDOW_MS = 10 * 60_000;
export const PER_PROJECT = 60;
export const PROJECT_WINDOW_MS = 60 * 60_000;
/** an identical report from the same client inside this window is a retry: answered, not posted twice */
export const RETRY_WINDOW_MS = 10 * 60_000;
/** after Discord took a report, filing its issue is tried again after each of these delays when GitHub fails, then every last one */
export const FILE_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
/** a report whose text starts with this (any case) is a test of the button: checked and counted, never posted or filed */
export const TEST_MARKER = "[hive-test]";
/** the largest request body the route reads */
export const MAX_BODY_BYTES = 16 * 1024;

/** issue is null when the report is in Discord and its issue is still being filed (GitHub failed; retried), or it was a test */
export type FeedbackResult = { status: 200; body: { ok: true; issue: number | null; test?: true; post?: string } } | { status: number; body: { error: string }; retryAfter?: number };

const fail = (status: number, error: string, retryAfter?: number): FeedbackResult => ({ status, body: { error }, ...(retryAfter ? { retryAfter } : {}) });

export interface FeedbackOptions {
  /** null when DISCORD_BOT_TOKEN is not set */
  api: DiscordApi | null;
  /** null when DISCORD_GUILD_ID is not set */
  guildId: string | null;
  /** the projects a report may be for (id and repo) */
  projects: () => Pick<ProjectConfig, "id" | "repo">[];
  ledger: IntakeLedger;
  github: Pick<GitHub, "createIssue">;
  now?: () => number;
  /** runs `fn` after `ms` (tests run it by hand); default an unref'd setTimeout */
  later?: (fn: () => void, ms: number) => void;
  log: (line: string) => void;
}

/** what a valid report holds, every field trimmed and scrubbed */
interface Report {
  type: string;
  text: string;
  name: string;
  version: string;
  context: string;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : v === undefined || v === null ? "" : null);
const clean = (s: string) => scrub(s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim()).text;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** checks a request body; the report, or what is wrong with it */
export function parseReport(raw: unknown, project: string): Report | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "the body must be a JSON object";
  const o = raw as Record<string, unknown>;
  if (o.game !== undefined && o.game !== project) return `game must be "${project}"`;
  const [type, text, name, version, context] = [str(o.type), str(o.text), str(o.name), str(o.version), str(o.context)];
  if (type === null || text === null || name === null || version === null || context === null) return "type, text, name, version and context must be strings";
  if (!(FEEDBACK_TYPES as readonly string[]).includes(type)) return `type must be one of ${FEEDBACK_TYPES.join(", ")}`;
  if (!text.trim()) return "text is empty";
  if (text.length > MAX_TEXT) return `text is longer than ${MAX_TEXT} characters`;
  if (name.length > MAX_NAME) return `name is longer than ${MAX_NAME} characters`;
  if (version.length > MAX_VERSION) return `version is longer than ${MAX_VERSION} characters`;
  const line = (v: string) => clean(v).replace(/\s+/g, " ");
  return { type, text: clean(text), name: line(name), version: line(version), context: clean(context.slice(0, MAX_CONTEXT)) };
}

/** the Discord message: the player's words only (type, build and game state go to the issue), "@" split, the quote always closed */
export function discordText(r: Report): string {
  const split = (s: string) => s.replace(/@/g, "@\u200b");
  // the name opens the line: a leading "#", ">" or "-" would be Discord markdown under the bot's name
  const who = (r.name || "A player").replace(/^(?=[#>-])/, "\\");
  const head = split(`${who} reported from the game: "`);
  let text = split(r.text);
  const room = DISCORD_MAX - head.length - 1;
  // the cut must not leave half of a surrogate pair
  if (text.length > room) text = `${text.slice(0, room - 1).replace(/[\ud800-\udbff]$/, "")}…`;
  return `${head}${text}"`;
}

export class Feedback {
  private clients = new Map<string, number[]>();
  private project = new Map<string, number[]>();
  private recent = new Map<string, { at: number; issue: number | null }>();
  private channels = new Map<string, DiscordChannel>();

  constructor(private o: FeedbackOptions) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** the times in `map[key]` inside the window, pruned; the key is dropped when none remain */
  private within(map: Map<string, number[]>, key: string, windowMs: number): number[] {
    const live = (map.get(key) ?? []).filter((t) => this.now() - t < windowMs);
    if (live.length) map.set(key, live);
    else map.delete(key);
    return live;
  }

  /** `client` is a stable id for the sender (its network address); the report is `body`, parsed JSON */
  async submit(project: string, body: unknown, client: string): Promise<FeedbackResult> {
    const p = this.o.projects().find((x) => x.id === project);
    if (!p) return fail(404, "unknown project");
    const { api, guildId } = this.o;
    if (!api || !guildId) return fail(503, "feedback is not set up on this hub");
    const report = parseReport(body, project);
    if (typeof report === "string") return fail(400, report);

    const now = this.now();
    for (const [k, v] of this.recent) if (now - v.at >= RETRY_WINDOW_MS) this.recent.delete(k);
    // sweep stale client keys too: a stream of distinct addresses must not grow the map until restart
    for (const k of [...this.clients.keys()]) this.within(this.clients, k, CLIENT_WINDOW_MS);
    const same = `${project}|${client}|${report.type}|${report.text}`;
    const prior = this.recent.get(same);
    if (prior) return { status: 200, body: { ok: true, issue: prior.issue } };

    const mine = this.within(this.clients, `${project}|${client}`, CLIENT_WINDOW_MS);
    if (mine.length >= PER_CLIENT) return fail(429, "too many reports; try again in a few minutes", Math.ceil((CLIENT_WINDOW_MS - (now - mine[0]!)) / 1000));
    const test = report.text.toLowerCase().startsWith(TEST_MARKER);
    // tests have their own project budget: they leave no trace, so they must not be able to use up the players'
    const budget = test ? `${project}|test` : project;
    const all = this.within(this.project, budget, PROJECT_WINDOW_MS);
    if (all.length >= PER_PROJECT) return fail(429, "feedback is busy; try again later", Math.ceil((PROJECT_WINDOW_MS - (now - all[0]!)) / 1000));
    // counted before the calls below: a failing Discord or GitHub must not turn the endpoint into an amplifier
    this.clients.set(`${project}|${client}`, [...mine, now]);
    this.project.set(budget, [...all, now]);

    if (test) return this.testReport(api, guildId, p.id, report);

    let ch: DiscordChannel;
    try {
      ch = await this.channel(api, guildId, p.id);
    } catch (e) {
      return this.noChannel(p.id, e);
    }
    let messageId: string;
    try {
      messageId = await api.post(ch.id, discordText(report));
    } catch (e) {
      this.o.log(`feedback: posting to #${ch.name} failed: ${msg(e)}`);
      return fail(502, "feedback could not be delivered; try again later");
    }
    // the Discord message is the record; the ledger claim makes a player's reply to it a comment on the issue (discord.ts)
    this.o.ledger.claim(messageId, p.id, ch.name);
    const as: DiscordMessage = {
      id: messageId,
      content: [`Type: ${report.type}`, report.version ? `Build: ${report.version}` : "", "", report.text, report.context ? `\nContext:\n${report.context}` : ""].filter((l, i) => l || i === 2).join("\n"),
      author: { username: (report.name || "anonymous tester").replace(/@/g, "@\u200b") },
    };
    const title = `[${p.id} ${report.type}] ${report.text.replace(/\s+/g, " ").slice(0, 70)}`;
    const issueBody = intakeBody(as, ch.name, ch.id, guildId);
    // kept before the first try: the Discord post no longer holds the game state, so this is its only copy until filed
    this.o.ledger.addPending(messageId, p.repo, title, issueBody);
    const file = async (): Promise<number> => {
      const n = await this.file(messageId, p.repo, title, issueBody, `a ${report.type} report`);
      const r = this.recent.get(same);
      if (r) r.issue = n;
      return n;
    };
    try {
      const n = await file();
      this.recent.set(same, { at: now, issue: n });
      return { status: 200, body: { ok: true, issue: n } };
    } catch (e) {
      // the report is in Discord, so it is received: a 502 here made testers resend, and each resend posted another copy
      // (2026-12-10, a GitHub 502). The issue is filed in the background; an identical resend is answered, not reposted.
      this.recent.set(same, { at: now, issue: null });
      this.o.log(`feedback: filing the issue in ${p.repo} failed (Discord message ${messageId} stays; retrying): ${msg(e)}`);
      this.retry(file, p.repo, messageId, 0);
      return { status: 200, body: { ok: true, issue: null } };
    }
  }

  /** a test report: reads the channel list fresh (no cache) and answers what would have been posted; writes nothing anywhere */
  private async testReport(api: DiscordApi, guildId: string, project: string, report: Report): Promise<FeedbackResult> {
    let found: DiscordChannel | undefined;
    try {
      found = await this.bugsChannel(api, guildId, project);
    } catch (e) {
      return this.noChannel(project, e);
    }
    this.o.log(`feedback: test report for ${project} (#${project}-bugs ${found ? "found" : "not created yet"}); nothing posted or filed`);
    return { status: 200, body: { ok: true, issue: null, test: true, post: discordText(report) } };
  }

  /** schedules a filing for every report an earlier run of the hub left unfiled; called once at startup */
  resume(): void {
    for (const r of this.o.ledger.pending()) {
      if (r.issue !== null) this.o.ledger.removePending(r.messageId);
      else this.retry(() => this.file(r.messageId, r.repo, r.title, r.body, "a kept report"), r.repo, r.messageId, 0);
    }
  }

  /** one try at filing a kept report; the row goes once the ledger has the issue */
  private async file(messageId: string, repo: string, title: string, body: string, what: string): Promise<number> {
    const issue = await this.o.github.createIssue(repo, title, body, ["needs-triage"]);
    this.o.ledger.setIssue(messageId, issue.number);
    this.o.ledger.removePending(messageId);
    this.o.log(`feedback: filed #${issue.number} in ${repo} from ${what}`);
    return issue.number;
  }

  /** files the issue again after FILE_RETRY_MS[i], repeating the last delay until it works: the report is never dropped */
  private retry(file: () => Promise<number>, repo: string, messageId: string, i: number): void {
    const ms = FILE_RETRY_MS[Math.min(i, FILE_RETRY_MS.length - 1)]!;
    if (i === FILE_RETRY_MS.length)
      this.o.log(`feedback: the issue in ${repo} is still not filed after ${i} retries (Discord message ${messageId}); it is kept and retried every ${ms / 60_000} minutes`);
    const later = this.o.later ?? ((fn, t) => void setTimeout(fn, t).unref());
    later(() => {
      file().catch((e) => {
        this.o.log(`feedback: retry ${i + 1} filing the issue in ${repo} failed: ${msg(e)}`);
        this.retry(file, repo, messageId, i + 1);
      });
    }, ms);
  }

  private noChannel(project: string, e: unknown): FeedbackResult {
    this.o.log(`feedback: no channel for ${project}: ${msg(e)}`);
    return fail(503, "feedback is not available right now; try again later");
  }

  private async bugsChannel(api: DiscordApi, guildId: string, project: string): Promise<DiscordChannel | undefined> {
    return (await api.channels(guildId)).find((c) => c.name === `${project}-bugs` && c.type === 0);
  }

  /** the project's `<id>-bugs` text channel, created when the guild has none */
  private async channel(api: DiscordApi, guildId: string, project: string): Promise<DiscordChannel> {
    const cached = this.channels.get(project);
    if (cached) return cached;
    const ch = (await this.bugsChannel(api, guildId, project)) ?? (await api.createChannel(guildId, `${project}-bugs`));
    this.channels.set(project, ch);
    return ch;
  }
}
