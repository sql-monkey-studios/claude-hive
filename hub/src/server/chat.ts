// Chat memory: the chat's messages in SQLite (each tab is its own conversation), the context a voice host gets with each
// ask, and the transcript: every finished message appended to one text file next to the database, for recovery and audit.
import { appendFileSync, existsSync } from "node:fs";
import type Database from "better-sqlite3";
import type { AskContext, Attachment, ChatMessage, ProjectState, SessionRow, StudioState, TmContext } from "../shared/types.js";
import { sessionRows } from "./sessions.js";

interface Row {
  id: string;
  time: number;
  author: string;
  text: string;
  tab: string;
  status: ChatMessage["status"];
  reply_to: string | null;
  host: string | null;
  redacted: number;
  attachment: string | null;
}

const parseAttachment = (s: string | null): Attachment | null => {
  try {
    return s ? (JSON.parse(s) as Attachment) : null;
  } catch {
    return null;
  }
};

const toMessage = (r: Row): ChatMessage => {
  const attachment = parseAttachment(r.attachment);
  return {
    id: r.id,
    time: r.time,
    author: r.author,
    text: r.text,
    tab: r.tab,
    status: r.status,
    replyTo: r.reply_to,
    host: r.host,
    redacted: r.redacted === 1,
    ...(attachment ? { attachment } : {}),
  };
};

const COLS = "id, time, author, text, tab, status, reply_to, host, redacted, attachment";

const STAMP = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZoneName: "short",
});

/** one transcript entry: a header line, the text, a blank line */
export function transcriptEntry(m: ChatMessage, edited = false): string {
  const p = Object.fromEntries(STAMP.formatToParts(new Date(m.time * 1000)).map((x) => [x.type, x.value]));
  const when = `${p.year}-${p.month}-${p.day} ${p.hour === "24" ? "00" : p.hour}:${p.minute}:${p.second} ${p.timeZoneName}`;
  const who = m.author === "hive" ? `hive${m.host ? ` via ${m.host}` : ""}` : m.author;
  const tags = [m.status === "error" ? "ERROR" : null, edited ? "edited" : null, m.redacted ? "a number was removed" : null].filter(Boolean);
  const head = `=== ${when} | ${m.tab} | ${who}${tags.length ? ` | ${tags.join(", ")}` : ""} | id ${m.id}${m.replyTo ? ` re ${m.replyTo}` : ""}`;
  const file = m.attachment ? `\n[attachment: ${m.attachment.name} (${m.attachment.type}, ${m.attachment.size} bytes), id ${m.attachment.id}]` : "";
  return `${head}\n${m.text.replace(/\r\n?/g, "\n").trimEnd()}${file}\n\n`;
}

const FINAL = new Set<ChatMessage["status"]>(["done", "error"]);

export class ChatLog {
  /**
   * `transcript`: the text file every finished message is appended to (null: none). A new file starts with the whole
   * history already in the database, so it holds every conversation, not just those since it was added.
   */
  constructor(private db: Database.Database, private transcript: string | null = null) {
    db.exec(`CREATE TABLE IF NOT EXISTS chat (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
      author TEXT NOT NULL, text TEXT NOT NULL, tab TEXT NOT NULL, status TEXT NOT NULL,
      reply_to TEXT, host TEXT, redacted INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS chat_status ON chat (status, seq);
    CREATE INDEX IF NOT EXISTS chat_tab ON chat (tab, seq);`);
    // an attachment reference (JSON) was added later: older databases get the column
    if (!(db.prepare("PRAGMA table_info(chat)").all() as { name: string }[]).some((c) => c.name === "attachment"))
      db.exec("ALTER TABLE chat ADD COLUMN attachment TEXT");
    if (transcript && !existsSync(transcript)) {
      const all = (this.db.prepare(`SELECT ${COLS} FROM chat ORDER BY seq`).all() as Row[]).map(toMessage);
      this.write(
        `# ${"Hive chat transcript"}: every finished message, oldest first. Append-only; times in ET.\n\n` +
          all.filter((m) => FINAL.has(m.status)).map((m) => transcriptEntry(m)).join(""),
      );
    }
  }

  private write(text: string) {
    if (!this.transcript || !text) return;
    try {
      appendFileSync(this.transcript, text);
    } catch {
      /* a full or read-only disk must never stop the chat; the database still has every message */
    }
  }

  add(m: ChatMessage): void {
    this.db
      .prepare(`INSERT INTO chat (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(m.id, m.time, m.author, m.text, m.tab, m.status, m.replyTo, m.host, m.redacted ? 1 : 0, m.attachment ? JSON.stringify(m.attachment) : null);
    if (FINAL.has(m.status)) this.write(transcriptEntry(m));
  }

  /** change status, text, host or redacted; returns the updated message, or null when there is no such id */
  update(id: string, patch: Partial<Pick<ChatMessage, "status" | "text" | "host" | "redacted">>): ChatMessage | null {
    const cur = this.get(id);
    if (!cur) return null;
    const m = { ...cur, ...patch };
    this.db
      .prepare("UPDATE chat SET status = ?, text = ?, host = ?, redacted = ? WHERE id = ?")
      .run(m.status, m.text, m.host, m.redacted ? 1 : 0, id);
    // a reply is written once it finishes; a finished message whose text changes later (a control's progress) again, marked edited
    if (FINAL.has(m.status) && (!FINAL.has(cur.status) || m.text !== cur.text)) this.write(transcriptEntry(m, FINAL.has(cur.status)));
    return m;
  }

  get(id: string): ChatMessage | null {
    const r = this.db.prepare(`SELECT ${COLS} FROM chat WHERE id = ?`).get(id) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  /** the attachment with this id, or null: only files a stored message refers to can be fetched */
  attachment(id: string): Attachment | null {
    const r = this.db.prepare("SELECT attachment FROM chat WHERE json_extract(attachment, '$.id') = ?").get(id) as { attachment: string } | undefined;
    return r ? parseAttachment(r.attachment) : null;
  }

  /** the last `n` messages, oldest first */
  recent(n: number): ChatMessage[] {
    const rows = this.db.prepare(`SELECT ${COLS} FROM chat ORDER BY seq DESC LIMIT ?`).all(n) as Row[];
    return rows.reverse().map(toMessage);
  }

  /** the last `n` messages of every tab, oldest first */
  recentPerTab(n: number): ChatMessage[] {
    const rows = this.db
      .prepare(`SELECT ${COLS} FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY tab ORDER BY seq DESC) AS k FROM chat) WHERE k <= ? ORDER BY seq`)
      .all(n) as Row[];
    return rows.map(toMessage);
  }

  /** the last `n` messages of one tab, oldest first */
  recentIn(tab: string, n: number): ChatMessage[] {
    const rows = this.db.prepare(`SELECT ${COLS} FROM chat WHERE tab = ? ORDER BY seq DESC LIMIT ?`).all(tab, n) as Row[];
    return rows.reverse().map(toMessage);
  }

  /** the transcript file's path, or null */
  get transcriptPath(): string | null {
    return this.transcript;
  }

  /** hive replies waiting for a host, oldest first */
  queued(): ChatMessage[] {
    return (this.db.prepare(`SELECT ${COLS} FROM chat WHERE status = 'queued' ORDER BY seq`).all() as Row[]).map(toMessage);
  }

  /** replies left "answering" (e.g. by a hub restart) go back to the queue with their partial text cleared */
  requeueAnswering(): number {
    return this.db.prepare("UPDATE chat SET status = 'queued', text = '', host = NULL WHERE status = 'answering'").run().changes;
  }
}

export const HISTORY = 30;
/** on the studio tab each game's state comes with only its newest channel messages */
export const STUDIO_STREAM = 20;

/** the studio state without what only the site's members may see (#607): a chat reply can end up outside the site */
function withoutPrivate(state: StudioState): StudioState {
  if (!state.hive) return state;
  const { costTrackerUrl: _, ...hive } = state.hive;
  return { ...state, hive };
}

/**
 * what a voice host gets with an ask: the open tab's state, the studio, and that tab's last 30 messages (the reply itself
 * left out). A game tab sees its game; the studio tab sees every game (`projects`), so it can talk about the whole hive.
 */
export function askContext(
  names: { hiveName: string; studioName: string },
  store: {
    state(id: string): ProjectState | null;
    studioState(): StudioState;
    projectIds?(): string[];
    tm?(id: string): TmContext | null;
    /** is this account's voice runner connected right now; null when not known */
    runnerConnected?(handle: string): boolean | null;
    /** the studio-wide health light */
    health?(): AskContext["health"] | null;
    /** hive fixes from the last week and how their verification stands */
    fixes?(): NonNullable<AskContext["fixes"]>;
    /** relayed questions still waiting for an answer (issue #272) */
    relays?(): NonNullable<AskContext["relays"]>;
    /** the last TM handovers with their cause (issue #272) */
    handovers?(): NonNullable<AskContext["handovers"]>;
  },
  chat: ChatLog,
  tab: string,
  replyId: string,
  /** the member-only hub link for an attachment (issue #249); each history message's attachment gets it as `url` (never stored) */
  attachmentUrl?: (a: Attachment) => string,
): AskContext {
  const studio = tab === "studio";
  const projects = studio
    ? (store.projectIds?.() ?? [])
        .map((id) => store.state(id))
        .filter((p): p is ProjectState => !!p)
        .map((p) => ({ ...p, stream: p.stream.slice(-STUDIO_STREAM) }))
    : undefined;
  // the triagemaster's last report (issue #149): a game's tab gets its own, the studio tab one per game that has reported
  const tms: Record<string, TmContext> = {};
  if (studio) for (const id of store.projectIds?.() ?? []) { const t = store.tm?.(id); if (t) tms[id] = t; }
  const tm = studio ? undefined : (store.tm?.(tab) ?? null);
  // every project's accounts on every tab: "which machine is running ticket N" crosses projects
  const sessions: Record<string, SessionRow[]> = {};
  for (const id of new Set([...(store.projectIds?.() ?? []), ...(studio ? [] : [tab])])) {
    const s = store.state(id);
    if (s) sessions[id] = sessionRows(s, store.runnerConnected);
  }
  const health = store.health?.() ?? null;
  return {
    hiveName: names.hiveName,
    studioName: names.studioName,
    tab,
    project: studio ? null : store.state(tab),
    ...(projects ? { projects } : {}),
    studio: withoutPrivate(store.studioState()),
    ...(studio ? { tms } : { tm }),
    sessions,
    ...(health ? { health } : {}),
    ...(store.fixes ? { fixes: store.fixes() } : {}),
    ...(store.relays ? { relays: store.relays() } : {}),
    ...(store.handovers ? { handovers: store.handovers() } : {}),
    history: chat
      .recentIn(tab, HISTORY + 1)
      .filter((m) => m.id !== replyId)
      .slice(-HISTORY)
      .map((m) => (m.attachment && attachmentUrl ? { ...m, attachment: { ...m.attachment, url: attachmentUrl(m.attachment) } } : m)),
  };
}
