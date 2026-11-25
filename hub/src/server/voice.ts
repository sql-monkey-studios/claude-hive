// The voice: members' machines connect out to /voice/ws and answer the shared chat (docs/hub/voice-protocol.md).
// At most one connected host is active: the triagemaster when its runner is connected and can answer, else the lowest
// weekly %, and never one out of usage; the rest are standbys. With no
// host that can answer the voice is asleep and asks wait in the queue. Asks go one at a time to the active host. An ask
// that errors is retried once on the next host, and the host that failed sits out for SICK_MS (LIMIT_MS when its Claude
// said it is out of usage; that ask always waits for a host with usage instead of failing).
import { EventEmitter } from "node:events";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { AskContext, ChatMessage, ChatState, HostToHub, HubToHost, VoiceStatus } from "../shared/types.js";
import type { ChatLog } from "./chat.js";
import { scrub } from "./scrub.js";

export const VOICE_PATH = "/voice/ws";
/** close code for a connection replaced by a newer one from the same member */
export const REPLACED = 4000;
/** default chat switch margin: the role moves on a re-rank only when the active host is this many weekly points worse than the best standby */
export const HYSTERESIS = 10;
/** a host whose ask errored (e.g. its Claude is out of usage) is passed over this long */
export const SICK_MS = 30 * 60_000;
/** a host whose ask failed on a usage or spend limit is passed over this long (then tried again) */
export const LIMIT_MS = 5 * 60 * 60_000;
/** an ask error that means the host's Claude is out of usage (5-hour, weekly or spend limit), not a bug */
export const LIMIT_ERROR = /\b(?:usage|spend|spending|weekly|session|5-hour) limit\b|limit reached|credit balance is too low|out of (?:extra )?usage/i;

export interface VoiceOptions {
  chat: ChatLog;
  /** HUB_VOICE_TOKEN, or null. With neither it nor verifyGitHub the voice is off (every host refused, status asleep) */
  token: string | null;
  /** weekly % per handle (lowercased) from the latest USAGE beacons */
  weekly: () => Map<string, number | null>;
  /**
   * lowercased handles that should speak, best first: the triagemasters, the one holding the most projects first. The
   * first of them that is connected and can answer is the voice; the weekly % only orders hosts outside this list.
   */
  preferred?: () => string[];
  /** the studio's chat_switch_margin (default HYSTERESIS) */
  margin?: () => number;
  /** lowercased handles whose latest USAGE shows the 5-hour or weekly window used up, reset still ahead */
  spent?: () => Set<string>;
  /** the context sent with an ask, built when the ask goes out */
  context: (tab: string, replyId: string) => AskContext;
  /** epoch ms */
  now?: () => number;
  /** liveness check: a host that answers nothing (pong or frame) for one interval is dropped */
  pingMs?: number;
  rerankMs?: number;
  /** a connection that sends no hello in this time is closed */
  helloMs?: number;
  log?: (line: string) => void;
  /** a finished reply's text (already scrubbed) and the question's author; returns the text to store (the relay bridge) */
  onDone?: (reply: ChatMessage, asker: string) => string;
  /** a runner said hello (control.ts sends it the presses waiting for it) */
  onHello?: (handle: string) => void;
  /**
   * GitHub sign-in for runners without HUB_VOICE_TOKEN: the runner sends `Authorization: GitHub <its gh token>`; this
   * returns the token's login (GitHub's /user), or null. The token is checked and dropped, never stored or logged.
   */
  verifyGitHub?: (token: string) => Promise<string | null>;
  /** lowercased handles that may connect by GitHub sign-in (the roster) */
  members?: () => Set<string>;
  /** a runner reported the channel topics its machine uses, repo (owner/name) -> topic */
  onTopics?: (handle: string, topics: Record<string, string>) => void;
  /** a runner's answer to a control */
  onControlResult?: (handle: string, msg: Extract<HostToHub, { type: "control-result" }>) => void;
}

interface Host {
  ws: WebSocket;
  handle: string | null;
  /** the GitHub login the connection signed in as; its hello must name it. null for the shared token */
  verified: string | null;
  alive: boolean;
  /** reply id in flight */
  current: string | null;
  /** unscrubbed text streamed so far, and the scrubbed prefix already relayed */
  raw: string;
  sent: string;
  helloTimer: NodeJS.Timeout | null;
  /** epoch ms until which this host is passed over: its last ask errored */
  sickUntil: number;
}

export interface VoiceEvents {
  message: [ChatMessage];
  delta: [{ id: string; text: string }];
  voice: [VoiceStatus];
}

const HANDLE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const digest = (s: string) => createHash("sha256").update(s).digest();

/** digits, spaces and dashes at the end of a stream may be the start of a number the scrubber can't judge yet */
const UNSETTLED_TAIL = /[\d\s-]*$/;

export class VoiceHub extends EventEmitter<VoiceEvents> {
  private hosts = new Set<Host>();
  /** sha256 of a GitHub token -> its login, for 10 minutes (reconnects don't each call GitHub) */
  private ghCache = new Map<string, { login: string; until: number }>();
  private active: Host | null = null;
  private wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  private timers: NodeJS.Timeout[] = [];
  private lastStatus = "";
  /** reply ids already retried on another host after an error */
  private retried = new Set<string>();
  private now: () => number;

  constructor(private opts: VoiceOptions) {
    super();
    this.setMaxListeners(0);
    this.now = opts.now ?? Date.now;
    // a hub restart drops every host: replies it left mid-answer go back to the queue
    opts.chat.requeueAnswering();
    this.lastStatus = JSON.stringify(this.status());
  }

  get enabled(): boolean {
    return !!this.opts.token || !!this.opts.verifyGitHub;
  }

  // ---- browser side ----

  status(): VoiceStatus {
    return {
      state: this.active ? "awake" : "asleep",
      host: this.active?.handle ?? null,
      standby: [...this.hosts]
        .filter((h) => h.handle && h !== this.active)
        .map((h) => h.handle!)
        .sort(),
      queued: this.opts.chat.queued().length,
    };
  }

  chatState(n = 200): ChatState {
    return { messages: this.opts.chat.recent(n), voice: this.status() };
  }

  /** store a member's message (scrubbed) and its hive reply, queued or sent to the active host */
  submit(author: string, text: string, tab: string): { message: ChatMessage; reply: ChatMessage } {
    const time = Math.floor(this.now() / 1000);
    const s = scrub(text.trim());
    const message: ChatMessage = { id: this.newId(), time, author, text: s.text, tab, status: "done", replyTo: null, host: null, redacted: s.redacted };
    const queued: ChatMessage = { id: this.newId(), time, author: "hive", text: "", tab, status: "queued", replyTo: message.id, host: null, redacted: false };
    this.opts.chat.add(message);
    this.opts.chat.add(queued);
    this.emit("message", message);
    this.emit("message", queued);
    this.pump();
    this.emitStatus();
    return { message, reply: this.opts.chat.get(queued.id) ?? queued };
  }

  /** add a hive message outside an ask (a relayed session's answer) and tell the browsers */
  post(fields: Omit<ChatMessage, "id" | "time">): ChatMessage {
    const m: ChatMessage = { ...fields, id: this.newId(), time: Math.floor(this.now() / 1000) };
    this.opts.chat.add(m);
    this.emit("message", m);
    return m;
  }

  /** change a posted message's text (a control press's progress) and tell the browsers */
  revise(id: string, text: string): void {
    const m = this.opts.chat.update(id, { text });
    if (m) this.emit("message", m);
  }

  // ---- host side ----

  /** send to the connected runner with this handle, active or standby; false when none is connected */
  sendTo(handle: string, msg: HubToHost): boolean {
    for (const h of this.hosts)
      if (h.handle?.toLowerCase() === handle.toLowerCase() && h.ws.readyState === WebSocket.OPEN) {
        this.send(h, msg);
        return true;
      }
    return false;
  }

  /** take websocket upgrades on /voice/ws from the hub's http server, and start the ping and re-rank timers */
  attach(server: Pick<Server, "on">): void {
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => this.upgrade(req, socket, head));
    this.timers.push(setInterval(() => this.ping(), this.opts.pingMs ?? 30_000));
    this.timers.push(setInterval(() => this.rerank(), this.opts.rerankMs ?? 5 * 60_000));
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const h of [...this.hosts]) {
      this.drop(h);
      h.ws.terminate();
    }
    this.wss.close();
  }

  /** the shared token: true. GitHub sign-in: the verified roster login. Otherwise false. */
  private async authorized(header: string | undefined): Promise<true | string | false> {
    if (!header) return false;
    const token = this.opts.token;
    const m = /^Bearer (.+)$/.exec(header.trim());
    // compare fixed-length digests so neither the length nor the content leaks through timing
    if (m) return !!token && timingSafeEqual(digest(m[1]), digest(token));
    const g = /^GitHub (\S+)$/.exec(header.trim());
    if (!g || !this.opts.verifyGitHub) return false;
    const now = this.opts.now?.() ?? Date.now();
    const key = digest(g[1]).toString("hex");
    let login = this.ghCache.get(key);
    if (!login || login.until < now) {
      const l = await this.opts.verifyGitHub(g[1]).catch(() => null);
      if (!l) return false;
      login = { login: l, until: now + 10 * 60_000 };
      this.ghCache.set(key, login);
    }
    return this.opts.members?.().has(login.login.toLowerCase()) ? login.login : false;
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const path = new URL(req.url ?? "/", "http://hub").pathname;
    const refuse = (code: number, reason: string) => {
      socket.end(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    if (path !== VOICE_PATH) return refuse(404, "Not Found");
    void this.authorized(req.headers.authorization).then((who) => {
      if (!who) return refuse(401, "Unauthorized");
      this.wss.handleUpgrade(req, socket, head, (ws) => this.connect(ws, who === true ? null : who));
    });
  }

  /** a host socket that already passed auth (exposed for tests) */
  connect(ws: WebSocket, verified: string | null = null): void {
    const host: Host = { ws, handle: null, verified, alive: true, current: null, raw: "", sent: "", helloTimer: null, sickUntil: 0 };
    this.hosts.add(host);
    host.helloTimer = setTimeout(() => {
      if (!host.handle) ws.close(1008, "hello first");
    }, this.opts.helloMs ?? 10_000);
    ws.on("message", (data, isBinary) => {
      host.alive = true;
      if (isBinary) return;
      let msg: HostToHub;
      try {
        msg = JSON.parse(data.toString()) as HostToHub;
      } catch {
        return;
      }
      this.frame(host, msg);
    });
    ws.on("pong", () => {
      host.alive = true;
    });
    ws.on("close", () => this.drop(host));
    ws.on("error", () => this.drop(host));
  }

  private frame(host: Host, msg: HostToHub) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "hello") return this.hello(host, msg.handle);
    if (msg.type === "topics") {
      if (host.handle && msg.topics && typeof msg.topics === "object") this.opts.onTopics?.(host.handle, msg.topics);
      return;
    }
    if (msg.type === "control-result") {
      if (host.handle) this.opts.onControlResult?.(host.handle, msg);
      return;
    }
    if (!host.handle || typeof msg.id !== "string" || msg.id !== host.current) return;
    if (msg.type === "delta" && typeof msg.text === "string") this.delta(host, msg.text);
    else if (msg.type === "done" && typeof msg.text === "string") this.finish(host, "done", msg.text || host.raw);
    else if (msg.type === "error") this.finish(host, "error", String(msg.error ?? "error"));
  }

  private hello(host: Host, handle: unknown) {
    if (host.handle) return;
    if (typeof handle !== "string" || !HANDLE.test(handle) || (host.verified && host.verified.toLowerCase() !== handle.toLowerCase())) {
      host.ws.close(1008, "bad hello");
      return;
    }
    // a reconnect from the same member replaces the old connection. Close code 4000 tells that runner it was replaced,
    // so a second runner on the member's machines backs off for 10 minutes instead of taking the slot back at once.
    for (const old of [...this.hosts])
      if (old !== host && old.handle?.toLowerCase() === handle.toLowerCase()) {
        this.drop(old);
        old.ws.close(REPLACED, "replaced by a newer connection");
        setTimeout(() => old.ws.terminate(), 2000).unref();
      }
    if (host.helloTimer) clearTimeout(host.helloTimer);
    host.handle = handle;
    this.opts.log?.(`voice: ${handle} connected`);
    if (this.active) {
      this.send(host, { type: "role", active: false });
      // a member coming back after a network blip takes the role back now, not at the next re-rank
      this.rerank();
    } else this.elect();
    this.emitStatus();
    this.opts.onHello?.(handle);
  }

  private weeklyOf(h: Host): number | null {
    return this.opts.weekly().get(h.handle!.toLowerCase()) ?? null;
  }

  /** can this host answer: its usage isn't used up and its last ask didn't error within SICK_MS */
  private usable(h: Host, spent = this.opts.spent?.() ?? new Set<string>()): boolean {
    return h.sickUntil <= this.now() && !spent.has(h.handle!.toLowerCase());
  }

  /** where this host stands in the preferred (triagemaster) order; Infinity when it isn't in it */
  private prefOf(h: Host, pref = this.opts.preferred?.() ?? []): number {
    const i = pref.indexOf(h.handle!.toLowerCase());
    return i < 0 ? Infinity : i;
  }

  /** best first: usable hosts, then the triagemaster order, then lowest weekly %, unknown last, then handle */
  private ranked(hosts: Host[]): Host[] {
    const w = this.opts.weekly();
    const spent = this.opts.spent?.() ?? new Set<string>();
    const pref = this.opts.preferred?.() ?? [];
    const pct = (h: Host) => w.get(h.handle!.toLowerCase()) ?? Infinity;
    const bad = (h: Host) => (this.usable(h, spent) ? 0 : 1);
    const order = (a: Host, b: Host) => {
      const pa = this.prefOf(a, pref), pb = this.prefOf(b, pref);
      return pa === pb ? 0 : pa < pb ? -1 : 1;
    };
    return hosts.filter((h) => h.handle).sort((a, b) => bad(a) - bad(b) || order(a, b) || pct(a) - pct(b) || a.handle!.localeCompare(b.handle!));
  }

  /** make the best usable host active; with none the voice stays asleep and asks wait */
  private elect() {
    if (this.active) return;
    const best = this.ranked([...this.hosts])[0];
    if (!best || !this.usable(best)) return;
    this.active = best;
    this.opts.log?.(`voice: ${best.handle} is active`);
    this.send(best, { type: "role", active: true });
    this.pump();
  }

  /**
   * every few minutes, when a host connects and after a failed ask: move the role to the best standby, never mid-answer.
   * It moves when the active host can't answer and the standby can, or when the standby's weekly % is the chat switch margin better.
   * An active host that can't answer with no standby that can steps down: the voice sleeps until one can (an asleep hub
   * wakes here once a host's usage resets or its sit-out ends).
   */
  rerank(): void {
    const cur = this.active;
    if (!cur) {
      this.elect();
      this.emitStatus();
      return;
    }
    if (cur.current) return;
    const best = this.ranked([...this.hosts].filter((h) => h !== cur))[0];
    if (!best || !this.usable(best)) {
      if (this.usable(cur)) return;
      this.send(cur, { type: "role", active: false });
      this.active = null;
      this.opts.log?.(`voice: ${cur.handle} can't answer and no host can; asleep`);
      this.emitStatus();
      return;
    }
    if (this.usable(cur)) {
      // the triagemaster speaks: it takes the role at once, and nobody takes it from a triagemaster ranked higher
      const pc = this.prefOf(cur), pb = this.prefOf(best);
      if (pc < pb) return;
      if (pb < pc) return this.handOver(cur, best);
      const wa = this.weeklyOf(cur);
      const wb = this.weeklyOf(best);
      if (wb === null || (wa !== null && wa - wb < (this.opts.margin?.() ?? HYSTERESIS))) return;
    }
    this.handOver(cur, best);
  }

  private handOver(cur: Host, best: Host) {
    this.send(cur, { type: "role", active: false });
    this.active = best;
    this.opts.log?.(`voice: ${best.handle} is active (re-rank)`);
    this.send(best, { type: "role", active: true });
    this.pump();
    this.emitStatus();
  }

  /** liveness: drop any host that sent nothing and answered no ping since the last check */
  ping(): void {
    for (const h of [...this.hosts]) {
      if (!h.alive) {
        this.drop(h);
        h.ws.terminate();
        continue;
      }
      h.alive = false;
      if (h.ws.readyState === WebSocket.OPEN) h.ws.ping();
    }
  }

  private drop(host: Host) {
    if (!this.hosts.delete(host)) return;
    if (host.helloTimer) clearTimeout(host.helloTimer);
    if (host.handle) this.opts.log?.(`voice: ${host.handle} disconnected`);
    if (host.current) {
      // back to the queue with the partial text cleared; the next active host is asked again
      const m = this.opts.chat.update(host.current, { status: "queued", text: "", host: null, redacted: false });
      host.current = null;
      if (m) this.emit("message", m);
    }
    if (this.active === host) {
      this.active = null;
      this.elect();
    }
    this.emitStatus();
  }

  /** send the oldest queued ask to the active host, if it is free */
  private pump() {
    const host = this.active;
    while (host && !host.current) {
      const next = this.opts.chat.queued()[0];
      if (!next) return;
      const question = next.replyTo ? this.opts.chat.get(next.replyTo) : null;
      let context: AskContext;
      try {
        if (!question) throw new Error("the question is missing");
        context = this.opts.context(next.tab, next.id);
      } catch (e) {
        const m = this.opts.chat.update(next.id, { status: "error", text: e instanceof Error ? e.message : String(e) });
        if (m) this.emit("message", m);
        continue;
      }
      const m = this.opts.chat.update(next.id, { status: "answering", text: "", host: host.handle, redacted: false })!;
      host.current = next.id;
      host.raw = "";
      host.sent = "";
      this.emit("message", m);
      this.send(host, { type: "ask", id: next.id, from: question!.author, tab: next.tab, text: question!.text, context });
      this.emitStatus();
    }
  }

  private delta(host: Host, text: string) {
    host.raw += text;
    // relay only what the scrubber can judge: hold back a trailing run that may still grow into a number
    const settled = scrub(host.raw.replace(UNSETTLED_TAIL, "")).text;
    if (!settled.startsWith(host.sent) || settled.length === host.sent.length) return;
    const piece = settled.slice(host.sent.length);
    host.sent = settled;
    this.opts.chat.update(host.current!, { text: settled });
    this.emit("delta", { id: host.current!, text: piece });
  }

  private finish(host: Host, status: "done" | "error", text: string) {
    const id = host.current!;
    const s = scrub(text);
    host.current = null;
    host.raw = "";
    host.sent = "";
    if (status === "error") {
      const limit = LIMIT_ERROR.test(text);
      const out = limit ? LIMIT_MS : SICK_MS;
      host.sickUntil = this.now() + out;
      this.opts.log?.(`voice: ${host.handle}'s ask failed${limit ? " (out of usage)" : ""}; passed over for ${out / 60_000} min`);
      if (limit) {
        // never answer with the limit: the ask goes back to the queue for a host with usage (asleep until there is one)
        const m = this.opts.chat.update(id, { status: "queued", text: "", host: null, redacted: false });
        if (m) this.emit("message", m);
        this.rerank();
        this.pump();
        this.emitStatus();
        return;
      }
      const other = [...this.hosts].some((h) => h !== host && h.handle && this.usable(h));
      if (other && !this.retried.has(id)) {
        // ask again on the next host: back to the front of the queue, then hand the role over
        this.retried.add(id);
        const m = this.opts.chat.update(id, { status: "queued", text: "", host: null, redacted: false });
        if (m) this.emit("message", m);
        this.rerank();
        this.pump();
        this.emitStatus();
        return;
      }
    }
    this.retried.delete(id);
    let m = this.opts.chat.update(id, { status, text: s.text, redacted: s.redacted });
    if (m && status === "done" && this.opts.onDone) {
      const asker = (m.replyTo && this.opts.chat.get(m.replyTo)?.author) || "a member";
      let text = m.text;
      try {
        text = this.opts.onDone(m, asker);
      } catch (e) {
        this.opts.log?.(`voice: relay failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (text !== m.text) m = this.opts.chat.update(id, { text }) ?? m;
    }
    if (m) this.emit("message", m);
    this.pump();
    this.emitStatus();
  }

  private send(host: Host, msg: HubToHost) {
    if (host.ws.readyState === WebSocket.OPEN) host.ws.send(JSON.stringify(msg));
  }

  private emitStatus() {
    const s = this.status();
    const j = JSON.stringify(s);
    if (j === this.lastStatus) return;
    this.lastStatus = j;
    this.emit("voice", s);
  }

  private newId(): string {
    return `${this.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  }
}
