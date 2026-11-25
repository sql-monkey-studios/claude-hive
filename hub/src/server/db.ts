// SQLite storage. Slice 1 keeps the channel history, so the stream outlives ntfy's 12-hour cache and hub restarts.
// Slice 2 adds the chat (chat.ts).
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import type { ChannelMessage } from "../shared/types.js";
import { ChatLog } from "./chat.js";

export class HubDb {
  private db: Database.Database;
  readonly chat: ChatLog;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`CREATE TABLE IF NOT EXISTS messages (
      project TEXT NOT NULL, id TEXT NOT NULL, time INTEGER NOT NULL,
      sender TEXT NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL,
      PRIMARY KEY (project, id));
    CREATE INDEX IF NOT EXISTS messages_time ON messages (project, time);`);
    // the chat transcript lives next to the database (on Fly, the /data volume); an in-memory database keeps none
    this.chat = new ChatLog(this.db, path === ":memory:" ? null : join(dirname(path), "chat-transcript.txt"));
  }

  /** the connection, for modules that keep their own tables (relay.ts) */
  get raw(): Database.Database {
    return this.db;
  }

  /** true when the message was new */
  addMessage(project: string, m: ChannelMessage): boolean {
    const r = this.db
      .prepare("INSERT OR IGNORE INTO messages (project, id, time, sender, type, text) VALUES (?, ?, ?, ?, ?, ?)")
      .run(project, m.id, m.time, m.from, m.type, m.text);
    return r.changes > 0;
  }

  /** messages at or after `since` (epoch s), oldest first */
  messagesSince(project: string, since: number): ChannelMessage[] {
    return this.db
      .prepare("SELECT id, time, sender AS \"from\", type, text FROM messages WHERE project = ? AND time >= ? ORDER BY time, id")
      .all(project, since) as ChannelMessage[];
  }

  /** the newest message of each sender and type, any age (USAGE, HELLO and TM can be older than the window) */
  latestPerSenderType(project: string): ChannelMessage[] {
    return this.db
      .prepare(`SELECT m.id, m.time, m.sender AS "from", m.type, m.text FROM messages m
        JOIN (SELECT sender, type, MAX(time) AS t FROM messages WHERE project = ? GROUP BY sender, type) x
        ON m.sender = x.sender AND m.type = x.type AND m.time = x.t WHERE m.project = ?`)
      .all(project, project) as ChannelMessage[];
  }

  /** newest message id, for resuming the ntfy stream */
  lastId(project: string): string | null {
    const r = this.db.prepare("SELECT id FROM messages WHERE project = ? ORDER BY time DESC, rowid DESC LIMIT 1").get(project) as
      | { id: string }
      | undefined;
    return r?.id ?? null;
  }

  close() {
    this.db.close();
  }
}
