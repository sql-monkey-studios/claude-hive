// The daemon's link to the hub (spec section 5, #326): the machine side of `report`, `live`, `fire` and `claim`.
//
// One connection per (hub, account): each is signed in with that account's own gh token (Authorization: GitHub <token>,
// held in memory only, never written), so the hub only ever hears about an account from a connection signed in as it.
// On connecting, the connection claims its account for this machine; an account runs on one machine at a time, so a
// refused claim means it runs nothing here. Each tick every connection reports the account (live once its claim is
// accepted), this machine's children and every check; the hub answers with `live` per hive. A connection that is down
// is reopened on the next tick, and one that has stopped answering is closed and reopened (SILENT_MS). Nothing degrades silently: a connection that is not open, a refused claim and any
// protocol-error the hub sends all make the next report an error (check H02).
import { readChildren } from "./supervise.js";
import type { HiveConfig, MachineConfig } from "./shared/config.js";
import type { Asker } from "./ask.js";
import { ACTIVITY_MIN_MS, parseChannelDeliver, scopeHive, type ActivityMsg, type AnswerMsg, type ChannelMsg, type ClaimMsg, type FireMsg, type HubToMachine, type LiveHive, type MachineActivity, type ReportMsg } from "./shared/protocol.js";
import { CHANNEL_RESEND_MS, OUTBOX_EXPIRE_MS, ackFile, appendInbox, outboxFile, pruneAcks, readOutbox, type AckEntry } from "./channel.js";
import type { GhAs } from "./io/ghas.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { currentTm, servedHives, type Live } from "./resolve.js";
import { err, errorText, ok, type Result } from "./result.js";
import type { FireRecord } from "./notify.js";
import type { TickStatus } from "./daemon.js";
import { readUsage, usageReport } from "./usage.js";
import { buildActivity } from "./activity.js";

/** how long a new connection may take to open and have its claim answered before the tick goes on without it */
export const CONNECT_WAIT_MS = 10_000;
/**
 * a connection that has sent a report and heard nothing for this long is closed and opened again (#683): after a sleep or a
 * dropped NAT entry a socket takes sends without error while nothing comes back. The hub answers every report, and this is
 * under TM_FRESH_MS, so with ticks of about a minute the new connection is up before the live state counts as old (a slow
 * tick can miss that, and a running triagemaster pass then ends once)
 */
export const SILENT_MS = 2 * 60_000;
/** how often the daemon looks at its activity (#423) to send it when it changed; a hub gets it at most every ACTIVITY_MIN_MS */
export const ACTIVITY_FLUSH_MS = 5_000;

/** an activity without its clock: two of these are equal when the machine is doing the same things (#423) */
const activityContent = (a: MachineActivity): string => JSON.stringify({ ...a, at: 0 });

export interface SocketEvents {
  open(): void;
  message(data: string): void;
  close(why: string): void;
}

export interface HubSocket {
  send(data: string): Result<void>;
  close(): void;
}

/** opens a websocket; the real one is wsConnect, tests pass a fake hub */
export type Connect = (url: string, headers: Record<string, string>, on: SocketEvents) => HubSocket;

type Claim = { state: "pending" } | { state: "ok" } | { state: "refused"; why: string };

interface Conn {
  key: string;
  hubUrl: string;
  login: string;
  hives: string[];
  sock: HubSocket | null;
  open: boolean;
  claim: Claim;
  /** when the hub was last heard on this socket (its opening, then each frame) */
  heardAt: number;
  /** a report went out and nothing has come back since */
  unanswered: boolean;
  /** why the connection is down, when it is */
  down: string | null;
  /** protocol-errors and refusals since the last report */
  problems: string[];
  waiters: (() => void)[];
}

/** the hub's websocket for a hive's hubUrl */
export function wsUrl(hubUrl: string): string {
  const u = new URL(hubUrl);
  u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
  u.pathname = "/voice/ws";
  u.search = "";
  return u.toString();
}

export function toLive(h: LiveHive, receivedAt: number): Live {
  return { tm: h.tm, receivedAt, assignments: h.assignments, pausedNow: h.pausedNow, upgradeTarget: h.upgradeTarget, error: h.error, ...(h.usage ? { usage: h.usage } : {}), ...(h.noWorkflowScope ? { noWorkflowScope: h.noWorkflowScope } : {}) };
}

export class HubLink {
  private conns = new Map<string, Conn>();
  private lives = new Map<string, Live>();
  private machineId = "";
  /** answers the hub's chat asks (#376); without one an ask is answered with an error */
  private asker: Asker | null = null;
  /** the recovery drill (drill.ts) has the hub connection blocked until this time; 0 = not blocked */
  private blockedUntil = 0;
  /** outbox messages on the wire, by id, with when they were sent: no ack by CHANNEL_RESEND_MS sends them again (channel.ts) */
  private inFlight = new Map<string, number>();
  /** the activity last sent to the hub (without its clock) and when a frame carrying one went out (#423) */
  private activitySent = "";
  private activityAt = -Infinity;

  constructor(
    private io: Io,
    private p: Paths,
    private gh: GhAs,
    private connect: Connect,
    private waitMs = CONNECT_WAIT_MS,
  ) {}

  /**
   * open the connections this machine needs (one per hub and account), close the rest, and wait briefly for new ones.
   * A hive whose config is unreadable gets no connection: check H03 already FAILs for it.
   */
  async sync(machine: MachineConfig, configs: Map<string, Result<HiveConfig>>): Promise<void> {
    this.machineId = machine.machineId;
    if (this.blockedUntil && this.io.now() >= this.blockedUntil) this.blockedUntil = 0;
    if (this.blocked()) return;
    const want = new Map<string, { hubUrl: string; login: string; hives: string[] }>();
    for (const [hive, logins] of servedHives(machine)) {
      const cfg = configs.get(hive);
      if (!cfg?.ok) continue;
      const hubUrl = cfg.value.settings.hubUrl;
      for (const login of logins) {
        const key = `${hubUrl}|${login}`;
        const w = want.get(key) ?? { hubUrl, login, hives: [] };
        w.hives.push(hive);
        want.set(key, w);
      }
    }
    for (const [key, c] of this.conns)
      if (!want.has(key)) {
        c.sock?.close();
        this.conns.delete(key);
      }
    const opening: Promise<void>[] = [];
    for (const [key, w] of want) {
      let c = this.conns.get(key);
      const silent: string[] = [];
      if (c?.sock && c.unanswered && this.io.now() - c.heardAt >= SILENT_MS) {
        silent.push(...c.problems, `nothing from the hub for ${Math.round((this.io.now() - c.heardAt) / 1000)} s: connected again`);
        c.sock.close();
        // a new record: the old socket's late events reach only the old one
        c = undefined;
      }
      if (!c) {
        c = { key, ...w, sock: null, open: false, claim: { state: "pending" }, heardAt: 0, unanswered: false, down: "not connected yet", problems: silent, waiters: [] };
        this.conns.set(key, c);
      }
      c.hives = w.hives;
      if (!c.sock) opening.push(this.open(c));
    }
    await Promise.all(opening);
  }

  /** the recovery drill's fault: close every connection and open none for `ms`; report() says so meanwhile (check H02) */
  block(ms: number): void {
    this.blockedUntil = this.io.now() + ms;
    for (const c of this.conns.values()) c.sock?.close();
    this.conns.clear();
  }

  /** lift the drill's block now; the next sync reconnects */
  unblock(): void {
    this.blockedUntil = 0;
  }

  blocked(): boolean {
    return this.blockedUntil > this.io.now();
  }

  /** at least one connection, every one open with its claim answered: what the drill calls a healed hub link */
  healthy(): boolean {
    return !this.blocked() && this.conns.size > 0 && [...this.conns.values()].every((c) => c.open && c.sock && c.claim.state !== "pending");
  }

  private async open(c: Conn): Promise<void> {
    const auth = await this.gh.authHeader(c.login);
    if (!auth.ok) {
      c.down = `no GitHub login for ${c.login} on this machine: ${auth.error}`;
      return;
    }
    let url: string;
    try {
      url = wsUrl(c.hubUrl);
    } catch (e) {
      c.down = `bad hubUrl ${c.hubUrl}: ${errorText(e)}`;
      return;
    }
    c.claim = { state: "pending" };
    const settled = new Promise<void>((res) => c.waiters.push(res));
    const settle = () => {
      for (const w of c.waiters.splice(0)) w();
    };
    c.sock = this.connect(url, { Authorization: auth.value }, {
      open: () => {
        c.open = true;
        c.down = null;
        c.heardAt = this.io.now();
        c.unanswered = false;
        const claim: ClaimMsg = { type: "claim", login: c.login, machineId: this.machineId };
        const s = c.sock?.send(JSON.stringify(claim));
        if (s && !s.ok) c.problems.push(`claim for ${c.login} not sent: ${s.error}`);
      },
      message: (data) => {
        c.heardAt = this.io.now();
        c.unanswered = false;
        this.onMessage(c, data);
        if (c.claim.state !== "pending") settle();
      },
      close: (why) => {
        c.open = false;
        c.sock = null;
        c.claim = { state: "pending" };
        c.down = `connection closed: ${why}`;
        settle();
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([settled, new Promise<void>((res) => (timer = setTimeout(res, this.waitMs)))]);
    if (timer) clearTimeout(timer);
  }

  setAsker(a: Asker): void {
    this.asker = a;
  }

  /** this machine is the hive's elected TM for `login`, by the hub's live state received this run and lately */
  isTm(hive: string, login: string): boolean {
    const tm = currentTm(this.lives.get(hive.toLowerCase()), this.io.now());
    return !!tm && tm.login.toLowerCase() === login.toLowerCase() && tm.machineId === this.machineId;
  }

  private onMessage(c: Conn, data: string): void {
    let m: HubToMachine;
    try {
      m = JSON.parse(data) as HubToMachine;
    } catch {
      c.problems.push(`the hub sent something that is not JSON`);
      return;
    }
    if (m.type === "ask") {
      // the answer goes back on the connection the ask came on
      const send = (a: AnswerMsg) => c.sock?.send(JSON.stringify(a)) ?? err("the connection is not open");
      if (!this.asker) {
        if (typeof m.id === "string") send({ type: "answer", id: m.id, error: "this machine cannot answer chat questions" });
        return;
      }
      this.asker.handle(m, c.login, c.hives, send);
      return;
    }
    if (m.type === "channel") {
      this.receiveChannel(c, m);
      return;
    }
    if (m.type === "channel-ack") {
      if (this.inFlight.has(m.id)) this.finishOutbox(m.id, m.ok, m.error);
      return;
    }
    if (m.type === "claim-result") {
      if (m.login !== c.login) return;
      c.claim = m.ok ? { state: "ok" } : { state: "refused", why: m.error ?? (m.heldBy ? `live on machine ${m.heldBy}` : "refused") };
      if (!m.ok) c.problems.push(`the hub refused ${c.login} on this machine: ${c.claim.state === "refused" ? c.claim.why : ""}`);
    } else if (m.type === "protocol-error") {
      c.problems.push(`the hub refused a ${m.about}: ${m.error}`);
      // a channel frame has no id in a protocol-error: every message on the wire is refused with it
      if (m.about === "channel") for (const id of [...this.inFlight.keys()]) this.finishOutbox(id, false, m.error);
    } else if (m.type === "live") {
      const at = this.io.now();
      for (const h of m.hives) {
        const hive = c.hives.find((x) => x.toLowerCase() === h.hive.toLowerCase());
        if (!hive) continue;
        const live = toLive(h, at);
        this.lives.set(h.hive.toLowerCase(), live);
        // cached as it arrives, not only once a tick: a merger and the checks judge its age while a slow tick is still running.
        // A failed write is the daemon's to report when it writes the same state
        writeJson(this.io, this.p.live(hive), live);
      }
    }
  }

  /** the newest live state for a hive: from the hub this run, else the daemon's cache from before a restart, else null */
  live(hive: string): Live | null {
    const have = this.lives.get(hive.toLowerCase());
    if (have) return have;
    const cached = readJson<Live>(this.io, this.p.live(hive));
    return cached.ok && cached.value ? cached.value : null;
  }

  /** send this tick's report on every connection; an error lists every connection that is down or had a problem */
  report(status: TickStatus): Result<void> {
    if (this.blocked()) return err("the hub connection is blocked by the recovery drill (drill.ts)");
    const problems: string[] = [];
    const children = readChildren(this.io, this.p);
    // what the machine is doing (#423) rides on each hub's first open connection: the hub takes it once per machine
    const activity = this.machineId && [...this.conns.values()].some((c) => c.open && c.sock) ? this.activityNow() : null;
    const withActivity = new Set<string>();
    for (const c of this.conns.values()) {
      for (const x of c.problems.splice(0)) problems.push(`${c.hubUrl} as ${c.login}: ${x}`);
      if (!c.open || !c.sock) {
        problems.push(`${c.hubUrl} as ${c.login}: ${c.down ?? "not connected"}`);
        continue;
      }
      const workflowScope = status.workflowScope?.[c.login.toLowerCase()];
      const msg: ReportMsg = {
        type: "report",
        machineId: this.machineId,
        release: status.release,
        at: status.at,
        accounts: [{ login: c.login, hives: c.hives, live: c.claim.state === "ok", usage: usageReport(readUsage(this.io, this.p, c.login)), ...(workflowScope !== undefined ? { workflowScope } : {}) }],
        children: children.map((k) => ({ id: k.id, kind: k.kind, pid: k.pid, crashLoop: k.crashLoop })),
        checks: status.results.map((r) => ({ id: r.id, scope: r.scope, status: r.status, detail: r.detail })),
        asks: true,
        ...(activity && !withActivity.has(c.hubUrl) ? { activity } : {}),
      };
      const s = c.sock.send(JSON.stringify(msg));
      if (s.ok) c.unanswered = true;
      if (s.ok && activity && !withActivity.has(c.hubUrl)) {
        withActivity.add(c.hubUrl);
        this.activitySent = activityContent(activity);
        this.activityAt = this.io.now();
      }
      if (!s.ok) problems.push(`${c.hubUrl} as ${c.login}: report not sent: ${s.error}`);
      if (c.claim.state === "pending") problems.push(`${c.hubUrl} as ${c.login}: the hub has not answered the claim`);
    }
    return problems.length ? err(problems.join("; ")) : ok(undefined);
  }

  /** what this machine is doing now (#423): the children, log tails and inbox, built by activity.ts */
  private activityNow(): MachineActivity {
    return buildActivity(this.io, this.p, this.io.now());
  }

  /**
   * send what this machine is doing (#423) to each hub it has an open connection to, once it changed since it was last sent,
   * and at most once per ACTIVITY_MIN_MS. The daemon calls it every ACTIVITY_FLUSH_MS; a hub that gets nothing now gets it later.
   */
  flushActivity(): void {
    if (this.blocked() || !this.machineId) return;
    const open = [...this.conns.values()].filter((c) => c.open && c.sock);
    if (!open.length) return;
    const now = this.io.now();
    if (now - this.activityAt < ACTIVITY_MIN_MS) return;
    // looked at now, changed or not: the logs are read at most once per ACTIVITY_MIN_MS
    this.activityAt = now;
    const activity = this.activityNow();
    const content = activityContent(activity);
    if (content === this.activitySent) return;
    const sentTo = new Set<string>();
    for (const c of open) {
      if (sentTo.has(c.hubUrl)) continue;
      const frame: ActivityMsg = { type: "activity", machineId: this.machineId, activity };
      if (c.sock!.send(JSON.stringify(frame)).ok) sentTo.add(c.hubUrl);
    }
    if (sentTo.size) this.activitySent = content;
  }

  /** a FIRE this machine raises itself, or with `clear` ends: to each hive it concerns (a machine-wide one to every hive served here) */
  fire(f: FireRecord, clear = false): Result<void> {
    const hive = scopeHive(f.scope);
    const targets = [...this.conns.values()].filter((c) => c.open && c.sock && (hive === null || c.hives.some((h) => h.toLowerCase() === hive.toLowerCase())));
    if (!targets.length) return err(hive ? `no open hub connection for ${hive}` : "no open hub connection");
    const sent = new Set<string>();
    const failed: string[] = [];
    for (const c of targets)
      for (const h of hive ? [hive] : c.hives) {
        if (sent.has(h.toLowerCase())) continue;
        const msg: FireMsg = { type: "fire", hive: h, key: f.key, text: f.text, ...(clear ? { clear: true } : {}) };
        const s = c.sock!.send(JSON.stringify(msg));
        if (s.ok) sent.add(h.toLowerCase());
        else failed.push(`${h}: ${s.error}`);
      }
    return failed.length ? err(`FIRE not sent to ${failed.join("; ")}`) : ok(undefined);
  }

  /**
   * send the outbox (channel.ts, #383): each message a session wrote goes out once, as a `channel` frame on its account's
   * own connection, and the hub's `channel-ack` settles it. A message whose account has no open connection waits for the
   * next flush; one not sent within OUTBOX_EXPIRE_MS is given up on, and one with no ack is sent again after CHANNEL_RESEND_MS.
   */
  flushOutbox(): void {
    const now = this.io.now();
    pruneAcks(this.io, this.p, now);
    const names = this.io.list(this.p.channelOutbox);
    if (!names.ok) return;
    for (const name of names.value) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      const sent = this.inFlight.get(id);
      if (sent !== undefined && now - sent < CHANNEL_RESEND_MS) continue;
      const read = readOutbox(this.io, this.p, id);
      if (!read.ok) {
        this.finishOutbox(id, false, read.error);
        continue;
      }
      const e = read.value;
      if (now - e.queuedAt >= OUTBOX_EXPIRE_MS) {
        this.finishOutbox(id, false, "not sent within a day: the daemon could not reach the hub");
        continue;
      }
      const c = this.connFor(e.hive, e.login);
      if (!c) continue;
      const frame: ChannelMsg = { type: "channel", id: e.id, hive: e.hive, kind: e.kind, to: e.to, ref: e.ref, text: e.text };
      if (!c.sock!.send(JSON.stringify(frame)).ok) continue;
      this.inFlight.set(id, now);
    }
  }

  /** the open connection signed in as `login` that serves `hive`: a message goes out on its writer's own connection */
  private connFor(hive: string, login: string): Conn | undefined {
    return [...this.conns.values()].find((c) => c.open && !!c.sock && c.login.toLowerCase() === login.toLowerCase() && c.hives.some((h) => h.toLowerCase() === hive.toLowerCase()));
  }

  /** settle an outbox message: its ack for `hive msg send` is written, then the outbox file goes (kept on a failed write, so it is sent again) */
  private finishOutbox(id: string, ok: boolean, error?: string): void {
    this.inFlight.delete(id);
    const ack: AckEntry = { id, ok, ...(error ? { error } : {}), at: this.io.now() };
    const written = writeJson(this.io, ackFile(this.p, id), ack);
    if (!written.ok) return;
    this.io.remove(outboxFile(this.p, id));
  }

  /** a channel message the hub relayed (#383): kept in the inbox of the hive it names, once; a hive this connection does not serve is ignored */
  private receiveChannel(c: Conn, raw: unknown): void {
    const parsed = parseChannelDeliver(raw);
    if (!parsed.ok) {
      c.problems.push(`the hub relayed a channel message that is not valid: ${parsed.error}`);
      return;
    }
    const msg = parsed.value;
    const hive = c.hives.find((h) => h.toLowerCase() === msg.hive.toLowerCase());
    if (!hive) return;
    const kept = appendInbox(this.io, this.p, hive, msg, this.io.now());
    if (!kept.ok) c.problems.push(`channel message ${msg.id} for ${hive} not kept: ${kept.error}`);
  }

  /** the account's claim on this machine was accepted by the hub */
  claimed(login: string): boolean {
    return [...this.conns.values()].some((c) => c.login === login && c.claim.state === "ok");
  }

  closeAll(): void {
    for (const c of this.conns.values()) c.sock?.close();
    this.conns.clear();
  }
}

/** the real websocket (the `ws` package; Node 20 has no WebSocket client of its own) */
export async function wsConnect(): Promise<Connect> {
  const { WebSocket } = await import("ws");
  return (url, headers, on) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: CONNECT_WAIT_MS });
    let closed = false;
    const close = (why: string) => {
      if (closed) return;
      closed = true;
      on.close(why);
    };
    ws.on("open", () => on.open());
    ws.on("message", (d) => on.message(String(d)));
    ws.on("close", (code, reason) => close(`code ${code}${reason.length ? ` ${String(reason)}` : ""}`));
    ws.on("error", (e) => close(errorText(e)));
    ws.on("unexpected-response", (_req, res) => close(`the hub answered HTTP ${res.statusCode}`));
    return {
      send: (data) => {
        if (ws.readyState !== WebSocket.OPEN) return err("the connection is not open");
        try {
          ws.send(data);
          return ok(undefined);
        } catch (e) {
          return err(errorText(e));
        }
      },
      close: () => ws.close(),
    };
  };
}
