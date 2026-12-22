// Team memory (#596, ADR 0007): the one way a line reaches memory.md on the config repo's default branch. A member's session
// (`hive memory`) posts a change; the hub checks it, commits it as the caller through ConfigWriter and says so in the studio
// chat, so a member sees it and can undo it. Every change ends every running pass in the hive (#512), so changes are capped a day.
import { TEAM_MEMORY_FILE, MEMORY_CHANGES_PER_DAY, MEMORY_CHANGES_PER_LOGIN_PER_DAY, changeMemory, memorySourceProblem, memoryTextProblem, type MemoryResult } from "../shared/core/memory.js";
import type { Parsed } from "../shared/core/protocol.js";
import { LOGIN_RE } from "./hives/github.js";
import type { ConfigWriter } from "./hives/writes.js";
import { scrub } from "./scrub.js";

export interface TeamMemoryDeps {
  /** the site hive's config repo */
  hive: string;
  writer: Pick<ConfigWriter, "editText">;
  membership: { isMember(hive: string, login: string): Promise<Parsed<boolean>> };
  /** one line for the studio chat */
  notify(line: string): void;
  log?: (line: string) => void;
  now?: () => number;
}

export interface MemoryReply {
  status: 200 | 400 | 409 | 429 | 502;
  body: { added?: string; removed?: string; already?: string; error?: string };
}

interface Request {
  add?: { text: string; by: string; source: string };
  remove?: string;
}

const DAY_MS = 24 * 3600_000;
const SECRET = "holds what looks like a secret or a sensitive identifier; it is refused, not stored redacted";
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// GitHub acts on a commit message on the default branch: a closing keyword before a reference closes that issue, and an
// @name notifies that account. Member text goes into the message, so both are broken there (memory.md keeps the words).
const CLOSING = /\b(close[sd]?|fix(?:es|ed)?|resolve[sd]?)(\s*:\s*|\s+)(?=(?:[\w.-]+\/[\w.-]+)?#\d|gh-\d|https?:\/\/(?:www\.)?github\.com\/)/gi;
const inert = (message: string) => message.replace(CLOSING, "$1$2(quoted) ").replace(/@(?=\w)/g, "@ ");

const refuse = (status: 400 | 429 | 502, error: string): MemoryReply => ({ status, body: { error } });

/** the request as `hive memory` sends it, or why it is not one */
function parse(body: unknown): Parsed<Request> {
  const no = (error: string): Parsed<Request> => ({ ok: false, error });
  if (!isObj(body) || (body.add === undefined && body.remove === undefined)) return no("send add or remove (or both)");
  const out: Request = {};
  if (body.remove !== undefined) {
    if (typeof body.remove !== "string" || !body.remove.trim()) return no("remove must be the whole line to take out");
    out.remove = body.remove;
  }
  if (body.add !== undefined) {
    const a = body.add;
    if (!isObj(a) || typeof a.text !== "string" || typeof a.by !== "string" || typeof a.source !== "string") return no("add must be {text, by, source}");
    const problem = memoryTextProblem(a.text) ?? memorySourceProblem(a.source);
    if (problem) return no(problem);
    if (scrub(a.text).redacted) return no(`the text ${SECRET}`);
    if (scrub(a.source).redacted) return no(`the source ${SECRET}`);
    if (!LOGIN_RE.test(a.by)) return no(`${a.by} is not a GitHub login`);
    out.add = { text: a.text, by: a.by, source: a.source };
  }
  return { ok: true, value: out };
}

export class TeamMemory {
  /** the changes of the last 24 hours, oldest first, and the writes under way; a restart forgets them */
  private changes: { at: number; login: string }[] = [];

  constructor(private d: TeamMemoryDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** a slot for one change by `login`, taken before the write so two requests cannot both take the last one; or why there is none */
  private reserve(login: string): { ok: true; free: () => void } | { ok: false; error: string } {
    const now = this.now();
    this.changes = this.changes.filter((c) => now - c.at < DAY_MS);
    const mine = this.changes.filter((c) => c.login === login.toLowerCase());
    /** when a cap lets the next change in: when its oldest counted change is a day old; 0 while under it */
    const until = (list: { at: number }[], cap: number) => (list.length >= cap ? list[list.length - cap]!.at + DAY_MS : 0);
    const hiveUntil = until(this.changes, MEMORY_CHANGES_PER_DAY);
    const loginUntil = until(mine, MEMORY_CHANGES_PER_LOGIN_PER_DAY);
    if (hiveUntil || loginUntil) {
      const cap = loginUntil >= hiveUntil ? `${login} has made ${MEMORY_CHANGES_PER_LOGIN_PER_DAY} team memory changes` : `the hive has had its ${MEMORY_CHANGES_PER_DAY} team memory changes`;
      return { ok: false, error: `${cap} in the last 24 hours; the next is allowed after ${new Date(Math.max(hiveUntil, loginUntil)).toISOString()}` };
    }
    const slot = { at: now, login: login.toLowerCase() };
    this.changes.push(slot);
    return { ok: true, free: () => void (this.changes = this.changes.filter((c) => c !== slot)) };
  }

  /** one change asked for by `login`, a member of the hive (the route checked) */
  async write(login: string, body: unknown): Promise<MemoryReply> {
    const parsed = parse(body);
    if (!parsed.ok) return refuse(400, parsed.error);
    const { add, remove } = parsed.value;
    if (add) {
      const member = await this.d.membership.isMember(this.d.hive, add.by);
      if (!member.ok) return refuse(502, member.error);
      if (!member.value) return refuse(400, `${add.by} is not a member of this hive (a collaborator on its config repo)`);
    }
    const slot = this.reserve(login);
    if (!slot.ok) return refuse(429, slot.error);

    // what the change on the text that was committed did: after a conflict the last call's
    let done: Extract<MemoryResult, { ok: true }> | undefined;
    let committed = false;
    const verb = add && remove !== undefined ? "replaced" : add ? "added" : "removed";
    // a line taken out may have been written by hand, so it is scrubbed before it is repeated anywhere
    const clean = (line: string) => scrub(line).text;
    try {
      const date = new Date(this.now()).toISOString().slice(0, 10);
      const r = await this.d.writer.editText(
        this.d.hive,
        login,
        TEAM_MEMORY_FILE,
        (cur) => {
          const next = changeMemory(cur, parsed.value, date);
          if (!next.ok) return next;
          done = next;
          return { ok: true, value: next.text };
        },
        () => {
          const notes = [done?.added && `Added: ${done.added}`, done?.removed && `Removed: ${clean(done.removed)}`, add && `Source: ${add.source}`].filter(Boolean);
          return inert(`${verb} a team memory line\n\n${notes.join("\n")}`);
        },
      );
      if (!r.ok) return { status: r.status, body: { error: r.error } };
      if (done!.already !== undefined) return { status: 200, body: { already: done!.already } };
      committed = true;
    } finally {
      if (!committed) slot.free();
    }

    const { added, removed } = done!;
    this.d.log?.(`memory: ${login} ${verb} a line`);
    const lines = added && removed !== undefined ? `"${clean(removed)}" is now "${added}"` : `"${added ?? clean(removed!)}"`;
    try {
      this.d.notify(`${login} ${verb} a team memory line${add ? ` for ${add.by}` : ""}: ${lines}${add ? ` (source ${add.source})` : ""}`);
    } catch (e) {
      this.d.log?.(`memory: the chat notice failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return { status: 200, body: { ...(added ? { added } : {}), ...(removed !== undefined ? { removed } : {}) } };
  }
}
