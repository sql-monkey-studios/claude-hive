// The bridge from the chat to the dev sessions (docs/hub/voice-protocol.md, "Relaying to the sessions").
// The voice ends a reply with `@relay <project> <handle|tm> <message>` lines. The hub strips them, posts
// `hub ASK @<handle> [q<id>] <message>` on that project's channel, and when the session answers
// `ANSWER [q<id>] ...` the answer joins the chat thread.
import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { Attachment, ChannelMessage, ChatMessage } from "../shared/types.js";
import { scrub } from "./scrub.js";

/** the machines' listener keeps 300 characters of a message; the prefix and the attribution need the rest */
export const RELAY_MAX = 180;
/** the sender name on the channel: never a member's handle, because each machine ignores its own handle's messages */
export const HUB_SENDER = "hub";

const DIRECTIVE = /^[ \t]*@relay[ \t]+(\S+)[ \t]+(\S+)[ \t]+(.+?)[ \t]*$/gm;
/** an order for the triagemaster (hub chat "assign X", "merge Y", "release Z"): the relay text starts with ORDER and a verb */
const ORDER = /^ORDER\b/i;
/** the only shape an order may have: `ORDER <verb> #<n>` plus `@<handle>` for assign. Anything else is not an order. */
const ORDER_STRICT = /^ORDER (assign|merge|release) #(\d{1,9})(?: @?([A-Za-z0-9-]{1,39}))?$/;
const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The strict order in a relay text, or why it is refused. Nothing is taken on the voice's word: the member's own chat message
 * (the one this reply answers) must contain the verb, the number and, for assign, the handle, so a ticket title or an ASK in the
 * context the voice read cannot talk it into merging anything.
 */
export function checkOrder(text: string, trigger: { author: string; text: string } | null, asker: string): { ok: true; body: string } | { ok: false; why: string } {
  const m = ORDER_STRICT.exec(text.trim());
  if (!m) return { ok: false, why: "an order is exactly `ORDER <assign|merge|release> #<number>`, plus `@<account>` for assign" };
  const [, verb, n, handle] = m;
  if ((verb === "assign") !== !!handle) return { ok: false, why: verb === "assign" ? "assign needs an account" : `${verb} takes no account` };
  if (!trigger || trigger.author.toLowerCase() !== asker.toLowerCase()) return { ok: false, why: "I can't find the member's message that asked for it" };
  const said = trigger.text;
  const has = (re: string) => new RegExp(re, "i").test(said);
  if (!has(`(?<![A-Za-z])${verb}(?![A-Za-z])`) || !has(`(?<![0-9])#?${n}(?![0-9])`) || (handle && !has(`(?<![A-Za-z0-9-])@?${esc(handle)}(?![A-Za-z0-9-])`)))
    return { ok: false, why: `your message doesn't say "${verb}" with ${handle ? `#${n} and ${handle}` : `#${n}`}; say it that way and I'll pass it on` };
  return { ok: true, body: `ORDER ${verb} #${n}${handle ? ` @${handle}` : ""}` };
}
const ANSWER_TAG = /^\[(q[0-9a-z]+)\]\s*/;

export interface RelayDeps {
  db: Database.Database;
  /** project ids and names */
  projects: () => { id: string; name: string }[];
  /** the project's current triagemaster, or null */
  triagemaster: (project: string) => string | null;
  /** handles allowed to receive (the studio roster) */
  handles: () => Set<string>;
  /** why a project's channel can't take a message now (no topic yet), or null; checked before anything is sent */
  noChannel?: (project: string) => string | null;
  /** is this chat author a studio member (the isStudioOwner seam)? Orders to the triagemaster need it; unset = nobody may order */
  isMember?: (login: string) => boolean;
  /** the chat message that triggered a reply (its id is the reply's replyTo): an order is relayed only when that message literally asks for it */
  trigger?: (id: string) => { author: string; text: string; attachment?: Attachment } | null;
  /** the member-only hub link for an attachment (issue #249): a plain URL, no token; missing: relays carry no attachment link */
  attachmentUrl?: (a: Attachment) => string;
  /** post on a project's channel; rejects when the project has no channel or ntfy refuses */
  publish: (project: string, text: string) => Promise<void>;
  /** add a chat message and tell the browsers */
  post: (m: Omit<ChatMessage, "id" | "time">) => void;
  now?: () => number;
}

export interface RelayRequest {
  project: string;
  to: string;
  text: string;
}

export function parseRelays(text: string): { visible: string; requests: RelayRequest[] } {
  const requests: RelayRequest[] = [];
  const visible = text
    .replace(DIRECTIVE, (_l, project: string, to: string, msg: string) => {
      requests.push({ project, to, text: msg });
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { visible, requests };
}

/** an unanswered relay is asked again once after this long (issue #272: relayed questions sat unanswered for 17 h, silently) */
export const RELAY_NUDGE_SEC = 15 * 60;
/** ...and the chat says it is still unanswered after this long */
export const RELAY_STALE_SEC = 60 * 60;
/** relays older than this are no longer chased or listed */
export const RELAY_GIVEUP_SEC = 24 * 3600;

export interface OpenRelay { qid: string; project: string; handle: string; asker: string; text: string; since: number; nudged: boolean }

export class Relay {
  private now: () => number;

  constructor(private deps: RelayDeps) {
    this.now = deps.now ?? Date.now;
    deps.db.exec(`CREATE TABLE IF NOT EXISTS relays (
      qid TEXT PRIMARY KEY, project TEXT NOT NULL, handle TEXT NOT NULL, reply_id TEXT NOT NULL,
      asker TEXT NOT NULL, time INTEGER NOT NULL, answered INTEGER NOT NULL DEFAULT 0);`);
    // issue #272: what was asked (for the re-ask), whether it was re-asked, whether the chat was told it is still open
    const cols = new Set((deps.db.prepare("PRAGMA table_info(relays)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("body")) deps.db.exec("ALTER TABLE relays ADD COLUMN body TEXT");
    if (!cols.has("tab")) deps.db.exec("ALTER TABLE relays ADD COLUMN tab TEXT");
    if (!cols.has("nudged")) deps.db.exec("ALTER TABLE relays ADD COLUMN nudged INTEGER NOT NULL DEFAULT 0");
    if (!cols.has("stale")) deps.db.exec("ALTER TABLE relays ADD COLUMN stale INTEGER NOT NULL DEFAULT 0");
  }

  /** relays still waiting for an ANSWER (newest first, under a day old): the chat's context, so it reports them instead of guessing */
  open(): OpenRelay[] {
    const since = Math.floor(this.now() / 1000) - RELAY_GIVEUP_SEC;
    return (this.deps.db
      .prepare("SELECT qid, project, handle, asker, body, time, nudged FROM relays WHERE answered = 0 AND time >= ? ORDER BY time DESC LIMIT 20")
      .all(since) as { qid: string; project: string; handle: string; asker: string; body: string | null; time: number; nudged: number }[])
      .map((r) => ({ qid: r.qid, project: r.project, handle: r.handle, asker: r.asker, text: r.body ?? "", since: r.time, nudged: !!r.nudged }));
  }

  /**
   * Chases unanswered relays (issue #272), run every minute: after RELAY_NUDGE_SEC the same question (same q-id, so a late answer
   * still lands) goes out once more and the chat thread says so; after RELAY_STALE_SEC the thread says it is still unanswered.
   * Never rejects.
   */
  async check(): Promise<void> {
    const now = Math.floor(this.now() / 1000);
    const rows = this.deps.db
      .prepare("SELECT qid, project, handle, reply_id AS replyId, asker, body, tab, time, nudged, stale FROM relays WHERE answered = 0 AND time >= ?")
      .all(now - RELAY_GIVEUP_SEC) as { qid: string; project: string; handle: string; replyId: string; asker: string; body: string | null; tab: string | null; time: number; nudged: number; stale: number }[];
    for (const r of rows) {
      const age = now - r.time;
      const name = this.deps.projects().find((p) => p.id === r.project)?.name ?? r.project;
      const tab = r.tab ?? r.project;
      if (!r.nudged && age >= RELAY_NUDGE_SEC) {
        this.deps.db.prepare("UPDATE relays SET nudged = 1 WHERE qid = ?").run(r.qid);
        if (!r.body) continue; // a relay from before #272 has no text to re-send
        let sent = true;
        try { await this.deps.publish(r.project, `ASK @${r.handle} [${r.qid}] (asked again, no answer in ${Math.round(age / 60)} min) ${r.body} (from ${r.asker} via the hub)`); }
        catch { sent = false; }
        this.deps.post({
          author: "hive", tab, status: sent ? "done" : "error", replyTo: r.replyId, host: null, redacted: false,
          text: sent
            ? `_No answer yet from ${r.handle}'s session on ${name} after ${Math.round(age / 60)} min: I asked again._`
            : `_No answer yet from ${r.handle}'s session on ${name}, and asking again failed (the channel did not take it)._`,
        });
      } else if (r.nudged && !r.stale && age >= RELAY_STALE_SEC) {
        this.deps.db.prepare("UPDATE relays SET stale = 1 WHERE qid = ?").run(r.qid);
        const tm = this.deps.triagemaster(r.project);
        this.deps.post({
          author: "hive", tab, status: "error", replyTo: r.replyId, host: null, redacted: false,
          text: `_Still no answer from ${r.handle}'s session on ${name} after ${Math.round(age / 60)} min. Its session may be down or busy; ` +
            `the health light and the TM state show which.${tm && tm.toLowerCase() !== r.handle.toLowerCase() ? ` Ask me to relay it to the triagemaster (${tm}) instead.` : ""} A late answer still shows up here._`,
        });
      }
    }
  }

  /**
   * A finished hive reply: strip its relay lines, send each one, and return the text to show, with a line per
   * relay saying where it went (or why it could not go).
   */
  handleReply(reply: ChatMessage, asker: string): string {
    const { visible, requests } = parseRelays(reply.text);
    if (requests.length === 0) return reply.text;
    const notes = requests.slice(0, 3).map((r) => this.send(r, reply, asker));
    if (requests.length > 3) notes.push("_Only the first 3 relays were sent._");
    return [visible, ...notes].filter(Boolean).join("\n\n");
  }

  send(r: RelayRequest, reply: ChatMessage, asker: string): string {
    return this.sendQ(r, reply, asker).note;
  }

  /** like `send`, and also returns the relay's q-id (null when nothing was sent), so a follow-up can wait on its ANSWER */
  sendQ(r: RelayRequest, reply: ChatMessage, asker: string): { note: string; qid: string | null } {
    const project = this.deps.projects().find((p) => p.id.toLowerCase() === r.project.toLowerCase());
    if (!project) return { note: `_Couldn't relay: there is no project "${r.project}"._`, qid: null };
    const why = this.deps.noChannel?.(project.id);
    if (why) return { note: `_Couldn't relay: ${why}._`, qid: null };
    const roster = this.deps.handles();
    const handle = r.to.toLowerCase() === "tm" ? this.deps.triagemaster(project.id) : r.to.replace(/^@/, "");
    if (!handle) return { note: `_Couldn't relay: ${project.name} has no triagemaster right now._`, qid: null };
    const known = [...roster].find((h) => h.toLowerCase() === handle.toLowerCase());
    if (!known) return { note: `_Couldn't relay: ${handle} is not in the studio roster._`, qid: null };
    const order = ORDER.exec(r.text.trim());
    if (order) {
      // an order is an instruction, not a question: only a studio member may give one, only the triagemaster takes it, and the verb is one it knows
      if (!this.deps.isMember?.(asker)) return { note: `_Couldn't relay the order: ${asker} is not a studio member._`, qid: null };
      if (r.to.toLowerCase() !== "tm") return { note: "_Couldn't relay the order: orders go to the triagemaster (`tm`)._", qid: null };
      const ok = checkOrder(r.text, reply.replyTo ? (this.deps.trigger?.(reply.replyTo) ?? null) : null, asker);
      if (!ok.ok) return { note: `_Couldn't relay the order: ${ok.why}._`, qid: null };
      r = { ...r, text: ok.body };
    }
    // a member's message that came with an attachment: the session gets its member-only link (issue #249), never an order's
    // strict text, and only the plain link (no token); it comes out of the same RELAY_MAX budget so the "(from ...)" tail survives
    const file = order || !reply.replyTo ? undefined : this.deps.trigger?.(reply.replyTo)?.attachment;
    const link = file && this.deps.attachmentUrl ? ` [attachment: ${this.deps.attachmentUrl(file)}]` : "";
    const clean = scrub(r.text.replace(/\s+/g, " ").trim()).text;
    const max = Math.max(60, RELAY_MAX - link.length);
    const text = clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
    const body = `${text}${link}`;
    const qid = `q${this.now()}${randomBytes(2).readUInt16BE(0)}`;
    this.deps.db
      .prepare("INSERT INTO relays (qid, project, handle, reply_id, asker, time, body, tab) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(qid, project.id, known, reply.id, asker, Math.floor(this.now() / 1000), body, reply.tab);
    this.deps
      .publish(project.id, `ASK @${known} [${qid}] ${body} (from ${asker} via the hub)`)
      .catch((e: unknown) => {
        this.deps.db.prepare("DELETE FROM relays WHERE qid = ?").run(qid);
        this.deps.post({
          author: "hive", text: `_The message to ${known} on ${project.name} didn't go out: ${e instanceof Error ? e.message : String(e)}._`,
          tab: reply.tab, status: "error", replyTo: reply.id, host: null, redacted: false,
        });
      });
    const what = order ? "**Order sent to" : "**Sent to";
    const tail = order ? " The triagemaster will report the result here (it never merges a PR that failed the review gate)." : " Their answer will show up here.";
    const shown = link ? `${text}” (with the attachment link)` : `${body}”`;
    return { note: `→ ${what} ${known}'s session** on ${project.name}: “${shown}${tail}`, qid };
  }

  /** a channel message: an ANSWER carrying an open relay's tag joins the chat */
  onChannel(project: string, m: ChannelMessage): void {
    if (m.type !== "ANSWER") return;
    const tag = ANSWER_TAG.exec(m.text);
    if (!tag) return;
    const row = this.deps.db
      .prepare("SELECT qid, handle, reply_id AS replyId FROM relays WHERE qid = ? AND project = ? AND answered = 0")
      .get(tag[1], project) as { qid: string; handle: string; replyId: string } | undefined;
    if (!row || row.handle.toLowerCase() !== m.from.toLowerCase()) return;
    this.deps.db.prepare("UPDATE relays SET answered = 1 WHERE qid = ?").run(row.qid);
    const s = scrub(m.text.slice(tag[0].length));
    const name = this.deps.projects().find((p) => p.id === project)?.name ?? project;
    this.deps.post({
      author: "hive", text: `**${m.from}'s session** on ${name} answered: ${s.text}`,
      tab: project, status: "done", replyTo: row.replyId, host: m.from, redacted: s.redacted,
    });
  }
}

export interface DecisionNote {
  /** what the chat shows */
  chat: string;
  /** what goes to the triagemaster's session (relay-capped) */
  ask: string;
}

/** the chat line and the triagemaster hand-off for a hub decision on a Discord suggestion */
export function decisionNote(d: {
  login: string;
  verdict: "approve" | "deny";
  reason: string | null;
  projectName: string;
  suggestion: { number: number; title: string; url: string; author: string | null };
}): DecisionNote {
  const s = d.suggestion;
  const who = s.author ? ` from ${s.author}` : "";
  if (d.verdict === "approve") {
    return {
      chat: `✅ **${d.login} approved** [#${s.number}](${s.url}) on ${d.projectName}${who}: ${s.title}`,
      ask: `#${s.number} approved in the hub: set ready-for-agent, priority and assignee; do NOT reply on Discord (issue #273), comment on the ticket.`,
    };
  }
  return {
    chat: `🚫 **${d.login} declined** [#${s.number}](${s.url}) on ${d.projectName}${who}: ${s.title}${d.reason ? `\n\nReason: ${d.reason}` : ""}`,
    ask: d.reason
      ? `#${s.number} declined in the hub and closed. The reason is on the ticket; do NOT reply on Discord (issue #273).`
      : `#${s.number} declined in the hub and closed. Say "not planned for now" on the ticket; do NOT reply on Discord (issue #273).`,
  };
}

/** the ask to the triagemaster for a decision answered in the hub: apply it at once; an override or revision means re-apply */
export function answerAsk(a: { issue: number; login: string; label: string; answer: string; overrides: { by: string; answer: string } | null; revises: { answer: string } | null }): string {
  if (a.overrides)
    return `Decision on #${a.issue} replaces ${a.overrides.answer} by ${a.overrides.by}; update the decision. ${a.label}: ${a.answer}, answered in the hub by ${a.login}. It may already be under Decided: re-apply it there.`;
  if (a.revises)
    return `Decision on #${a.issue}: ${a.login} revises their earlier answer ${a.revises.answer}; update the decision. ${a.label}: ${a.answer}. It may already be under Decided: re-apply it there.`;
  return `Decision on #${a.issue} answered in the hub by ${a.login}. ${a.label}: ${a.answer}. Any studio member may decide these; another may override within 24h of the first answer. Apply it and move the item from Open to Decided on #${a.issue}.`;
}
