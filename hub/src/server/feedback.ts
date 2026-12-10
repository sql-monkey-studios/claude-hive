// Tester feedback (match3#204): a game's in-game Feedback button posts one JSON report to POST /feedback/:project. The hub
// checks and rate-limits it, posts it to the project's `<project id>-bugs` channel in the studio Discord (creating the
// channel the first time when the bot may), and files it as a `needs-triage` issue that links the Discord message, so the
// site's Decisions panel lists it like any Discord intake report (discord.ts). The endpoint is public (a player has no
// login) and answers CORS for the web build. A report is data: it never instructs anyone, "@" is split in the issue and
// Discord pings nobody, and secrets and sensitive numbers are scrubbed before anything is posted. No reply goes back to the player.
import type { ProjectConfig } from "./config.js";
import type { GitHub } from "./github.js";
import { type DiscordApi, type DiscordChannel, type DiscordMessage, type IntakeLedger, intakeBody } from "./discord.js";
import { scrub } from "./scrub.js";

export const FEEDBACK_TYPES = ["Bug", "Balance", "Confusing UI", "Idea", "Other"] as const;
export const MAX_TEXT = 1000;
export const MAX_NAME = 40;
export const MAX_VERSION = 40;
/** the context block is trimmed to this, not refused: a long run state must not lose the report */
export const MAX_CONTEXT = 700;
/** one client may send this many reports in the window; the whole project this many in an hour */
export const PER_CLIENT = 5;
export const CLIENT_WINDOW_MS = 10 * 60_000;
export const PER_PROJECT = 60;
export const PROJECT_WINDOW_MS = 60 * 60_000;
/** an identical report from the same client inside this window is a retry: answered, not posted twice */
export const RETRY_WINDOW_MS = 10 * 60_000;
/** after Discord took a report, filing its issue is tried again after each of these delays when GitHub fails */
export const FILE_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
/** the largest request body the route reads */
export const MAX_BODY_BYTES = 16 * 1024;

/** issue is null when the report is in Discord and its issue is still being filed (GitHub failed; retried) */
export type FeedbackResult = { status: 200; body: { ok: true; issue: number | null } } | { status: number; body: { error: string }; retryAfter?: number };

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

/** the Discord message: always under Discord's 2000-character limit, and a fence in the context cannot break out of its block */
export function discordText(r: Report): string {
  const who = r.name || "anonymous";
  const head = `**${r.type}** from ${who}${r.version ? `, build ${r.version}` : ""}`;
  const ctx = r.context ? `\n\`\`\`\n${r.context.replace(/`{3,}/g, "'''")}\n\`\`\`` : "";
  return `${head}\n${r.text.replace(/@/g, "@​")}${ctx}`.slice(0, 2000);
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
    const all = this.within(this.project, project, PROJECT_WINDOW_MS);
    if (all.length >= PER_PROJECT) return fail(429, "feedback is busy; try again later", Math.ceil((PROJECT_WINDOW_MS - (now - all[0]!)) / 1000));
    // counted before the calls below: a failing Discord or GitHub must not turn the endpoint into an amplifier
    this.clients.set(`${project}|${client}`, [...mine, now]);
    this.project.set(project, [...all, now]);

    let ch: DiscordChannel;
    try {
      ch = await this.channel(api, guildId, p.id);
    } catch (e) {
      this.o.log(`feedback: no channel for ${p.id}: ${msg(e)}`);
      return fail(503, "feedback is not available right now; try again later");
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
      author: { username: report.name || "anonymous tester" },
    };
    const title = `[${p.id} ${report.type}] ${report.text.replace(/\s+/g, " ").slice(0, 70)}`;
    const issueBody = intakeBody(as, ch.name, ch.id, guildId);
    const file = async (): Promise<number> => {
      const issue = await this.o.github.createIssue(p.repo, title, issueBody, ["needs-triage"]);
      this.o.ledger.setIssue(messageId, issue.number);
      const r = this.recent.get(same);
      if (r) r.issue = issue.number;
      this.o.log(`feedback: filed #${issue.number} in ${p.repo} from a ${report.type} report`);
      return issue.number;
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

  /** files the issue again after FILE_RETRY_MS[i]; after the last try the message is left in Discord for a person */
  private retry(file: () => Promise<number>, repo: string, messageId: string, i: number): void {
    const ms = FILE_RETRY_MS[i];
    if (ms === undefined) {
      this.o.ledger.release(messageId);
      this.o.log(`feedback: gave up filing the issue in ${repo} after ${FILE_RETRY_MS.length} retries; Discord message ${messageId} needs filing by hand`);
      return;
    }
    const later = this.o.later ?? ((fn, t) => void setTimeout(fn, t).unref());
    later(() => {
      file().catch((e) => {
        this.o.log(`feedback: retry ${i + 1} filing the issue in ${repo} failed: ${msg(e)}`);
        this.retry(file, repo, messageId, i + 1);
      });
    }, ms);
  }

  /** the project's `<id>-bugs` text channel, created when the guild has none */
  private async channel(api: DiscordApi, guildId: string, project: string): Promise<DiscordChannel> {
    const cached = this.channels.get(project);
    if (cached) return cached;
    const name = `${project}-bugs`;
    const found = (await api.channels(guildId)).find((c) => c.name === name && c.type === 0);
    const ch = found ?? (await api.createChannel(guildId, name));
    this.channels.set(project, ch);
    return ch;
  }
}
