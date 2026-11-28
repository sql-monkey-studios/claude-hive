// Follow-ups: "tell me when that is done". A member types `/follow <target>` in a chat tab; the hub records it and, on
// its GitHub refresh (and the channel stream), posts a hive message in that tab when the target lands: a PR merged, an
// issue closed, an ANSWER for a relay q-id, or a studio setting changed. Targets the hub cannot see fall back to the
// relay: the triagemaster's session is asked to ANSWER when it is done, and that ANSWER resolves the follow-up.
// The speaker can start one too, from a plain-language "tell me when #92 merges" (issue #156): its reply ends with
// `@follow <target> [Nd]` (anything `/follow` takes) or `@follow ask <project> <condition>` (a condition the hub cannot
// watch, relayed to the triagemaster), and `fromReply` strips the line and starts it for the member who asked.
import type Database from "better-sqlite3";
import { STUDIO_SETTINGS_SPEC, type ChatMessage, type ChannelMessage } from "../shared/types.js";
import type { GhIssue } from "./github.js";
import type { RelayRequest } from "./relay.js";
import { scrub } from "./scrub.js";

export const FOLLOW_DEFAULT_DAYS = 7;
export const FOLLOW_MAX_DAYS = 30;
/** a member may have this many pending at once */
export const FOLLOW_MAX_PENDING = 20;

export type FollowKind = "item" | "pr" | "issue" | "qid" | "setting";
type FollowStatus = "pending" | "done" | "expired" | "cancelled";

export interface Follow {
  id: number;
  requester: string;
  tab: string;
  kind: FollowKind;
  /** owner/name for item, pr and issue */
  repo: string | null;
  number: number | null;
  /** the relay q-id to wait for (kind qid) */
  qid: string | null;
  /** the setting's key (kind setting) */
  key: string | null;
  /** the setting's value when the follow-up was made */
  baseline: string | null;
  /** what the member sees: "o/r#92", "q123", "setting offlineHours" */
  label: string;
  url: string | null;
  created: number;
  expires: number;
  status: FollowStatus;
}

type NewFollow = Omit<Follow, "id" | "requester" | "tab" | "created" | "expires" | "status">;

export interface FollowDeps {
  db: Database.Database;
  projects: () => { id: string; name: string; repo: string }[];
  /** the studio repo, for `#n` typed on the studio tab */
  studioRepo: () => string | null;
  github: { issue(repo: string, n: number): Promise<GhIssue | null> };
  /** the current value of a studio setting, or null when there is no such setting */
  setting: (key: string) => string | null;
  relay: { sendQ(r: RelayRequest, reply: ChatMessage, asker: string): { note: string; qid: string | null } };
  /** add a hive message to a chat tab and tell the browsers */
  post: (m: Omit<ChatMessage, "id" | "time">) => void;
  now?: () => number;
}

interface Row {
  id: number;
  requester: string;
  tab: string;
  kind: FollowKind;
  repo: string | null;
  number: number | null;
  qid: string | null;
  key: string | null;
  baseline: string | null;
  label: string;
  url: string | null;
  created: number;
  expires: number;
  status: FollowStatus;
}

const COLS = "id, requester, tab, kind, repo, number, qid, key, baseline, label, url, created, expires, status";
const REPO = "[\\w.-]+/[\\w.-]+";
const URL_RE = new RegExp(`^https://github\\.com/(${REPO})/(pull|issues)/(\\d+)(?:[/?#].*)?$`, "i");
const REF_RE = new RegExp(`^(${REPO})?#(\\d+)$`);

/** a voice reply starts at most this many follow-ups */
export const FOLLOW_MAX_PER_REPLY = 3;
/** the longest condition an `@follow ask` passes to the triagemaster (the relay itself is capped at RELAY_MAX) */
const FOLLOW_CONDITION_MAX = 100;
/** the voice's follow-up directive: a whole line `@follow <target> [Nd]` or `@follow ask <project id> <condition>` */
const DIRECTIVE = /^[ \t]*@follow[ \t]+(.+?)[ \t]*$/gm;

/** a voice reply's `@follow` lines (their bodies) and the text without them */
export function parseFollows(text: string): { visible: string; follows: string[] } {
  const follows: string[] = [];
  const visible = text
    .replace(DIRECTIVE, (_l, body: string) => {
      follows.push(body);
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { visible, follows };
}

export const FOLLOW_HELP =
  "**Follow-ups.** `/follow <target> [Nd]` pings you here when it lands. Targets: `#92` (this tab's repo), `owner/repo#92`, a GitHub PR or issue URL, a relay id like `q1763600000000123`, or `setting <name>`. `Nd` is how many days to keep watching (default 7, most 30). `/followups` lists yours, `/unfollow <id>` cancels one.";

export class Followups {
  private now: () => number;
  private checking: Promise<void> | null = null;

  constructor(private d: FollowDeps) {
    this.now = d.now ?? Date.now;
    d.db.exec(`CREATE TABLE IF NOT EXISTS followups (
      id INTEGER PRIMARY KEY AUTOINCREMENT, requester TEXT NOT NULL, tab TEXT NOT NULL, kind TEXT NOT NULL,
      repo TEXT, number INTEGER, qid TEXT, key TEXT, baseline TEXT, label TEXT NOT NULL, url TEXT,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', resolved INTEGER);
    CREATE INDEX IF NOT EXISTS followups_status ON followups (status, requester);`);
  }

  private s(): number {
    return Math.floor(this.now() / 1000);
  }

  /** true for a chat line this module handles */
  static isCommand(text: string): boolean {
    return /^\/(follow|followups|unfollow)(\s|$)/i.test(text.trim());
  }

  /** a member's chat line (isCommand): returns the hive's reply text. `msg` is the member's posted message. */
  async command(login: string, msg: ChatMessage): Promise<string> {
    const [verb = "", ...args] = msg.text.trim().split(/\s+/);
    switch (verb.toLowerCase()) {
      case "/followups":
        return this.listText(login);
      case "/unfollow":
        return this.cancel(login, args[0] ?? "");
      default:
        return this.create(login, msg, args);
    }
  }

  /**
   * A finished voice reply (the speaker answering a plain-language "tell me when #92 merges"): strip its `@follow` lines
   * and start each one as a follow-up for `asker`, in the reply's tab, exactly as if they had typed `/follow`. Returns
   * the text to show; `done` settles once every hive note (the confirmation, or why not) is posted under the reply.
   */
  fromReply(reply: ChatMessage, asker: string | null): { text: string; done: Promise<void> } {
    const { visible, follows } = parseFollows(reply.text);
    if (follows.length === 0) return { text: reply.text, done: Promise.resolve() };
    const note = (text: string) => this.d.post({ author: "hive", text, tab: reply.tab, status: "done", replyTo: reply.id, host: null, redacted: false });
    const done = (async () => {
      if (!asker) return note("_I couldn't start the follow-up: I can't tell who asked for it. Type `/follow <target>` instead._");
      for (const line of follows.slice(0, FOLLOW_MAX_PER_REPLY)) {
        const text = await this.fromLine(asker, reply, line).catch((e: unknown) => `_The follow-up didn't start: ${e instanceof Error ? e.message : String(e)}._`);
        note(text);
      }
      if (follows.length > FOLLOW_MAX_PER_REPLY) note(`_Only the first ${FOLLOW_MAX_PER_REPLY} follow-ups were started._`);
    })();
    return { text: visible || "🔔 Setting up the follow-up.", done };
  }

  /** one `@follow` line's body: `ask <project> <condition>`, or the arguments `/follow` takes */
  private async fromLine(login: string, reply: ChatMessage, line: string): Promise<string> {
    const ask = /^ask\s+(\S+)\s+(.+)$/i.exec(line);
    if (ask) return this.createAsk(login, reply, ask[1]!, ask[2]!);
    const text = await this.create(login, reply, line.split(/\s+/));
    return text === FOLLOW_HELP ? `_I couldn't follow "${line.slice(0, 80)}". Type \`/follow\` to see the targets I can watch._` : text;
  }

  /** the member's pending rows, or why they may not start another */
  private room(login: string): Row[] | string {
    const pending = this.rows(`status = 'pending' AND lower(requester) = ?`, login.toLowerCase());
    return pending.length >= FOLLOW_MAX_PENDING ? `_You already have ${FOLLOW_MAX_PENDING} follow-ups pending. Cancel one with \`/unfollow <id>\`._` : pending;
  }

  private inserter(login: string, tab: string, days: number): (f: NewFollow) => number {
    const created = this.s();
    return (f) =>
      Number(
        this.d.db
          .prepare("INSERT INTO followups (requester, tab, kind, repo, number, qid, key, baseline, label, url, created, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(login, tab, f.kind, f.repo, f.number, f.qid, f.key, f.baseline, f.label, f.url, created, created + days * 86400).lastInsertRowid,
      );
  }

  /**
   * A condition the hub cannot watch ("the triagemaster is the speaker"): ask that project's triagemaster to ANSWER when it
   * holds and follow the relay's q-id, the same fallback a PR or issue the hub cannot see gets.
   */
  private createAsk(login: string, msg: ChatMessage, projectId: string, condition: string): string {
    const pending = this.room(login);
    if (typeof pending === "string") return pending;
    const project =
      this.d.projects().find((p) => p.id.toLowerCase() === projectId.toLowerCase()) ?? this.d.projects().find((p) => p.id === msg.tab);
    if (!project) return `_I couldn't start the follow-up: there is no project "${projectId}" to ask._`;
    const what = condition.replace(/\s+/g, " ").trim().replace(/[.?!]+$/, "").slice(0, FOLLOW_CONDITION_MAX);
    const label = `when ${what}`;
    const dup = pending.find((r) => r.kind === "qid" && r.label.toLowerCase() === label.toLowerCase());
    if (dup) return `You are already following ${this.show(dup)} (#${dup.id}).`;
    const text = `${login} wants to know when ${what}. Reply ANSWER [q<id>] when it is true, saying what changed.`;
    const { note, qid } = this.d.relay.sendQ({ project: project.id, to: "tm", text }, msg, login);
    if (!qid) return `_I couldn't start the follow-up._ ${note}`;
    const id = this.inserter(login, msg.tab, FOLLOW_DEFAULT_DAYS)({ kind: "qid", repo: null, number: null, qid, key: null, baseline: null, label, url: null });
    return `🔔 I asked ${project.name}'s triagemaster to ANSWER ${label} (#${id}, relay ${qid}); I'll tell you here. I'll watch for ${FOLLOW_DEFAULT_DAYS} days.`;
  }

  private async create(login: string, msg: ChatMessage, args: string[]): Promise<string> {
    if (args.length === 0) return FOLLOW_HELP;
    let days = FOLLOW_DEFAULT_DAYS;
    const last = /^(\d+)d$/i.exec(args[args.length - 1] ?? "");
    if (last && args.length > 1) {
      days = Math.min(FOLLOW_MAX_DAYS, Math.max(1, Number(last[1])));
      args = args.slice(0, -1);
    }
    const pending = this.room(login);
    if (typeof pending === "string") return pending;
    const t = this.target(args, msg.tab);
    if (typeof t === "string") return t;
    const dup = pending.find((r) => r.kind === t.kind && r.label.toLowerCase() === t.label.toLowerCase());
    if (dup) return `You are already following ${this.show(dup)} (#${dup.id}).`;
    const insert = this.inserter(login, msg.tab, days);
    const row: NewFollow = { repo: null, number: null, qid: null, key: null, baseline: null, url: null, ...t };
    const until = `I'll watch for ${days} day${days === 1 ? "" : "s"}.`;
    if (t.kind === "setting") {
      const cur = this.d.setting(t.key!);
      if (cur === null) return `_There is no setting "${t.key}". Settings: ${Object.keys(STUDIO_SETTINGS_SPEC).join(", ")}._`;
      const id = insert({ ...row, baseline: cur });
      return `🔔 Following **${t.label}** (#${id}), now ${cur}. I'll tell you here when it changes. ${until}`;
    }
    if (t.kind === "qid") {
      const known = this.d.db.prepare("SELECT 1 FROM relays WHERE qid = ?").get(t.qid);
      if (!known) return `_I don't know a relay "${t.qid}". It looks like \`q1763600000000123\`, shown in the channel's ASK._`;
      const id = insert(row);
      return `🔔 Following relay **${t.qid}** (#${id}). I'll tell you here when its session answers. ${until}`;
    }
    return this.createItem(login, msg, row, until, insert);
  }

  /** a PR or issue: watch it on GitHub when the hub can read it, otherwise ask the triagemaster's session to ANSWER */
  private async createItem(login: string, msg: ChatMessage, row: NewFollow, until: string, insert: (f: NewFollow) => number): Promise<string> {
    const repo = row.repo!;
    const seen = await this.d.github.issue(repo, row.number!).catch(() => null);
    if (seen) {
      const link = `[${row.label}](${seen.html_url})`;
      const done = this.outcome(seen);
      if (done) return `${link} is already ${done}. Nothing to follow.`;
      return `🔔 Following ${link}: ${seen.title} (#${insert({ ...row, url: seen.html_url })}). I'll tell you here when it lands. ${until}`;
    }
    const project = this.d.projects().find((p) => p.repo.toLowerCase() === repo.toLowerCase()) ?? this.d.projects().find((p) => p.id === msg.tab);
    if (!project) return `_I can't see ${row.label} and there is no project session to ask about it._`;
    const text = `${login} wants to know when ${row.label} is done. Reply ANSWER [q<id>] when it is merged, closed or finished, with a link.`;
    const { note, qid } = this.d.relay.sendQ({ project: project.id, to: "tm", text }, msg, login);
    if (!qid) return `_I can't see ${row.label}, and the fallback failed too._ ${note}`;
    const id = insert({ ...row, kind: "qid", qid, url: null });
    return `🔔 I can't see ${row.label} myself, so I asked ${project.name}'s session to ANSWER when it is done (#${id}, relay ${qid}). ${until}`;
  }

  /** the words for a finished target ("merged", "closed", "closed without merging"), or null while it is open */
  private outcome(i: GhIssue): string | null {
    if (i.state !== "closed") return null;
    if (!i.pull_request) return "closed";
    return i.pull_request.merged_at ? "merged" : "closed without merging";
  }

  private target(args: string[], tab: string): (Partial<NewFollow> & Pick<NewFollow, "kind" | "label">) | string {
    const first = args[0] ?? "";
    if (/^setting$/i.test(first)) {
      const want = (args[1] ?? "").toLowerCase();
      const key = Object.entries(STUDIO_SETTINGS_SPEC).find(([k, v]) => k.toLowerCase() === want || v.key === want)?.[0];
      if (!key) return `_Which setting? One of: ${Object.keys(STUDIO_SETTINGS_SPEC).join(", ")}._`;
      return { kind: "setting", key, label: `setting ${key}` };
    }
    if (/^q[0-9a-z]+$/i.test(first) && !first.startsWith("#")) return { kind: "qid", qid: first.toLowerCase(), label: `relay ${first.toLowerCase()}` };
    const url = URL_RE.exec(first);
    if (url) return { kind: url[2]!.toLowerCase() === "pull" ? "pr" : "issue", repo: url[1]!, number: Number(url[3]), label: `${url[1]}#${url[3]}` };
    const ref = REF_RE.exec(first);
    if (ref) {
      const repo = ref[1] ?? (tab === "studio" ? this.d.studioRepo() : this.d.projects().find((p) => p.id === tab)?.repo) ?? null;
      if (!repo) return "_Say which repo: `owner/repo#92`._";
      return { kind: "item", repo, number: Number(ref[2]), label: `${repo}#${ref[2]}` };
    }
    return FOLLOW_HELP;
  }

  private rows(where: string, ...params: unknown[]): Row[] {
    return this.d.db.prepare(`SELECT ${COLS} FROM followups WHERE ${where} ORDER BY id`).all(...params) as Row[];
  }

  private show(r: Row): string {
    return r.url ? `[${r.label}](${r.url})` : r.label;
  }

  /** a member's pending follow-ups */
  list(login: string): Follow[] {
    return this.rows(`status = 'pending' AND lower(requester) = ?`, login.toLowerCase());
  }

  private listText(login: string): string {
    const mine = this.list(login);
    if (mine.length === 0) return "You have no follow-ups pending. `/follow #92` starts one.";
    const left = (r: Row) => {
      const h = Math.max(0, Math.round((r.expires - this.s()) / 3600));
      return h >= 48 ? `${Math.round(h / 24)}d left` : `${h}h left`;
    };
    return [`**Your follow-ups** (cancel with \`/unfollow <id>\`):`, ...mine.map((r) => `- #${r.id} ${this.show(r)} (${r.tab} tab, ${left(r)})`)].join("\n");
  }

  /** cancel one of the member's own pending follow-ups */
  private cancel(login: string, arg: string): string {
    const id = Number(arg.replace(/^#/, ""));
    if (!Number.isInteger(id) || id < 1) return "Which one? `/unfollow <id>`; `/followups` shows the ids.";
    const r = this.d.db
      .prepare("UPDATE followups SET status = 'cancelled', resolved = ? WHERE id = ? AND status = 'pending' AND lower(requester) = ?")
      .run(this.s(), id, login.toLowerCase());
    return r.changes > 0 ? `Cancelled follow-up #${id}.` : `_You have no pending follow-up #${id}._`;
  }

  /** finish a pending row exactly once; true when this call was the one that did */
  private finish(id: number, status: "done" | "expired"): boolean {
    return this.d.db.prepare("UPDATE followups SET status = ?, resolved = ? WHERE id = ? AND status = 'pending'").run(status, this.s(), id).changes > 0;
  }

  private ping(r: Row, text: string): void {
    this.d.post({ author: "hive", text: `🔔 **${r.requester}**, ${text}`, tab: r.tab, status: "done", replyTo: null, host: null, redacted: false });
  }

  /**
   * Look at every pending follow-up: ping the ones whose target landed, expire the old ones. Runs on the hub's
   * GitHub refresh; overlapping calls share one pass. A GitHub error leaves the follow-up pending for the next pass.
   */
  check(): Promise<void> {
    this.checking ??= this.run().finally(() => (this.checking = null));
    return this.checking;
  }

  private async run(): Promise<void> {
    const seen = new Map<string, GhIssue | null>();
    for (const r of this.rows("status = 'pending'")) {
      if (r.expires <= this.s()) {
        if (this.finish(r.id, "expired"))
          this.d.post({ author: "hive", text: `⌛ **${r.requester}**, I stopped following ${this.show(r)} (#${r.id}) because it didn't land in time.`, tab: r.tab, status: "done", replyTo: null, host: null, redacted: false });
        continue;
      }
      try {
        if (r.kind === "setting") {
          const cur = this.d.setting(r.key!);
          if (cur !== null && cur !== r.baseline && this.finish(r.id, "done")) this.ping(r, `**${r.key}** changed from ${r.baseline} to ${cur}.`);
        } else if (r.repo && r.number) {
          const k = `${r.repo.toLowerCase()}#${r.number}`;
          if (!seen.has(k)) seen.set(k, await this.d.github.issue(r.repo, r.number));
          const i = seen.get(k);
          const done = i ? this.outcome(i) : null;
          if (i && done && this.finish(r.id, "done")) this.ping(r, `[${r.label}](${i.html_url}) was ${done}: ${i.title}`);
        }
      } catch {
        /* GitHub hiccup: try again on the next refresh */
      }
    }
  }

  /** a channel message: an ANSWER carrying a followed relay's q-id from the session that was asked */
  onChannel(project: string, m: ChannelMessage): void {
    if (m.type !== "ANSWER") return;
    const tag = /^\[(q[0-9a-z]+)\]\s*/.exec(m.text);
    if (!tag) return;
    const asked = this.d.db.prepare("SELECT handle FROM relays WHERE qid = ? AND project = ?").get(tag[1], project) as { handle: string } | undefined;
    if (!asked || asked.handle.toLowerCase() !== m.from.toLowerCase()) return;
    const answer = scrub(m.text.slice(tag[0].length)).text;
    for (const r of this.rows("status = 'pending' AND kind = 'qid' AND qid = ?", tag[1]))
      if (this.finish(r.id, "done")) this.ping(r, `${m.from}'s session answered about ${r.label}: ${answer}`);
  }
}
