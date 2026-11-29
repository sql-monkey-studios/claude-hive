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
    CREATE INDEX IF NOT EXISTS messages_time ON messages (project, time);
    -- the machine channel (issue #135): hub-origin rows have ids "hv-..." and each one is claimed by at most one ntfy twin;
    -- machine_capable = accounts whose listener has said it reads the hub channel (so beacons may go hub-only)
    CREATE TABLE IF NOT EXISTS machine_twin (project TEXT NOT NULL, hv_id TEXT NOT NULL, PRIMARY KEY (project, hv_id));
    CREATE TABLE IF NOT EXISTS machine_capable (handle TEXT PRIMARY KEY, at INTEGER NOT NULL);`);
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

  /**
   * A message that came over ntfy and was also sent over the machine channel (dual-published) is one message: when an unclaimed
   * hub-origin row from the same sender with the same type and text (first 200 chars) sits within 5 minutes, claim it and
   * return true (the caller skips the ntfy copy). Two genuine identical sends are two rows and two claims.
   */
  takeTwin(project: string, m: ChannelMessage): boolean {
    const r = this.db
      .prepare(
        `SELECT id FROM messages WHERE project = ? AND id LIKE 'hv-%' AND sender = ? COLLATE NOCASE AND type = ?
           AND substr(text, 1, 200) = substr(?, 1, 200) AND time BETWEEN ? AND ?
           AND id NOT IN (SELECT hv_id FROM machine_twin WHERE project = ?) ORDER BY time, rowid LIMIT 1`,
      )
      .get(project, m.from, m.type, m.text, m.time - 300, m.time + 300, project) as { id: string } | undefined;
    if (!r) return false;
    this.db.prepare("INSERT OR IGNORE INTO machine_twin (project, hv_id) VALUES (?, ?)").run(project, r.id);
    return true;
  }

  /** an account's listener reads the machine channel */
  markCapable(handle: string, at: number): void {
    this.db.prepare("INSERT INTO machine_capable (handle, at) VALUES (?, ?) ON CONFLICT(handle) DO UPDATE SET at = excluded.at").run(handle.toLowerCase(), at);
  }

  capableHandles(): Set<string> {
    return new Set((this.db.prepare("SELECT handle FROM machine_capable").all() as { handle: string }[]).map((r) => r.handle));
  }

  /** hub-origin (machine channel) messages at or after `since`, every project, oldest first, newest `limit` */
  machineSince(since: number, limit: number): (ChannelMessage & { project: string })[] {
    const rows = this.db
      .prepare(`SELECT project, id, time, sender AS "from", type, text FROM messages WHERE id LIKE 'hv-%' AND time >= ? ORDER BY time DESC, rowid DESC LIMIT ?`)
      .all(since, limit) as (ChannelMessage & { project: string })[];
    return rows.reverse();
  }

  /** newest ntfy message id, for resuming the ntfy stream (machine-channel rows are not ntfy ids) */
  lastId(project: string): string | null {
    const r = this.db.prepare("SELECT id FROM messages WHERE project = ? AND id NOT LIKE 'hv-%' ORDER BY time DESC, rowid DESC LIMIT 1").get(project) as
      | { id: string }
      | undefined;
    return r?.id ?? null;
  }

  close() {
    this.db.close();
  }
}
