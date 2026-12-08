// The voice: members' machines connect out to /voice/ws and answer the chat (docs/hub/voice-protocol.md).
// Every tab (each game, and the studio) has its own chat and its own speaker: that game's triagemaster when its runner is
// connected and can answer (the studio's is the triagemaster holding the most games), else the connected host with the
// lowest weekly %, and never one out of usage. Tabs are answered in parallel, one ask at a time per tab, so two members
// talking about two games never wait on each other. A tab with no host that can answer is asleep and its asks wait in
// the queue. An ask that errors is retried once on the next host, and the host that failed is the last choice for
// SICK_MS. One whose Claude said it is out of usage never speaks for LIMIT_MS; that ask waits for a host with usage.
// The new core (#376): the chat's hive's elected TM answers every tab from its machine, on the TM account's own machine
// connection (`ask` out, `answer` back), whenever that machine is connected; the old runners above are only a fallback.
import { EventEmitter } from "node:events";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { AnsweredBy, AskAttachment, AskContext, Attachment, ChatMessage, ChatState, HostToHub, HubToHost, VoiceStatus } from "../shared/types.js";
import {
  ASK_TIMEOUT_MS,
  MAX_ASK_CONTEXT,
  MAX_SUMMARY_PROMPT,
  isMachineType,
  parseMachineMessage,
  type AnswerMsg,
  type AskMsg,
  type ChannelMsg,
  type HubToMachine,
  type LiveMsg,
  type MachineToHub,
  type Parsed,
} from "../shared/core/protocol.js";
import type { ChatLog } from "./chat.js";
import type { ChannelRelay } from "./hives/protocol.js";
import { scrub } from "./scrub.js";

export const VOICE_PATH = "/voice/ws";
/** close code for a connection replaced by a newer one from the same member */
export const REPLACED = 4000;
/** a host whose ask errored is the last choice this long (it still answers when no other host can) */
export const SICK_MS = 30 * 60_000;
/** a host whose ask failed on a usage or spend limit is passed over this long (then tried again) */
export const LIMIT_MS = 5 * 60 * 60_000;
/** an ask error that means the host's Claude is out of usage (5-hour, weekly or spend limit), not a bug */
export const LIMIT_ERROR = /\b(?:usage|spend|spending|weekly|session|5-hour) limit\b|limit reached|credit balance is too low|out of (?:extra )?usage/i;
/** an ask in flight with no answer this long is given up on: the machine's own deadline, and a minute for the network */
export const ASK_DEADLINE_MS = ASK_TIMEOUT_MS + 60_000;
/** the tab for talking about the hive and the studio as a whole */
export const STUDIO_TAB = "studio";

export interface VoiceOptions {
  chat: ChatLog;
  /** HUB_VOICE_TOKEN, or null. With neither it nor verifyGitHub the voice is off (every host refused, status asleep) */
  token: string | null;
  /** weekly % per handle (lowercased) from the latest USAGE beacons; only breaks ties when a tab has no speaker yet */
  weekly: () => Map<string, number | null>;
  /** the chat tabs that always have a speaker: "studio" and every game's id (default: just "studio") */
  tabs?: () => string[];
  /**
   * lowercased handles that should speak for a tab, best first: a game's triagemaster for its tab; for the studio, the
   * triagemasters, the one holding the most games first. The weekly % only orders hosts outside this list.
   */
  preferred?: (tab: string) => string[];
  /** lowercased handles whose latest USAGE shows the 5-hour or weekly window used up, reset still ahead */
  spent?: () => Set<string>;
  /** the context sent with an ask, built when the ask goes out */
  context: (tab: string, replyId: string) => AskContext;
  /** the member-only hub link for an attachment (issue #249); missing: an ask carries no attachment reference */
  attachmentUrl?: (a: Attachment) => string;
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
  /** a runner's triagemaster state record (the caller checks the sender holds the role) */
  onTmState?: (handle: string, msg: Extract<HostToHub, { type: "tm-state" }>) => void;
  /** a runner reported a healthy TM loop (issue #185) */
  onTick?: (handle: string) => void;
  /**
   * a runner forwarded a hive-msg.sh send over the machine channel (issue #135). Returns what to answer; on a stored one with a
   * `msg`, the hub also hands it to every other connected runner. A refusal makes the sender fall back to ntfy.
   */
  onMachine?: (handle: string, msg: Extract<HostToHub, { type: "msg" }>) => MachineResult;
  /** a runner's listener reads the machine channel */
  onCapable?: (handle: string, repos: string[]) => void;
  /** what a runner that just connected is sent: the last 2 hours of machine messages */
  replay?: (handle: string) => Extract<HubToHost, { type: "msg" }>[];
  /** machine messages one runner may send per minute (default 120) */
  msgPerMin?: number;
  /**
   * the hive machine protocol (#326): `report`, `fire` and `claim` from new-core daemons signed in with GitHub. A GitHub
   * login that is not on the roster may connect only when `admit` says it is a member of a hive this hub serves, and then
   * only for these frames: its hello is refused, so it never answers chat, gets asks, presence or the machine channel.
   * Absent: these frames are answered with a protocol-error and the roster alone may connect, as before.
   */
  machines?: {
    admit(login: string): Promise<Parsed<boolean>>;
    handle(login: string, msg: MachineToHub): Promise<HubToMachine[]>;
    live(login: string, machineId: string): Promise<LiveMsg>;
    /** the agent channel (#383): the sender's answer and the frame to relay; absent: channel frames get a protocol-error */
    channel?(login: string, msg: ChannelMsg): Promise<ChannelRelay>;
    /** whether a login is a member of a hive: the relay goes only to machines whose account is (absent: no relay) */
    memberOf?(hive: string, login: string): Promise<Parsed<boolean>>;
  };
  /**
   * the chat's hive and its elected TM (#376): the TM's machine answers every tab while its connection (signed in as the
   * TM, reporting as the TM's machine) is open. null: no TM, or this hub has no hive for the chat.
   */
  chatTm?: () => { hive: string; login: string; machineId: string } | null;
  /** the context a chat ask to the TM's machine carries: everything the hub knows (default: `context`) */
  machineContext?: (tab: string, replyId: string) => Record<string, unknown>;
  /** every account's newest tick, for the presence frame (lowercased handle -> epoch s) */
  ticks?: () => Record<string, number>;
  /** the hub's triagemaster per repo, for the presence frame */
  verdicts?: () => Record<string, string | null>;
}

export type MachineResult =
  | { ok: true; legacy: number; deliver: Omit<Extract<HubToHost, { type: "msg" }>, "type"> | null }
  | { ok: false; error: string };

interface Ask {
  tab: string;
  /** epoch ms it was sent (ASK_DEADLINE_MS) */
  sentAt: number;
  /** unscrubbed text streamed so far, and the scrubbed prefix already relayed */
  raw: string;
  sent: string;
}

interface Host {
  ws: WebSocket;
  handle: string | null;
  /** the GitHub login the connection signed in as; its hello must name it. null for the shared token */
  verified: string | null;
  alive: boolean;
  /** reply id -> the ask in flight on this host (at most one per tab) */
  asks: Map<string, Ask>;
  /** the last role sent: true while it speaks for at least one tab */
  speaking: boolean | null;
  helloTimer: NodeJS.Timeout | null;
  /** epoch ms until which this host is the last choice: its last ask errored */
  sickUntil: number;
  /** epoch ms until which this host never speaks: its Claude said it is out of usage */
  limitUntil: number;
  /** machine-channel sends in the current minute (rate limit) */
  msgWindow: { at: number; n: number };
  /** false for a GitHub login admitted only for the hive machine protocol (#326): it may not say hello */
  roster: boolean;
  /** the machine id from its last accepted `report` (#326), the key for `live` frames; null until then */
  machineId: string | null;
  /** its last `report` said it answers `ask` frames (the core's `asks` capability, #376); an older core never does */
  canAsk: boolean;
  /** hive machine frames run one at a time per connection, in the order they came */
  machineChain: Promise<void>;
}

export interface VoiceEvents {
  message: [ChatMessage];
  delta: [{ id: string; text: string }];
  voice: [VoiceStatus];
}

const HANDLE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** who a host is in the chat: its hello handle, else the GitHub login its machine connection signed in as */
const who = (h: Host) => h.handle ?? h.verified ?? "a machine";
/** a hive machine connection (#376): it reported, so it speaks the machine protocol (`ask` / `answer`) */
const isMachine = (h: Host) => !h.handle && !!h.verified && !!h.machineId;
const digest = (s: string) => createHash("sha256").update(s).digest();

/** digits, spaces and dashes at the end of a stream may be the start of a number the scrubber can't judge yet */
const UNSETTLED_TAIL = /[\d\s-]*$/;

export class VoiceHub extends EventEmitter<VoiceEvents> {
  private hosts = new Set<Host>();
  /** sha256 of a GitHub token -> its login, for 10 minutes (reconnects don't each call GitHub) */
  private ghCache = new Map<string, { login: string; until: number }>();
  /** tab -> the host that speaks for it */
  private speakers = new Map<string, Host>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  private timers: NodeJS.Timeout[] = [];
  private lastStatus = "";
  /** lowercased handle -> epoch seconds its runner last dropped (see liveAt) */
  private lastSeen = new Map<string, number>();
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
    const speakers: Record<string, string> = {};
    for (const [tab, h] of [...this.speakers].sort(([a], [b]) => a.localeCompare(b))) speakers[tab] = who(h);
    const speaking = new Set(this.speakers.values());
    const first = this.speakers.get(STUDIO_TAB) ?? [...this.speakers.values()][0] ?? null;
    return {
      state: this.speakers.size ? "awake" : "asleep",
      host: first ? who(first) : null,
      standby: [...this.hosts]
        .filter((h) => h.handle && !speaking.has(h))
        .map((h) => h.handle!)
        .sort(),
      queued: this.opts.chat.queued().length,
      speakers,
    };
  }

  /** replies waiting for a host */
  queuedCount(): number {
    return this.opts.chat.queued().length;
  }

  /** the last `n` messages of every tab, and the voice status */
  chatState(n = 200): ChatState {
    return { messages: this.opts.chat.recentPerTab(n), voice: this.status() };
  }

  /** store a member's message (scrubbed) and its hive reply, queued or sent to that tab's speaker */
  submit(author: string, text: string, tab: string, attachment?: Attachment): { message: ChatMessage; reply: ChatMessage } {
    const time = Math.floor(this.now() / 1000);
    const s = scrub(text.trim());
    const message: ChatMessage = { id: this.newId(), time, author, text: s.text, tab, status: "done", replyTo: null, host: null, redacted: s.redacted, ...(attachment ? { attachment } : {}) };
    const queued: ChatMessage = { id: this.newId(), time, author: "hive", text: "", tab, status: "queued", replyTo: message.id, host: null, redacted: false };
    this.opts.chat.add(message);
    this.opts.chat.add(queued);
    this.emit("message", message);
    this.emit("message", queued);
    this.refresh();
    return { message, reply: this.opts.chat.get(queued.id) ?? queued };
  }

  /** add a hive message outside an ask (a relayed session's answer) and tell the browsers; `id` is kept when given (the daily digest's day id) */
  post(fields: Omit<ChatMessage, "id" | "time"> & { id?: string }): ChatMessage {
    const m: ChatMessage = { ...fields, id: fields.id ?? this.newId(), time: Math.floor(this.now() / 1000) };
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

  /** send to the connected runner with this handle, speaking or standby; false when none is connected */
  sendTo(handle: string, msg: HubToHost): boolean {
    for (const h of this.hosts)
      if (h.handle?.toLowerCase() === handle.toLowerCase() && h.ws.readyState === WebSocket.OPEN) {
        this.send(h, msg);
        return true;
      }
    return false;
  }

  /**
   * epoch seconds this member's runner was last connected: now while it is, else when it dropped; null when this hub
   * process never saw it (a restart forgets, and the triagemaster rules then fall back to the beacon). Free liveness:
   * no ntfy message is spent on it (state.ts viable, hive-env.sh hive_viable).
   */
  liveAt(handle: string): number | null {
    const key = handle.toLowerCase();
    for (const h of this.hosts) if (h.handle?.toLowerCase() === key) return Math.floor(this.now() / 1000);
    const t = this.lastSeen.get(key);
    return t === undefined ? null : Math.floor(t);
  }

  /**
   * tell every connected runner who is connected, every account's newest tick and the hub's triagemaster per repo, so each
   * machine's scripts can read them (peer-ticks.txt, hub-tm.txt; issue #185); every ping tick and at hello
   */
  private presence(only?: Host) {
    const at = Math.floor(this.now() / 1000);
    const seen: Record<string, number> = {};
    for (const [handle, t] of this.lastSeen) seen[handle] = Math.floor(t);
    for (const h of this.hosts) if (h.handle) seen[h.handle.toLowerCase()] = at;
    const targets = [...(only ? [only] : this.hosts)].filter((h) => h.handle && h.ws.readyState === WebSocket.OPEN);
    if (!targets.length) return;
    const ticks = this.opts.ticks?.();
    const tm = this.opts.verdicts?.();
    for (const h of targets) this.send(h, { type: "presence", at, seen, ...(ticks ? { ticks } : {}), ...(tm ? { tm } : {}) });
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

  /**
   * the shared token: true. GitHub sign-in: the verified login, and whether it is on the roster (a login that is not is
   * admitted only as a hive machine, #326). Otherwise false; "unavailable" when hive membership could not be checked.
   */
  private async authorized(header: string | undefined): Promise<true | { login: string; roster: boolean } | false | "unavailable"> {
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
    if (this.opts.members?.().has(login.login.toLowerCase())) return { login: login.login, roster: true };
    if (!this.opts.machines) return false;
    const admitted = await this.opts.machines.admit(login.login);
    if (!admitted.ok) {
      this.opts.log?.(`machine: could not check ${login.login}'s hive membership: ${admitted.error}`);
      return "unavailable";
    }
    return admitted.value ? { login: login.login, roster: false } : false;
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const path = new URL(req.url ?? "/", "http://hub").pathname;
    const refuse = (code: number, reason: string) => {
      socket.end(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    if (path !== VOICE_PATH) return refuse(404, "Not Found");
    void this.authorized(req.headers.authorization).then((who) => {
      if (who === "unavailable") return refuse(503, "Service Unavailable");
      if (!who) return refuse(401, "Unauthorized");
      this.wss.handleUpgrade(req, socket, head, (ws) => (who === true ? this.connect(ws, null) : this.connect(ws, who.login, who.roster)));
    });
  }

  /** a host socket that already passed auth (exposed for tests); `roster` false: a hive machine only (#326) */
  connect(ws: WebSocket, verified: string | null = null, roster = true): void {
    const host: Host = {
      ws, handle: null, verified, alive: true, asks: new Map(), speaking: null, helloTimer: null, sickUntil: 0, limitUntil: 0, msgWindow: { at: 0, n: 0 },
      roster, machineId: null, canAsk: false, machineChain: Promise.resolve(),
    };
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
    const t = (msg as { type?: unknown }).type;
    if (isMachineType(t)) {
      host.machineChain = host.machineChain.then(() => this.machineFrame(host, t, msg));
      return;
    }
    if (msg.type === "hello") return this.hello(host, msg.handle);
    if (msg.type === "topics") {
      if (host.handle && msg.topics && typeof msg.topics === "object") this.opts.onTopics?.(host.handle, msg.topics);
      return;
    }
    if (msg.type === "tick") {
      if (host.handle) this.opts.onTick?.(host.handle);
      return;
    }
    if (msg.type === "cap") {
      const repos = Array.isArray(msg.repos) ? msg.repos.filter((r: unknown): r is string => typeof r === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) : [];
      if (host.handle && repos.length) this.opts.onCapable?.(host.handle, repos);
      return;
    }
    if (msg.type === "msg") return this.machine(host, msg);
    if (msg.type === "tm-state") {
      if (host.handle && typeof msg.repo === "string") this.opts.onTmState?.(host.handle, msg);
      return;
    }
    if (msg.type === "summary") {
      if (host.handle && typeof msg.id === "string") this.summaryDone(host, msg);
      return;
    }
    if (msg.type === "control-result") {
      if (host.handle) this.opts.onControlResult?.(host.handle, msg);
      return;
    }
    if (!host.handle || typeof msg.id !== "string" || !host.asks.has(msg.id)) return;
    if (msg.type === "delta" && typeof msg.text === "string") this.delta(host, msg.id, msg.text);
    else if (msg.type === "done" && typeof msg.text === "string") this.finish(host, msg.id, "done", msg.text || host.asks.get(msg.id)!.raw);
    else if (msg.type === "error") this.finish(host, msg.id, "error", String(msg.error ?? "error"));
  }

  /** the machine channel (issue #135): answer the sender, then hand a stored message to every other connected runner */
  private machine(host: Host, msg: Extract<HostToHub, { type: "msg" }>) {
    const id = typeof msg.id === "string" ? msg.id.slice(0, 64) : "";
    const nack = (error: string) => this.send(host, { type: "msg-ack", id, ok: false, error });
    if (!host.handle || !this.opts.onMachine) return nack("no machine channel");
    const minute = Math.floor(this.now() / 60_000);
    if (host.msgWindow.at !== minute) host.msgWindow = { at: minute, n: 0 };
    if (++host.msgWindow.n > (this.opts.msgPerMin ?? 120)) return nack("rate limit");
    let r: MachineResult;
    try {
      r = this.opts.onMachine(host.handle, msg);
    } catch {
      return nack("hub error");
    }
    if (!r.ok) return nack(r.error);
    this.send(host, { type: "msg-ack", id, ok: true, legacy: r.legacy });
    if (!r.deliver) return;
    const frame: HubToHost = { type: "msg", ...r.deliver };
    for (const h of this.hosts)
      if (h !== host && h.handle && h.ws.readyState === WebSocket.OPEN) this.send(h, frame);
  }

  /**
   * a hive machine frame (#326): `report`, `fire` or `claim`, from a connection signed in with GitHub. Every refusal is
   * answered with a protocol-error, so a daemon never takes a dropped frame for a delivered one. After a report or claim
   * the machine gets its `live` frame.
   */
  private async machineFrame(host: Host, about: MachineToHub["type"], raw: unknown): Promise<void> {
    const refuse = (error: string) => this.send(host, { type: "protocol-error", about, error });
    if (!this.opts.machines) return refuse("this hub does not take hive machine frames");
    if (!host.verified) return refuse("sign in with Authorization: GitHub <gh token> to send hive machine frames");
    const parsed = parseMachineMessage(raw);
    if (!parsed.ok) return refuse(parsed.error);
    const msg = parsed.value;
    // a hive machine needs no hello: a valid frame keeps the connection
    if (host.helloTimer && !host.handle) {
      clearTimeout(host.helloTimer);
      host.helloTimer = null;
    }
    if (msg.type === "answer") return this.machineAnswer(host, msg);
    if (msg.type === "report" && host.machineId !== msg.machineId) {
      host.machineId = msg.machineId;
      this.opts.log?.(`machine: ${host.verified} reporting as machine ${msg.machineId}`);
    }
    // only a core that advertises `asks` may be the TM's chat speaker: an older one drops the ask and the chat waits for its deadline (#376)
    if (msg.type === "report") host.canAsk = msg.asks === true;
    try {
      if (msg.type === "channel") return await this.channelFrame(host, msg);
      for (const out of await this.opts.machines.handle(host.verified, msg)) this.send(host, out);
      if (msg.type !== "fire" && host.machineId) this.send(host, await this.opts.machines.live(host.verified, host.machineId));
      // a machine that reports may be the TM's: it takes the chat's tabs now, not at the next re-rank (#376)
      if (msg.type === "report") this.refresh();
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.opts.log?.(`machine: ${msg.type} from ${host.verified} failed: ${why}`);
      refuse(`hub error: ${why}`);
    }
  }

  /**
   * an agent-channel message (#383) from a machine: answered on its connection, then relayed to every other connected
   * machine whose signed-in account is a member of the message's hive (the hub's scope for it). A refused message is
   * not relayed.
   */
  private async channelFrame(host: Host, msg: ChannelMsg): Promise<void> {
    const m = this.opts.machines;
    if (!m?.channel || !m.memberOf) return this.send(host, { type: "protocol-error", about: "channel", error: "this hub does not relay the agent channel" });
    const r = await m.channel(host.verified!, msg);
    this.send(host, r.ack);
    if (!r.relay) return this.opts.log?.(`voice: channel ${msg.id} from ${host.verified} refused: ${r.ack.error ?? "refused"}`);
    let relayed = 0;
    for (const h of [...this.hosts]) {
      if (h === host || !h.verified || !h.machineId || h.ws.readyState !== WebSocket.OPEN) continue;
      const member = await m.memberOf(r.relay.hive, h.verified);
      if (!member.ok) this.opts.log?.(`voice: channel ${msg.id} not relayed to ${h.verified}: ${member.error}`);
      else if (member.value) {
        this.send(h, r.relay.frame);
        relayed++;
      }
    }
    this.opts.log?.(`voice: channel ${msg.kind} ${msg.id} from ${host.verified} on ${r.relay.hive} relayed to ${relayed} other machine(s)`);
  }

  /** send every reporting machine its `live` frame (each tick, and when a hive's live state changes) */
  async pushLive(): Promise<void> {
    const machines = this.opts.machines;
    if (!machines) return;
    for (const h of [...this.hosts]) {
      if (!h.verified || !h.machineId || h.ws.readyState !== WebSocket.OPEN) continue;
      try {
        this.send(h, await machines.live(h.verified, h.machineId));
      } catch (e) {
        this.opts.log?.(`machine: live for ${h.verified}@${h.machineId} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /** summarize requests in flight, by id (issue #178) */
  private summaries = new Map<string, { host: Host; resolve: (t: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  /**
   * ask a connected host for one plain-text model answer, outside the chat (the What's new headline). The tab's preferred
   * host (its triagemaster) goes first, then by the usual ranking; hosts that are spent or recently failed are skipped.
   * Rejects at once when no host can answer, and after `timeoutMs` (default 60 s) or when the host drops or errors.
   */
  summarize(tab: string, prompt: string, timeoutMs = 60_000): Promise<string> {
    // the TM's machine first (#376), then the old runners
    const tm = this.tmHost();
    const host = tm && this.usable(tm) ? tm : this.ranked(tab).find((h) => this.usable(h) && h.ws.readyState === WebSocket.OPEN);
    if (!host) return Promise.reject(new Error("no voice host connected"));
    const id = this.newId();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.summaries.delete(id);
        reject(new Error("the voice host did not answer in time"));
      }, timeoutMs);
      this.summaries.set(id, { host, resolve, reject, timer });
      if (host === tm) {
        const hive = this.opts.chatTm?.()?.hive ?? "";
        this.send(host, { type: "ask", id, hive, kind: "summary", tab: "", from: "hub", text: prompt.slice(0, MAX_SUMMARY_PROMPT), context: {} } satisfies AskMsg);
      } else this.send(host, { type: "summarize", id, prompt });
    });
  }

  /**
   * the TM's machine connection for the chat's hive (#376): signed in as the elected TM and reporting as its machine, and
   * open, and its core answers `ask` frames (canAsk). The newest such connection when there are several (a reconnect before the old one dropped).
   */
  private tmHost(): Host | null {
    const tm = this.opts.chatTm?.();
    if (!tm) return null;
    let found: Host | null = null;
    for (const h of this.hosts)
      if (isMachine(h) && h.canAsk && h.verified!.toLowerCase() === tm.login.toLowerCase() && h.machineId === tm.machineId && h.ws.readyState === WebSocket.OPEN) found = h;
    return found;
  }

  /**
   * an `answer` from a machine (#376): only for an ask sent to that very connection; an id it was not asked (one given up
   * on, or sent to another machine) is dropped and logged, never shown in the chat
   */
  private machineAnswer(host: Host, msg: AnswerMsg): void {
    const s = this.summaries.get(msg.id);
    if (s && s.host === host) {
      if ("delta" in msg) return;
      return this.summaryDone(host, "done" in msg ? { id: msg.id, text: msg.done } : { id: msg.id, error: msg.error });
    }
    if (!host.asks.has(msg.id)) {
      this.opts.log?.(`voice: answer ${msg.id} from ${who(host)}@${host.machineId ?? "?"} is for no ask in flight on that connection; dropped`);
      return;
    }
    if ("delta" in msg) this.delta(host, msg.id, msg.delta);
    else if ("done" in msg) this.finish(host, msg.id, "done", msg.done || host.asks.get(msg.id)!.raw);
    else this.finish(host, msg.id, "error", msg.error || "error");
  }

  private summaryDone(host: Host, msg: { id: string; text?: string; error?: string }) {
    const s = this.summaries.get(msg.id);
    if (!s || s.host !== host) return;
    this.summaries.delete(msg.id);
    clearTimeout(s.timer);
    if (typeof msg.text === "string" && msg.text.trim()) s.resolve(scrub(msg.text).text);
    else s.reject(new Error(String(msg.error ?? "empty answer")));
  }

  private hello(host: Host, handle: unknown) {
    if (host.handle) return;
    if (!host.roster) {
      // admitted only as a hive machine (#326): never a voice host
      host.ws.close(1008, "not on the roster");
      return;
    }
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
    // a member coming back after a network blip takes its tabs back now, not at the next re-rank
    this.refresh();
    this.presence(host);
    for (const m of this.opts.replay?.(handle) ?? []) this.send(host, { ...m, replay: true });
    this.opts.onHello?.(handle);
  }

  /** out of usage: its beacon shows a window used up, or its Claude said so within LIMIT_MS. Never speaks. */
  private spentNow(h: Host, spent = this.opts.spent?.() ?? new Set<string>()): boolean {
    // the usage beacons name old runners' handles; a TM machine's usage stops are the hub election's to weigh
    return h.limitUntil > this.now() || (!!h.handle && spent.has(h.handle.toLowerCase()));
  }

  /** 0: can answer. 1: its last ask errored within SICK_MS (last choice). 2: out of usage (never) */
  private level(h: Host, spent = this.opts.spent?.() ?? new Set<string>()): number {
    return this.spentNow(h, spent) ? 2 : h.sickUntil > this.now() ? 1 : 0;
  }

  /** can answer with nothing against it */
  private usable(h: Host, spent = this.opts.spent?.() ?? new Set<string>()): boolean {
    return this.level(h, spent) === 0;
  }

  /** where this host stands in the tab's preferred (triagemaster) order; Infinity when it isn't in it */
  private prefOf(h: Host, pref: string[]): number {
    const i = pref.indexOf(h.handle!.toLowerCase());
    return i < 0 ? Infinity : i;
  }

  /** best first for a tab: usable hosts, then its triagemaster order, then lowest weekly %, unknown last, then handle */
  private ranked(tab: string): Host[] {
    const w = this.opts.weekly();
    const spent = this.opts.spent?.() ?? new Set<string>();
    const pref = this.opts.preferred?.(tab) ?? [];
    const pct = (h: Host) => w.get(h.handle!.toLowerCase()) ?? Infinity;
    const bad = (h: Host) => this.level(h, spent);
    const order = (a: Host, b: Host) => {
      const pa = this.prefOf(a, pref), pb = this.prefOf(b, pref);
      return pa === pb ? 0 : pa < pb ? -1 : 1;
    };
    return [...this.hosts].filter((h) => h.handle).sort((a, b) => bad(a) - bad(b) || order(a, b) || pct(a) - pct(b) || a.handle!.localeCompare(b.handle!));
  }

  private busyOn(h: Host, tab: string): boolean {
    for (const a of h.asks.values()) if (a.tab === tab) return true;
    return false;
  }

  /**
   * pick a tab's speaker, never mid-answer. The triagemaster takes its tab at once, and nobody takes it from one ranked
   * higher; otherwise the speaker moves only when it can't answer and another host can (the weekly % picks a speaker
   * for a tab with none, but never moves one that can still answer). A speaker that can't answer with nobody else who
   * can steps down: the tab sleeps.
   */
  private choose(tab: string) {
    const cur = this.speakers.get(tab);
    if (cur && this.busyOn(cur, tab)) return;
    const best = this.ranked(tab)[0];
    const set = (h: Host | null) => {
      if (h) this.speakers.set(tab, h);
      else this.speakers.delete(tab);
      if (h !== (cur ?? null)) this.opts.log?.(h ? `voice: ${who(h)}${isMachine(h) ? ` (the TM's machine ${h.machineId})` : ""} speaks for ${tab}` : `voice: nobody can answer ${tab}; asleep`);
    };
    // the TM's machine speaks for every tab (#376) unless it is out of usage, or its last answer failed and an old
    // runner can answer meanwhile
    const tm = this.tmHost();
    if (tm && !this.spentNow(tm) && (tm.sickUntil <= this.now() || !best || !this.usable(best))) return set(tm);
    // a machine that is no longer the TM (or reconnected) never keeps a tab
    const stale = cur && isMachine(cur) ? cur : null;
    if (stale) return set(best && !this.spentNow(best) ? best : null);
    if (!best || this.spentNow(best)) return set(cur && !this.spentNow(cur) ? cur : null);
    if (!cur || cur === best || this.spentNow(cur)) return set(best);
    const lc = this.level(cur), lb = this.level(best);
    if (lc !== lb) return lb < lc ? set(best) : undefined;
    const pref = this.opts.preferred?.(tab) ?? [];
    const pc = this.prefOf(cur, pref), pb = this.prefOf(best, pref);
    if (pb < pc) set(best);
  }

  /** the tabs that need a speaker: the configured ones, and any with a reply waiting or in flight */
  private liveTabs(): Set<string> {
    const tabs = new Set(this.opts.tabs?.() ?? [STUDIO_TAB]);
    for (const m of this.opts.chat.queued()) tabs.add(m.tab);
    for (const h of this.hosts) for (const a of h.asks.values()) tabs.add(a.tab);
    return tabs;
  }

  /** re-pick every tab's speaker, tell each runner whether it is answering, then send whatever is waiting */
  private refresh() {
    const tabs = this.liveTabs();
    for (const tab of [...this.speakers.keys()]) if (!tabs.has(tab) || !this.hosts.has(this.speakers.get(tab)!)) this.speakers.delete(tab);
    for (const tab of tabs) this.choose(tab);
    const speaking = new Set(this.speakers.values());
    for (const h of this.hosts) {
      if (!h.handle) continue;
      const on = speaking.has(h);
      if (h.speaking !== on) {
        h.speaking = on;
        this.send(h, { type: "role", active: on });
      }
    }
    this.pump();
    this.emitStatus();
  }

  /** every few minutes, when a host connects and after a failed ask: re-pick the speakers (exposed for tests) */
  rerank(): void {
    this.refresh();
  }

  /** liveness: drop any host that sent nothing and answered no ping since the last check */
  ping(): void {
    this.expireAsks();
    for (const h of [...this.hosts]) {
      if (!h.alive) {
        this.drop(h);
        h.ws.terminate();
        continue;
      }
      h.alive = false;
      if (h.ws.readyState === WebSocket.OPEN) h.ws.ping();
    }
    this.presence();
  }

  private drop(host: Host) {
    if (!this.hosts.delete(host)) return;
    if (host.helloTimer) clearTimeout(host.helloTimer);
    if (host.handle) {
      this.opts.log?.(`voice: ${host.handle} disconnected`);
      // a replacing connection from the same member is already in `hosts`: it is still live
      const key = host.handle.toLowerCase();
      if (![...this.hosts].some((o) => o.handle?.toLowerCase() === key)) this.lastSeen.set(key, this.now() / 1000);
    }
    // replies it was answering go back to the queue with their partial text cleared; the tab's next speaker is asked again
    for (const id of host.asks.keys()) {
      const m = this.opts.chat.update(id, { status: "queued", text: "", host: null, redacted: false });
      if (m) this.emit("message", m);
    }
    host.asks.clear();
    for (const [id, s] of [...this.summaries]) if (s.host === host) { this.summaries.delete(id); clearTimeout(s.timer); s.reject(new Error("the voice host disconnected")); }
    for (const [tab, h] of [...this.speakers]) if (h === host) this.speakers.delete(tab);
    this.refresh();
  }

  /** is this member's voice runner connected right now */
  connected(handle: string): boolean {
    const key = handle.toLowerCase();
    for (const h of this.hosts) if (h.handle?.toLowerCase() === key && h.ws.readyState === WebSocket.OPEN) return true;
    return false;
  }

  /** the answering host against the tab's triagemaster (the first of its preferred list); the studio tab has no single TM */
  private answeredBy(host: Host, tab: string, pref: string[]): AnsweredBy {
    const tm = tab === STUDIO_TAB ? null : (pref[0] ?? null);
    const isTm = !!tm && host.handle!.toLowerCase() === tm;
    let standInReason: string | null = null;
    if (tm && !isTm) {
      const them = [...this.hosts].find((h) => h.handle?.toLowerCase() === tm);
      standInReason = !them ? "its runner is not connected" : this.spentNow(them) ? "it is out of usage" : them.sickUntil > this.now() ? "its last answer failed" : "another host ranked ahead of it";
    }
    return { handle: host.handle!, tm, isTm, standInReason };
  }

  /** send each tab's oldest queued ask to that tab's speaker, if the tab has nothing in flight */
  private pump() {
    for (const next of this.opts.chat.queued()) {
      const host = this.speakers.get(next.tab);
      if (!host || this.busyOn(host, next.tab)) continue;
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
      if (isMachine(host)) {
        this.askMachine(host, next, question!);
        continue;
      }
      const m = this.opts.chat.update(next.id, { status: "answering", text: "", host: host.handle, redacted: false })!;
      host.asks.set(next.id, { tab: next.tab, raw: "", sent: "", sentAt: this.now() });
      this.emit("message", m);
      // a project tab's host is told whether it is the project's triagemaster; a stand-in says so in its reply (issue #168)
      const pref = this.opts.preferred?.(next.tab) ?? [];
      const tm = next.tab === STUDIO_TAB ? undefined : this.prefOf(host, pref) === 0;
      // (issue #250) who answers and why: the TM whenever it is live and has usage; else a stand-in that must say so
      const answeredBy = this.answeredBy(host, next.tab, pref);
      this.opts.log?.(`voice: ask ${next.id} on ${next.tab} answered by ${host.handle}: ${answeredBy.isTm ? "host == TM" : answeredBy.tm ? `stand-in for TM ${answeredBy.tm} (${answeredBy.standInReason})` : "no single TM for this tab"}`);
      this.send(host, { type: "ask", id: next.id, from: question!.author, tab: next.tab, text: question!.text, ...this.askAttachment(question!), context: { ...context, answeredBy }, ...(tm === undefined ? {} : { tm }) });
    }
  }

  /**
   * send one queued chat reply to the TM's machine as an `ask` (#376): the question, who asked, and everything the hub
   * knows, trimmed to MAX_ASK_CONTEXT. A context that cannot be built is the reply's error, never a silent drop.
   */
  private askMachine(host: Host, reply: ChatMessage, question: ChatMessage): void {
    const hive = this.opts.chatTm?.()?.hive;
    let context: Record<string, unknown>;
    try {
      if (!hive) throw new Error("the chat has no hive");
      const built = this.opts.machineContext ? this.opts.machineContext(reply.tab, reply.id) : (this.opts.context(reply.tab, reply.id) as unknown as Record<string, unknown>);
      const a = this.askAttachment(question).attachment;
      context = fitContext(a ? { ...built, attachment: a } : built, MAX_ASK_CONTEXT);
    } catch (e) {
      const m = this.opts.chat.update(reply.id, { status: "error", text: `the hub could not build the question's context: ${e instanceof Error ? e.message : String(e)}` });
      if (m) this.emit("message", m);
      return;
    }
    const m = this.opts.chat.update(reply.id, { status: "answering", text: "", host: who(host), redacted: false })!;
    host.asks.set(reply.id, { tab: reply.tab, raw: "", sent: "", sentAt: this.now() });
    this.emit("message", m);
    this.opts.log?.(`voice: ask ${reply.id} on ${reply.tab} sent to the TM ${who(host)} on machine ${host.machineId}`);
    this.send(host, { type: "ask", id: reply.id, hive, kind: "chat", tab: reply.tab, from: question.author, text: question.text, context } satisfies AskMsg);
  }

  /** asks in flight past ASK_DEADLINE_MS are given up on as errors (a machine that took one and went quiet) */
  expireAsks(): void {
    const now = this.now();
    for (const h of [...this.hosts])
      for (const [id, a] of [...h.asks])
        if (now - a.sentAt >= ASK_DEADLINE_MS) {
          this.opts.log?.(`voice: ask ${id} on ${a.tab}: no answer from ${who(h)} in ${ASK_DEADLINE_MS / 60_000} min; given up`);
          this.finish(h, id, "error", `no answer from ${who(h)}'s machine in ${ASK_DEADLINE_MS / 60_000} minutes`);
        }
  }

  /** the question's attachment as the ask carries it: name, type, size and member-only link; the voice cannot view images (issue #249) */
  private askAttachment(q: ChatMessage): { attachment?: AskAttachment } {
    const a = q.attachment;
    if (!a || !this.opts.attachmentUrl) return {};
    return { attachment: { name: a.name, type: a.type, size: a.size, url: this.opts.attachmentUrl(a), viewable: false } };
  }

  private delta(host: Host, id: string, text: string) {
    const a = host.asks.get(id)!;
    a.raw += text;
    // relay only what the scrubber can judge: hold back a trailing run that may still grow into a number
    const settled = scrub(a.raw.replace(UNSETTLED_TAIL, "")).text;
    if (!settled.startsWith(a.sent) || settled.length === a.sent.length) return;
    const piece = settled.slice(a.sent.length);
    a.sent = settled;
    this.opts.chat.update(id, { text: settled });
    this.emit("delta", { id, text: piece });
  }

  private finish(host: Host, id: string, status: "done" | "error", text: string) {
    const s = scrub(text);
    host.asks.delete(id);
    if (status === "error") {
      const limit = LIMIT_ERROR.test(text);
      const out = limit ? LIMIT_MS : SICK_MS;
      if (limit) host.limitUntil = this.now() + out;
      else host.sickUntil = this.now() + out;
      this.opts.log?.(`voice: ${who(host)}'s ask failed${limit ? " (out of usage)" : ""}; passed over for ${out / 60_000} min`);
      const tm = this.tmHost();
      const other = [...this.hosts].some((h) => h !== host && (h.handle || h === tm) && this.usable(h));
      if (limit || (other && !this.retried.has(id))) {
        // a limit is never the answer: the ask waits for a host with usage (the tab sleeps until there is one). Any
        // other error is asked again once on the next host. Either way it goes back to the front of the queue.
        if (!limit) this.retried.add(id);
        const m = this.opts.chat.update(id, { status: "queued", text: "", host: null, redacted: false });
        if (m) this.emit("message", m);
        this.refresh();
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
    this.refresh();
  }

  private send(host: Host, msg: HubToHost | HubToMachine) {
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

/**
 * the context as it fits in `max` characters of JSON (#376): the longest list anywhere in it is halved, oldest entries
 * first, until it fits; `trimmed` then says so. Lists are histories and feeds, so the newest entries are the ones kept.
 */
export function fitContext(ctx: Record<string, unknown>, max: number): Record<string, unknown> {
  let c = JSON.parse(JSON.stringify(ctx)) as Record<string, unknown>;
  let size = JSON.stringify(c).length;
  let trimmed = false;
  for (let round = 0; size > max && round < 200; round++) {
    let longest: { list: unknown[]; size: number } | null = null;
    const walk = (v: unknown) => {
      if (Array.isArray(v)) {
        if (v.length > 1) {
          const n = JSON.stringify(v).length;
          if (!longest || n > longest.size) longest = { list: v, size: n };
        }
        v.forEach(walk);
      } else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
    };
    walk(c);
    const l = longest as { list: unknown[]; size: number } | null;
    if (!l) break;
    l.list.splice(0, Math.ceil(l.list.length / 2));
    trimmed = true;
    size = JSON.stringify(c).length;
  }
  if (size > max) c = { note: "the hub's context was too large to send; look things up with the tools instead" };
  return trimmed || size > max ? { ...c, trimmed: "the hub's context was cut to fit: the oldest entries of its longest lists are left out" } : c;
}
