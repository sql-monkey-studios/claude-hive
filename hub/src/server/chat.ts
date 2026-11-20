// Chat memory: the shared chat's messages in SQLite, plus the context a voice host gets with each ask.
import type Database from "better-sqlite3";
import type { AskContext, ChatMessage, ProjectState, StudioState } from "../shared/types.js";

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
}

const toMessage = (r: Row): ChatMessage => ({
  id: r.id,
  time: r.time,
  author: r.author,
  text: r.text,
  tab: r.tab,
  status: r.status,
  replyTo: r.reply_to,
  host: r.host,
  redacted: r.redacted === 1,
});

const COLS = "id, time, author, text, tab, status, reply_to, host, redacted";

export class ChatLog {
  constructor(private db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS chat (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
      author TEXT NOT NULL, text TEXT NOT NULL, tab TEXT NOT NULL, status TEXT NOT NULL,
      reply_to TEXT, host TEXT, redacted INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS chat_status ON chat (status, seq);`);
  }

  add(m: ChatMessage): void {
    this.db
      .prepare(`INSERT INTO chat (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(m.id, m.time, m.author, m.text, m.tab, m.status, m.replyTo, m.host, m.redacted ? 1 : 0);
  }

  /** change status, text, host or redacted; returns the updated message, or null when there is no such id */
  update(id: string, patch: Partial<Pick<ChatMessage, "status" | "text" | "host" | "redacted">>): ChatMessage | null {
    const cur = this.get(id);
    if (!cur) return null;
    const m = { ...cur, ...patch };
    this.db
      .prepare("UPDATE chat SET status = ?, text = ?, host = ?, redacted = ? WHERE id = ?")
      .run(m.status, m.text, m.host, m.redacted ? 1 : 0, id);
    return m;
  }

  get(id: string): ChatMessage | null {
    const r = this.db.prepare(`SELECT ${COLS} FROM chat WHERE id = ?`).get(id) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  /** the last `n` messages, oldest first */
  recent(n: number): ChatMessage[] {
    const rows = this.db.prepare(`SELECT ${COLS} FROM chat ORDER BY seq DESC LIMIT ?`).all(n) as Row[];
    return rows.reverse().map(toMessage);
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

/** what a voice host gets with an ask: the open tab's state, the studio, and the last 30 messages (the reply itself left out) */
export function askContext(
  names: { hiveName: string; studioName: string },
  store: { state(id: string): ProjectState | null; studioState(): StudioState },
  chat: ChatLog,
  tab: string,
  replyId: string,
): AskContext {
  return {
    hiveName: names.hiveName,
    studioName: names.studioName,
    tab,
    project: tab === "studio" ? null : store.state(tab),
    studio: store.studioState(),
    history: chat
      .recent(HISTORY + 1)
      .filter((m) => m.id !== replyId)
      .slice(-HISTORY),
  };
}
