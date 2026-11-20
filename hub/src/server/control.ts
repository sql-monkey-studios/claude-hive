// The hub's buttons (docs/hub/voice-protocol.md, "Controls"). A press becomes a control row in SQLite and goes to the
// target member's voice runner over its authenticated socket, which runs one allowlisted hive-control.sh verb in that
// project's checkout. Offline machines get theirs on their next hello. Every press is announced in the shared chat, and
// that one message is revised as the press is sent, done, failed or dropped.
import type Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { CONTROL_VALUES, type ChatMessage, type Control, type ControlAction, type ControlState, type HubToHost } from "../shared/types.js";

/** a queued press older than this is dropped */
export const CONTROL_TTL_S = 24 * 3600;
/** finished presses stay in the project state this long, so the button can show how it went */
export const CONTROL_SHOW_S = 600;

export class ControlError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export interface ControlDeps {
  db: Database.Database;
  /** sends to the connected runner with that handle; false when it is offline */
  send: (handle: string, msg: HubToHost) => boolean;
  /** adds a chat message (voice.post) and later changes its text (voice.revise) */
  post: (fields: Omit<ChatMessage, "id" | "time">) => ChatMessage;
  revise: (id: string, text: string) => void;
  /** the project's name, repo and roster; null for an unknown project */
  project: (id: string) => { name: string; repo: string; accounts: { handle: string; displayName: string; role: string }[] } | null;
  /** the project's state changed (its controls list) */
  changed: (project: string) => void;
  /** a done press, with the state the machine reported */
  onApplied?: (c: Control, state: ControlState | null) => void;
  now?: () => number;
}

interface Row {
  id: string;
  project: string;
  target: string;
  action: ControlAction;
  value: string;
  by: string;
  status: Control["status"];
  error: string | null;
  chat_id: string | null;
  created: number;
  updated: number;
}

const toControl = ({ chat_id: _c, ...r }: Row): Control => r;

export function isControl(action: unknown, value: unknown): action is ControlAction {
  return (action === "ticketmaker" || action === "mode") && typeof value === "string" && CONTROL_VALUES[action].includes(value);
}

/** "turned the ticket-maker off" / "put Sam in MT mode" */
export function controlPhrase(action: ControlAction, value: string, targetName: string): string {
  return action === "ticketmaker" ? `turned the ticket-maker ${value}` : `put ${targetName} in ${value} mode`;
}

export class Controls {
  private now: () => number;

  constructor(private d: ControlDeps) {
    this.now = d.now ?? Date.now;
    d.db.exec(`CREATE TABLE IF NOT EXISTS controls (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, target TEXT NOT NULL, action TEXT NOT NULL, value TEXT NOT NULL,
      by TEXT NOT NULL, status TEXT NOT NULL, error TEXT, chat_id TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS controls_target ON controls (target, status);
    CREATE INDEX IF NOT EXISTS controls_project ON controls (project, updated);`);
  }

  private s(): number {
    return Math.floor(this.now() / 1000);
  }

  /** a member pressed a button. The ticket-maker always goes to the project's triagemaster; mode needs a `target`. */
  request(by: string, project: string, action: unknown, value: unknown, target?: unknown): Control {
    const p = this.d.project(project);
    if (!p) throw new ControlError(404, "no such project");
    if (!isControl(action, value)) throw new ControlError(400, "not an allowed control");
    let who: { handle: string; displayName: string } | undefined;
    if (action === "ticketmaker") {
      who = p.accounts.find((a) => a.role === "triagemaster");
      if (!who) throw new ControlError(409, `${p.name} has no triagemaster yet`);
    } else {
      who = typeof target === "string" ? p.accounts.find((a) => a.handle.toLowerCase() === target.toLowerCase()) : undefined;
      if (!who) throw new ControlError(404, `no account ${String(target)} on ${p.name}`);
    }
    const now = this.s();
    // a newer press for the same switch replaces one still waiting
    for (const old of this.rows("project = ? AND target = ? AND action = ? AND status IN ('queued', 'sent')", project, who.handle, action))
      this.set(old, "replaced", null);
    const row: Row = {
      id: `${now.toString(36)}-${randomBytes(4).toString("hex")}`,
      project, target: who.handle, action, value: value as string, by, status: "queued", error: null, chat_id: null, created: now, updated: now,
    };
    const msg = this.d.post({ author: by, text: this.text(row), tab: project, status: "done", replyTo: null, host: null, redacted: false });
    row.chat_id = msg.id;
    this.d.db
      .prepare("INSERT INTO controls (id, project, target, action, value, by, status, error, chat_id, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.project, row.target, row.action, row.value, row.by, row.status, row.error, row.chat_id, row.created, row.updated);
    this.deliver(row);
    this.d.changed(project);
    return toControl(this.get(row.id)!);
  }

  /** a runner said hello: send it everything still waiting for its handle (sent ones too: the verbs are idempotent) */
  online(handle: string): void {
    for (const r of this.rows("lower(target) = lower(?) AND status IN ('queued', 'sent') ORDER BY created", handle)) this.deliver(r);
  }

  /** a runner's answer; ignored unless the press is waiting on that same handle */
  result(handle: string, msg: { id?: unknown; ok?: unknown; state?: unknown; error?: unknown }): void {
    if (typeof msg.id !== "string") return;
    const r = this.get(msg.id);
    if (!r || r.target.toLowerCase() !== handle.toLowerCase() || (r.status !== "sent" && r.status !== "queued")) return;
    if (msg.ok === true) {
      this.set(r, "done", null);
      const st = msg.state as Partial<ControlState> | undefined;
      const state = st && (st.mode === "AT" || st.mode === "MT") && (st.ticketmaker === "on" || st.ticketmaker === "off") ? (st as ControlState) : null;
      this.d.onApplied?.(toControl(this.get(r.id)!), state);
    } else {
      this.set(r, "failed", String(msg.error ?? "failed").slice(0, 200));
    }
  }

  /** drop presses that waited longer than CONTROL_TTL_S */
  expire(): void {
    for (const r of this.rows("status IN ('queued', 'sent') AND created < ?", this.s() - CONTROL_TTL_S)) this.set(r, "expired", null);
  }

  /** a project's waiting presses plus those finished in the last CONTROL_SHOW_S, oldest first */
  forProject(project: string): Control[] {
    return this.rows("project = ? AND (status IN ('queued', 'sent') OR updated >= ?) ORDER BY created", project, this.s() - CONTROL_SHOW_S).map(toControl);
  }

  private deliver(r: Row) {
    const p = this.d.project(r.project);
    if (!p) return;
    const sent = this.d.send(r.target, { type: "control", id: r.id, repo: p.repo, action: r.action, value: r.value });
    if (sent && r.status !== "sent") this.set(r, "sent", null);
  }

  private set(r: Row, status: Control["status"], error: string | null) {
    r.status = status;
    r.error = error;
    r.updated = this.s();
    this.d.db.prepare("UPDATE controls SET status = ?, error = ?, updated = ? WHERE id = ?").run(status, error, r.updated, r.id);
    if (r.chat_id) this.d.revise(r.chat_id, this.text(r));
    this.d.changed(r.project);
  }

  /** the chat line for a press, as it stands */
  private text(r: Row): string {
    const p = this.d.project(r.project);
    const name = p?.accounts.find((a) => a.handle === r.target)?.displayName ?? r.target;
    const head = `${r.by} ${controlPhrase(r.action, r.value, name)} on ${p?.name ?? r.project}.`;
    const machine = `${name}'s machine`;
    switch (r.status) {
      case "queued":
        return `${head} Waiting for ${machine} to come online.`;
      case "sent":
        return `${head} Sent to ${machine}.`;
      case "done":
        return `${head} Done on ${machine}.`;
      case "failed":
        return `${head} It failed on ${machine}: ${r.error ?? "unknown error"}.`;
      case "expired":
        return `${head} Dropped: ${machine} did not come online within a day.`;
      case "replaced":
        return `${head} Replaced by a newer press.`;
    }
  }

  private get(id: string): Row | null {
    return (this.d.db.prepare("SELECT * FROM controls WHERE id = ?").get(id) as Row | undefined) ?? null;
  }

  private rows(where: string, ...args: unknown[]): Row[] {
    return this.d.db.prepare(`SELECT * FROM controls WHERE ${where}`).all(...args) as Row[];
  }
}
