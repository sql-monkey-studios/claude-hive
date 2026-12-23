// SQLite storage. Slice 1 keeps the channel history, so the stream outlives ntfy's 12-hour cache and hub restarts.
// Slice 2 adds the chat (chat.ts).
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import type { ChannelMessage } from "../shared/types.js";
import { ChatLog } from "./chat.js";

export class HubDb {
  private db: Database.Database;
  readonly chat: ChatLog;

  constructor(private path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`CREATE TABLE IF NOT EXISTS messages (
      project TEXT NOT NULL, id TEXT NOT NULL, time INTEGER NOT NULL,
      sender TEXT NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL,
      PRIMARY KEY (project, id));
    CREATE INDEX IF NOT EXISTS messages_time ON messages (project, time);
    -- latestPerSenderType (each sender's newest message per type) seeks this instead of scanning the project twice
    CREATE INDEX IF NOT EXISTS messages_latest ON messages (project, sender, type, time);
    -- the machine channel (issue #135): hub-origin rows have ids "hv-..." and each one is claimed by at most one ntfy twin;
    -- machine_capable = accounts whose listener has said it reads the hub channel (so beacons may go hub-only)
    CREATE TABLE IF NOT EXISTS machine_twin (project TEXT NOT NULL, hv_id TEXT NOT NULL, ntfy_id TEXT, ntfy_time INTEGER, PRIMARY KEY (project, hv_id));
    CREATE INDEX IF NOT EXISTS machine_twin_ntfy ON machine_twin (project, ntfy_id);
    CREATE TABLE IF NOT EXISTS machine_capable (handle TEXT NOT NULL, repo TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (handle, repo));
    CREATE TABLE IF NOT EXISTS discord_cursor (channel TEXT PRIMARY KEY, last_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS discord_intake (message_id TEXT PRIMARY KEY, channel TEXT NOT NULL, project TEXT NOT NULL, issue INTEGER, at INTEGER NOT NULL);
    -- a triagemaster follow-up question carried to the player (comment id), the report it is about, and the bot's message
    CREATE TABLE IF NOT EXISTS discord_ask (comment INTEGER PRIMARY KEY, report TEXT NOT NULL, bot_message TEXT NOT NULL, at INTEGER NOT NULL);
    -- answers the hub still has to record in the config repo's settled log (#565, settled.ts): a row lives seconds; the answers
    -- are on their tickets, so losing the table loses nothing for good. origin = <repo>#<n>@<answeredAt>; phase "record" then
    -- "link" (a superseded entry in another file); title and block carry what the event knew of the question (a call item's
    -- block is in the issue body, not in a member's comment); links are the refs the second phase marks superseded
    CREATE TABLE IF NOT EXISTS settled_outbox (
      origin TEXT PRIMARY KEY, projectId TEXT NOT NULL, repo TEXT NOT NULL, n INTEGER NOT NULL, login TEXT NOT NULL,
      verdict TEXT NOT NULL, reason TEXT, isCall INTEGER NOT NULL DEFAULT 0, notesUrl TEXT, answeredAt TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'record', newRef TEXT, tries INTEGER NOT NULL DEFAULT 0, firstAt INTEGER NOT NULL,
      lastError TEXT, dead INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '', block TEXT, links TEXT NOT NULL DEFAULT '[]');
    -- what a member set for themselves on the site (#642, ADR 0008), login lowercased. Only here: the config repo can be
    -- pushed to from a terminal, and these must not be set from one. Losing the table turns everything off
    CREATE TABLE IF NOT EXISTS member_settings (login TEXT PRIMARY KEY, decide_bypass INTEGER NOT NULL, at INTEGER NOT NULL);`);
    // whether the answer was given without a prompt (#642) came later: a new or older outbox gets the column here
    if (!(this.db.prepare("PRAGMA table_info(settled_outbox)").all() as { name: string }[]).some((c) => c.name === "unprompted"))
      this.db.exec("ALTER TABLE settled_outbox ADD COLUMN unprompted INTEGER NOT NULL DEFAULT 0");
    // the chat transcript lives next to the database (on Fly, the /data volume); an in-memory database keeps none
    this.chat = new ChatLog(this.db, path === ":memory:" ? null : join(dirname(path), "chat-transcript.txt"));
  }

  /** where chat attachments are stored: next to the database (the /data volume on Fly), so they survive restarts; null for an in-memory database */
  get attachmentsDir(): string | null {
    return this.path === ":memory:" ? null : join(dirname(this.path), "chat-attachments");
  }

  /** where a tester's recorded game screen is stored (#536): next to the database, on the /data volume; null for an in-memory database */
  get screenDir(): string | null {
    return this.path === ":memory:" ? null : join(dirname(this.path), "screen");
  }

  /** the connection, for modules that keep their own tables (relay.ts) */
  get raw(): Database.Database {
    return this.db;
  }

  /** whether this member's session may answer decisions in bypass permissions mode without the prompt (#642); off unless they set it */
  decideBypass(login: string): boolean {
    const row = this.db.prepare("SELECT decide_bypass AS v FROM member_settings WHERE login = ?").get(login.toLowerCase()) as { v: number } | undefined;
    return row?.v === 1;
  }

  setDecideBypass(login: string, on: boolean): void {
    this.db
      .prepare("INSERT INTO member_settings (login, decide_bypass, at) VALUES (?, ?, ?) ON CONFLICT (login) DO UPDATE SET decide_bypass = excluded.decide_bypass, at = excluded.at")
      .run(login.toLowerCase(), on ? 1 : 0, Math.floor(Date.now() / 1000));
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
   * A message that came over ntfy and was also sent over the machine channel (dual-published) is one message. When the ntfy copy
   * carries the sender's id (`m.mid`), it pairs with the hub row `hv-<sender>-<mid>`; a copy from an older sender has none, and
   * pairs with an unclaimed hub row from the same sender, type and text (first 200 chars) within 300 s. Two genuine identical
   * sends are two rows and two claims. The ntfy id is recorded with the claim: after a stream reconnect or a hub restart
   * (`since=` is the newest id seen) the same ntfy copy comes again and must not be stored as a new message.
   */
  takeTwin(project: string, m: ChannelMessage): boolean {
    if (this.db.prepare("SELECT 1 FROM machine_twin WHERE project = ? AND ntfy_id = ?").get(project, m.id)) return true;
    const claimed = "id NOT IN (SELECT hv_id FROM machine_twin WHERE project = ?)";
    const r = (
      m.mid
        ? this.db
            .prepare(`SELECT id FROM messages WHERE project = ? AND id = ? AND ${claimed}`)
            .get(project, `hv-${m.from.toLowerCase()}-${m.mid}`, project)
        : this.db
            .prepare(
              `SELECT id FROM messages WHERE project = ? AND id LIKE 'hv-%' AND sender = ? COLLATE NOCASE AND type = ?
                 AND substr(text, 1, 200) = substr(?, 1, 200) AND time BETWEEN ? AND ? AND ${claimed} ORDER BY time, rowid LIMIT 1`,
            )
            .get(project, m.from, m.type, m.text, m.time - 300, m.time + 300, project)
    ) as { id: string } | undefined;
    if (!r) return false;
    this.db.prepare("UPDATE machine_twin SET ntfy_id = ?, ntfy_time = ? WHERE project = ? AND hv_id = ?").run(m.id, m.time, project, r.id);
    this.db.prepare("INSERT OR IGNORE INTO machine_twin (project, hv_id, ntfy_id, ntfy_time) VALUES (?, ?, ?, ?)").run(project, r.id, m.id, m.time);
    return true;
  }

  /** an account's listener reads the machine channel for these repos (lowercase owner/name) */
  markCapable(handle: string, repos: string[], at: number): void {
    const up = this.db.prepare("INSERT INTO machine_capable (handle, repo, at) VALUES (?, ?, ?) ON CONFLICT(handle, repo) DO UPDATE SET at = excluded.at");
    for (const r of repos) up.run(handle.toLowerCase(), r.toLowerCase(), at);
  }

  /** handles whose listener for `repo` reported in at or after `since` (a capability expires without a refresh) */
  capableHandles(repo: string, since: number): Set<string> {
    return new Set(
      (this.db.prepare("SELECT handle FROM machine_capable WHERE repo = ? AND at >= ?").all(repo.toLowerCase(), since) as { handle: string }[]).map((r) => r.handle),
    );
  }

  /** hub-origin (machine channel) messages at or after `since`, every project, oldest first, newest `limit` */
  machineSince(since: number, limit: number): (ChannelMessage & { project: string })[] {
    const rows = this.db
      .prepare(`SELECT project, id, time, sender AS "from", type, text FROM messages WHERE id LIKE 'hv-%' AND time >= ? ORDER BY time DESC, rowid DESC LIMIT ?`)
      .all(since, limit) as (ChannelMessage & { project: string })[];
    return rows.reverse();
  }

  /** newest ntfy message id, for resuming the ntfy stream (machine-channel rows are not ntfy ids; twinned ntfy copies count) */
  lastId(project: string): string | null {
    const r = this.db
      .prepare(
        `SELECT id FROM (
           SELECT id, time, rowid AS o FROM messages WHERE project = ? AND id NOT LIKE 'hv-%'
           UNION ALL SELECT ntfy_id AS id, ntfy_time AS time, rowid AS o FROM machine_twin WHERE project = ? AND ntfy_id IS NOT NULL)
         ORDER BY time DESC, o DESC LIMIT 1`,
      )
      .get(project, project) as { id: string } | undefined;
    return r?.id ?? null;
  }

  close() {
    this.db.close();
  }
}
