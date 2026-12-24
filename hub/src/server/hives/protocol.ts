// The hub's side of the machine protocol (spec section 5, issue #326): takes `report`, `fire` and `claim` from
// machines, keeps live state per hive (live-store.ts), elects each hive's TM, raises the hub's own FIREs (no
// machine reporting for 3 ticks, a check not PASS for 5 minutes, a machine overloaded for hours, a refused claim, a config repo the hub cannot read) and builds
// the `live` frames. Every hive is checked against the signed-in login's membership; nothing of one hive reaches a
// connection that is not a member of it.
import type { RolloutMachine } from "./autoupgrade.js";
import {
  FAIL_FIRE_MS,
  PROTOCOL_TICK_MS,
  STALE_TICKS,
  scopeHive,
  type ActivityMsg,
  type ChannelAckMsg,
  type ChannelDeliverMsg,
  type ChannelMsg,
  type ClaimMsg,
  type ClaimResultMsg,
  type FireMsg,
  type HubToMachine,
  type LiveHive,
  type LiveMsg,
  type MachineActivity,
  type MachineToHub,
  type Parsed,
  type ReportMsg,
  type TmHolder,
  type UsageSnapshot,
} from "../../shared/core/protocol.js";
import { overloadHoursOf } from "../../shared/core/config.js";
import { DEFAULT_ACCOUNT, type HiveDecisions } from "./decisions.js";
import { elect, newElectionMemory, type ElectionMemory, type LiveAccount } from "./election.js";
import type { CheckRow, FireRow, LiveStore, MachineRow } from "./live-store.js";
import { scrubActivity } from "./machine-activity.js";
import { scrub } from "../scrub.js";

export const STALE_MS = STALE_TICKS * PROTOCOL_TICK_MS;
/** channel messages one account may send in a minute: a session that loops must not flood the hive's machines (#383) */
export const CHANNEL_PER_MIN = 30;

/** the hub's answer to a channel message, and the frame to relay to the hive's machines (none when refused) */
export interface ChannelRelay {
  ack: ChannelAckMsg;
  relay: { hive: string; frame: ChannelDeliverMsg } | null;
}

export interface HiveProtocolDeps {
  /** the config repos this hub serves (hub.config.json `hives`), owner/name */
  hives: string[];
  store: LiveStore;
  membership: { isMember(hive: string, login: string): Promise<Parsed<boolean>> };
  decisions: { get(hive: string): Promise<{ decisions: HiveDecisions | null; error: string | null }> };
  /** epoch ms */
  now?: () => number;
  log?: (line: string) => void;
  /** a hive event worth the site's activity feed (a TM change and why), the line naming the hive */
  activity?: (hive: string, line: string) => void;
  /** an agent-channel message (#383) for the site's activity feed: its kind, sender, scrubbed text and the hub's clock (epoch ms) */
  channelEvent?: (hive: string, e: { kind: string; from: string; text: string; at: number }) => void;
  /** send a FIRE to the hive's ntfy topic; resolves to a note on how it went, or the error */
  deliver?: (hive: string, fire: FireRow, topic: string) => Promise<Parsed<string>>;
  /** these hives' live state changed: push `live` to their machines now */
  changed?: (hives: string[]) => void;
  /** a machine's activity (#423) was stored: the site re-reads, so its account rows show it */
  activityChanged?: () => void;
}

export interface HiveView {
  hive: string;
  name: string | null;
  release: string | null;
  tm: TmHolder | null;
  machines: (MachineRow & { stale: boolean })[];
  accounts: { login: string; machineId: string; live: boolean; usage: UsageSnapshot | null; reportedAt: number }[];
  /** every check that is not PASS */
  failing: CheckRow[];
  passing: number;
  /** the logins (lower-cased) whose gh token lacks the `workflow` scope (#689) */
  noWorkflowScope: string[];
  fires: FireRow[];
  /** why the config repo could not be read, if it could not */
  error: string | null;
}

const lc = (s: string) => s.toLowerCase();
const mins = (ms: number) => Math.max(1, Math.round(ms / 60_000));

export class HiveProtocol {
  private now: () => number;
  private startedAt: number;
  /** lowercased hive -> its spelling in hub.config.json */
  private served = new Map<string, string>();
  /** lowercased hive -> when its config first failed to read, in the current run of failures */
  private configErrorSince = new Map<string, number>();
  /** per hive (lowercase): the election's hysteresis memory, in process only */
  private memory = new Map<string, ElectionMemory>();
  /** per account (lowercase): the minute of its channel sends and how many (CHANNEL_PER_MIN), in process only */
  private channelWindow = new Map<string, { minute: number; n: number }>();

  constructor(private d: HiveProtocolDeps) {
    this.now = d.now ?? Date.now;
    this.startedAt = this.now();
    for (const h of d.hives) this.served.set(lc(h), h);
  }

  private log(line: string) {
    this.d.log?.(`hives: ${line}`);
  }

  /** a machine is live while it reported within 3 ticks; just after the hub starts, every machine gets 3 ticks to report */
  private fresh(m: { reportedAt: number }): boolean {
    return this.now() - Math.max(m.reportedAt, this.startedAt) <= STALE_MS;
  }

  /** the served hives this login is a member of; a failed check is an error, never a "no" */
  async memberHives(login: string): Promise<{ hives: string[]; errors: string[] }> {
    const hives: string[] = [];
    const errors: string[] = [];
    for (const h of this.served.values()) {
      const m = await this.d.membership.isMember(h, login);
      if (!m.ok) errors.push(m.error);
      else if (m.value) hives.push(h);
    }
    return { hives, errors };
  }

  /** may this GitHub login use the machine protocol at all: a member of at least one served hive */
  async admit(login: string): Promise<Parsed<boolean>> {
    const r = await this.memberHives(login);
    if (r.hives.length) return { ok: true, value: true };
    if (r.errors.length) return { ok: false, error: r.errors.join("; ") };
    return { ok: true, value: false };
  }

  /** one machine frame from a connection signed in as `login`, its reports naming `machineId` (null before one); returns what to answer */
  async handle(login: string, msg: MachineToHub, machineId: string | null = null): Promise<HubToMachine[]> {
    if (msg.type === "report") return this.report(login, msg);
    if (msg.type === "fire") return this.fire(login, msg, machineId);
    // the chat's answers (#376) belong to the voice hub, which takes them before they get here
    if (msg.type === "answer") return [{ type: "protocol-error", about: "answer", error: "an answer must come on the connection the ask was sent to" }];
    // channel messages are relayed to other machines by the voice hub (channel()), which takes them before they get here
    if (msg.type === "channel") return [{ type: "protocol-error", about: "channel", error: "channel messages are relayed by the voice connection" }];
    if (msg.type === "activity") return this.activity(login, msg);
    return [await this.claim(login, msg)];
  }

  /**
   * a machine's activity (#423) on a connection signed in as a member of a served hive: kept as the machine's latest, scrubbed
   * again here. Activity names no hive of its own: it is admitted for a machine already reported under a hive the login is a member of.
   */
  private async activity(signedIn: string, msg: ActivityMsg): Promise<HubToMachine[]> {
    const member = await this.memberHives(signedIn);
    if (member.errors.length) return [{ type: "protocol-error", about: "activity", error: member.errors.join("; ") }];
    if (!member.hives.length) return [{ type: "protocol-error", about: "activity", error: `${signedIn} is not a member of a hive on this hub` }];
    // activity names no hive of its own, so it is kept only for a machine already reported under a hive this login is a member
    // of, and stored under those hives only: a member of hive X cannot set what hive Y's chat reads for any machine
    const hives = member.hives.filter((h) => this.d.store.machine(lc(h), msg.machineId) !== null);
    if (!hives.length) {
      return [{ type: "protocol-error", about: "activity", error: `machine ${msg.machineId} has not reported under a hive ${signedIn} is a member of` }];
    }
    this.storeActivity(hives, msg.machineId, msg.activity);
    return [];
  }

  private storeActivity(hives: string[], machineId: string, activity: MachineActivity): void {
    const clean = scrubActivity(activity);
    const at = this.now();
    for (const h of new Set(hives.map(lc))) this.d.store.putActivity(h, machineId, clean, at);
    this.d.activityChanged?.();
  }

  /**
   * a member's agent-channel message (#383) on a connection signed in as `login`: refused unless the sender and, for a
   * login it is addressed to, that login are members of a hive this hub serves. The text is scrubbed, recorded in the
   * activity feed, and relayed to the hive's machines by the caller. An account sends CHANNEL_PER_MIN a minute at most.
   */
  async channel(login: string, msg: ChannelMsg): Promise<ChannelRelay> {
    const refuse = (error: string): ChannelRelay => ({ ack: { type: "channel-ack", id: msg.id, ok: false, error }, relay: null });
    const hive = this.served.get(lc(msg.hive));
    if (!hive) return refuse(`${msg.hive}: no such hive on this hub`);
    const sender = await this.d.membership.isMember(hive, login);
    if (!sender.ok) return refuse(sender.error);
    if (!sender.value) return refuse(`${login} is not a member of ${hive}`);
    if (msg.to !== null && msg.to !== "tm") {
      const to = await this.d.membership.isMember(hive, msg.to);
      if (!to.ok) return refuse(to.error);
      if (!to.value) return refuse(`${msg.to} is not a member of ${hive}`);
    }
    const at = this.now();
    const minute = Math.floor(at / 60_000);
    const seen = this.channelWindow.get(lc(login));
    const n = seen && seen.minute === minute ? seen.n + 1 : 1;
    this.channelWindow.set(lc(login), { minute, n });
    if (n > CHANNEL_PER_MIN) return refuse(`rate limit: ${CHANNEL_PER_MIN} channel messages a minute`);
    const text = scrub(msg.text).text;
    const addressed = [msg.to ? `to ${msg.to}` : null, msg.ref ? `re ${msg.ref}` : null].filter(Boolean).join(" ");
    this.d.channelEvent?.(hive, { kind: msg.kind, from: login, text: addressed ? `${addressed}: ${text}` : text, at });
    const frame: ChannelDeliverMsg = { type: "channel", id: msg.id, hive, from: login, kind: msg.kind, to: msg.to, ref: msg.ref, text, at };
    return { ack: { type: "channel-ack", id: msg.id, ok: true }, relay: { hive, frame } };
  }

  /** is `login` a member of `hive` for the relay's scope; a failed check is an error, never a no */
  async memberOf(hive: string, login: string): Promise<Parsed<boolean>> {
    const h = this.served.get(lc(hive));
    return h ? this.d.membership.isMember(h, login) : { ok: true, value: false };
  }

  /** the hive's elected TM now, or null (the chat's answerer, #376) */
  tm(hive: string): TmHolder | null {
    const key = this.served.has(lc(hive)) ? lc(hive) : null;
    return key ? this.d.store.tm(key) : null;
  }

  // ---- report ----

  private async report(signedIn: string, msg: ReportMsg): Promise<HubToMachine[]> {
    const at = this.now();
    const errors: string[] = [];
    const named = new Map<string, string>();
    for (const a of msg.accounts) for (const h of a.hives) named.set(lc(h), h);
    const changed: string[] = [];
    const accepted: string[] = [];
    for (const [key, asNamed] of named) {
      const hive = this.served.get(key);
      const m = hive ? await this.d.membership.isMember(hive, signedIn) : ({ ok: true, value: false } as const);
      if (!m.ok) {
        errors.push(m.error);
        continue;
      }
      // the same answer for a hive this hub does not serve and one the login is not a member of
      if (!hive || !m.value) {
        errors.push(`${asNamed}: no such hive on this hub for ${signedIn}`);
        continue;
      }
      accepted.push(hive);
      if (await this.reportFor(hive, signedIn, msg, at, errors)) changed.push(hive);
    }
    if (!named.size) errors.push("the report names no hive (every account's hives list is empty)");
    // what the machine is doing (#423) rides on its report: kept under each hive that accepted it (reportFor has just stored the machine there)
    if (msg.activity && accepted.length) this.storeActivity(accepted, msg.machineId, msg.activity);
    if (changed.length) this.d.changed?.(changed);
    return errors.length ? [{ type: "protocol-error", about: "report", error: errors.join("; ") }] : [];
  }

  /** store one machine's report under one hive; true when the hive's TM changed */
  private async reportFor(hive: string, signedIn: string, msg: ReportMsg, at: number, errors: string[]): Promise<boolean> {
    const key = lc(hive);
    const s = this.d.store;
    const accounts: { login: string; live: boolean; usage: ReportMsg["accounts"][number]["usage"]; reportedAt: number }[] = [];
    const speaksFor = new Set<string>();
    for (const a of msg.accounts) {
      if (!a.hives.some((h) => lc(h) === key)) continue;
      speaksFor.add(lc(a.login));
      const m = lc(a.login) === lc(signedIn) ? ({ ok: true, value: true } as const) : await this.d.membership.isMember(hive, a.login);
      if (!m.ok) errors.push(m.error);
      else if (!m.value) errors.push(`${a.login} is not a member of ${hive}: its liveness was not taken`);
      else {
        accounts.push({ login: a.login, live: a.live, usage: a.usage, reportedAt: at });
        // only the account's own sign-in, on the machine holding its claim, speaks for it: another member's report, or the
        // machine id it names, is not enough (#689)
        const claim = a.workflowScope === undefined || lc(a.login) !== lc(signedIn) ? null : s.claim(a.login);
        if (a.workflowScope !== undefined && lc(a.login) === lc(signedIn) && (!claim || claim.machineId === msg.machineId))
          s.putWorkflowScope(key, a.login, a.workflowScope, at);
      }
    }
    s.putMachine({ hive: key, machineId: msg.machineId, signedIn, release: msg.release, reportedAt: at });
    s.putAccounts(key, msg.machineId, accounts, speaksFor, (r) => !this.fresh(r));
    // every account with a row for this machine, not only this report's: the others' checks are not this report's to drop (#696)
    const inHive = new Set(s.accounts(key).filter((a) => a.machineId === msg.machineId).map((a) => lc(a.login)));
    const checks = msg.checks.filter((c) => {
      const h = scopeHive(c.scope);
      if (h !== null) return lc(h) === key;
      if (c.scope.startsWith("account:")) return inHive.has(lc(c.scope.slice(8)));
      return true;
    });
    const gone = s.putChecks(key, msg.machineId, checks, at);
    for (const c of gone) if (s.clearFire(key, checkKey(c), at)) this.log(`${hive}: ${c.id} ${c.scope} on ${c.machineId} is no longer reported; its FIRE is cleared`);
    this.clearMachineFires(hive, signedIn, msg, at);
    if (s.clearFire(key, NO_MACHINES_KEY, at)) this.log(`${hive}: machine ${msg.machineId} is reporting again`);
    await this.checkFires(hive, s.checks(key, msg.machineId));
    return this.elect(hive);
  }

  // ---- fire ----

  /**
   * a FIRE a machine raised itself ends when a report shows its check no longer failing: the `clear` message is sent once
   * and can be lost (#674)
   */
  private clearMachineFires(hive: string, signedIn: string, msg: ReportMsg, at: number): void {
    const key = lc(hive);
    for (const f of this.d.store.openMachineFires(key)) {
      // the row's key is `machine:<checkId>|<scope>`, with `@<machineId>` when it names its machine
      const problem = f.key.slice("machine:".length, f.machineId ? -(f.machineId.length + 1) : undefined);
      const bar = problem.indexOf("|");
      if (bar < 0) continue;
      const id = problem.slice(0, bar);
      const scope = problem.slice(bar + 1);
      const failing = (c: { id: string; scope: string; status: string }) => c.id === id && c.scope === scope && c.status !== "PASS";
      if (msg.checks.some(failing)) continue;
      if (f.machineId !== null ? f.machineId !== msg.machineId : !this.mayBeFrom(key, f, msg.machineId, signedIn, failing, at)) continue;
      if (this.d.store.clearFire(key, f.key, at)) this.log(`${hive}: ${id} ${scope} on ${msg.machineId} is no longer failing; its FIRE is cleared`);
    }
  }

  private async fire(signedIn: string, msg: FireMsg, machineId: string | null): Promise<HubToMachine[]> {
    const hive = this.served.get(lc(msg.hive));
    const m = hive ? await this.d.membership.isMember(hive, signedIn) : ({ ok: true, value: false } as const);
    if (!m.ok) return [{ type: "protocol-error", about: "fire", error: m.error }];
    if (!hive || !m.value) return [{ type: "protocol-error", about: "fire", error: `${msg.hive}: no such hive on this hub for ${signedIn}` }];
    // one FIRE per machine and problem; a connection that has not reported yet names no machine
    const unnamed = `machine:${msg.key}`;
    const key = machineId ? `${unnamed}@${machineId}` : unnamed;
    if (msg.clear) {
      const at = this.now();
      // the unnamed row too: FIREs raised before rows named their machine
      const cleared = [...new Set([key, unnamed])].filter((k) => this.d.store.clearFire(lc(hive), k, at));
      if (cleared.length) this.log(`${hive}: ${signedIn} cleared FIRE ${msg.key}`);
      return [];
    }
    if (machineId) this.nameUnnamed(lc(hive), unnamed, key, machineId, signedIn);
    // two machines with the same problem are two FIREs: the text says which is which
    await this.raise(hive, key, `machine:${signedIn}`, machineId ? `${msg.text} (machine ${machineId})` : msg.text, machineId);
    return [];
  }

  /**
   * a FIRE raised before rows named their machine, raised again by the only machine it can be from, becomes that
   * machine's: no second FIRE or notification
   */
  private nameUnnamed(key: string, unnamed: string, named: string, machineId: string, signedIn: string): void {
    const f = this.d.store.openMachineFires(key).find((x) => x.key === unnamed && x.machineId === null);
    if (!f) return;
    const problem = unnamed.slice("machine:".length);
    const failing = (c: CheckRow) => `${c.id}|${c.scope}` === problem && c.status !== "PASS";
    if (this.mayBeFrom(key, f, machineId, signedIn, failing, this.now())) this.d.store.nameFire(key, unnamed, named, machineId);
  }

  /**
   * can a FIRE that names no machine be taken as this machine's: it signed in as the account that raised it, and no other
   * machine heard from since the FIRE still fails the check, nor did one of that account go quiet
   */
  private mayBeFrom(key: string, f: { source: string; raisedAt: number }, machineId: string, signedIn: string, failing: (c: CheckRow) => boolean, at: number): boolean {
    const login = lc(f.source.slice("machine:".length));
    if (lc(signedIn) !== login) return false;
    // a machine running several accounts reports once per account, and has a row for each
    const theirs = new Set(this.d.store.accounts(key).filter((a) => lc(a.login) === login).map((a) => a.machineId));
    const checks = this.d.store.checks(key);
    return !this.d.store.machines(key).some(
      (m) =>
        m.machineId !== machineId &&
        m.reportedAt >= f.raisedAt - STALE_MS &&
        (checks.some((c) => c.machineId === m.machineId && failing(c)) ||
          // the report's own age, not fresh(): just after a hub restart fresh() passes a dead machine
          ((lc(m.signedIn) === login || theirs.has(m.machineId)) && at - m.reportedAt > STALE_MS)),
    );
  }

  // ---- claim ----

  private async claim(signedIn: string, msg: ClaimMsg): Promise<ClaimResultMsg> {
    const answer = (ok: boolean, more: { heldBy?: string; error?: string } = {}): ClaimResultMsg => ({ type: "claim-result", login: msg.login, machineId: msg.machineId, ok, ...more });
    // the hives where both the signed-in login and the claimed account are members
    const shared: string[] = [];
    const errors: string[] = [];
    for (const hive of this.served.values()) {
      const a = await this.d.membership.isMember(hive, signedIn);
      const b = a.ok && a.value ? (lc(msg.login) === lc(signedIn) ? a : await this.d.membership.isMember(hive, msg.login)) : a;
      if (!a.ok) errors.push(a.error);
      else if (!b.ok) errors.push(b.error);
      else if (a.value && b.value) shared.push(hive);
    }
    if (!shared.length) return answer(false, { error: errors.length ? `cannot check membership: ${errors.join("; ")}` : `${msg.login} is not a member of a hive on this hub that ${signedIn} is a member of` });
    const at = this.now();
    const held = this.d.store.claim(msg.login);
    if (held && held.machineId !== msg.machineId && this.liveOn(msg.login, held.machineId)) {
      for (const hive of shared)
        await this.raise(hive, claimKey(msg.login), "hub", `${msg.login} tried to start on machine ${msg.machineId} but is live on ${held.machineId}; an account runs on one machine at a time. Stop it on one of them.`);
      this.log(`refused ${msg.login} on ${msg.machineId}: live on ${held.machineId}`);
      return answer(false, { heldBy: held.machineId, error: `${msg.login} is live on machine ${held.machineId}` });
    }
    this.d.store.setClaim(msg.login, msg.machineId, at);
    for (const hive of shared) this.d.store.clearFire(lc(hive), claimKey(msg.login), at);
    if (!held || held.machineId !== msg.machineId) {
      this.log(`${msg.login} claimed on ${msg.machineId}${held ? ` (was ${held.machineId})` : ""}`);
      for (const hive of shared) await this.elect(hive);
      this.d.changed?.(shared);
    }
    return answer(true);
  }

  /** is the account live on that machine in any hive: the machine reports fresh and lists it live */
  private liveOn(login: string, machineId: string): boolean {
    for (const hive of this.served.keys()) {
      const m = this.d.store.machine(hive, machineId);
      if (!m || !this.fresh(m)) continue;
      if (this.d.store.accounts(hive).some((a) => lc(a.login) === lc(login) && a.machineId === machineId && a.live)) return true;
    }
    return false;
  }

  // ---- election and the hub's own FIREs ----

  /** the accounts live in this hive: listed live by a fresh machine, and on their claimed machine when they have a claim */
  liveAccounts(hive: string): { login: string; machineId: string }[] {
    return this.electionFacts(hive).map(({ login, machineId }) => ({ login, machineId }));
  }

  /** the account rows liveAccounts counts: live on a fresh machine, and on their claimed machine when they have a claim */
  private liveRows(key: string) {
    const machines = new Map(this.d.store.machines(key).map((m) => [m.machineId, m]));
    return this.d.store.accounts(key).filter((a) => {
      const m = machines.get(a.machineId);
      if (!a.live || !m || !this.fresh(m)) return false;
      const claim = this.d.store.claim(a.login);
      return !claim || claim.machineId === a.machineId;
    });
  }

  /** liveAccounts with the facts the election weighs: the chosen report's usage and any A04 FAIL for the account */
  private electionFacts(hive: string): LiveAccount[] {
    const key = lc(hive);
    const best = new Map<string, LiveAccount & { at: number }>();
    for (const a of this.liveRows(key)) {
      const prev = best.get(lc(a.login));
      if (!prev || a.reportedAt > prev.at) best.set(lc(a.login), { login: a.login, machineId: a.machineId, at: a.reportedAt, usage: a.usage, a04Fail: null });
    }
    const checks = this.d.store.checks(key);
    return [...best.values()].map(({ login, machineId, usage }) => {
      // the A04 of the machine it is live on: a FAIL left behind on a machine it moved off says nothing about it now
      const f = checks.find((c) => c.id === "A04" && c.machineId === machineId && lc(c.scope) === `account:${lc(login)}` && c.status === "FAIL");
      return { login, machineId, usage, a04Fail: f ? f.detail : null };
    });
  }

  /**
   * elect the hive's TM from the config repo's succession and live accounts; true when the holder changed. A config
   * repo the hub has never read elects nobody new and keeps the current TM: an unreadable succession is not an empty one.
   */
  private async elect(hive: string): Promise<boolean> {
    const key = lc(hive);
    const { decisions, error } = await this.d.decisions.get(hive);
    await this.configFire(hive, error);
    const current = this.d.store.tm(key);
    if (!decisions) return false;
    let memory = this.memory.get(key);
    if (!memory) this.memory.set(key, (memory = newElectionMemory()));
    const next = elect(this.electionFacts(hive), decisions.accounts, current, this.now(), DEFAULT_ACCOUNT, memory);
    if (next === current) return false;
    this.d.store.setTm(key, next);
    const line = `${hive}: TM ${current ? `${current.login}@${current.machineId}` : "nobody"} -> ${next ? `${next.login}@${next.machineId}` : "nobody"}${next?.why ? ` (${next.why})` : ""}`;
    this.log(line);
    this.d.activity?.(hive, line);
    return true;
  }

  /** a config repo unreadable for 5 minutes is a FIRE; it clears on the next good read */
  private async configFire(hive: string, error: string | null): Promise<void> {
    const key = lc(hive);
    const at = this.now();
    if (!error) {
      this.configErrorSince.delete(key);
      this.d.store.clearFire(key, CONFIG_KEY, at);
      return;
    }
    const since = this.configErrorSince.get(key) ?? at;
    this.configErrorSince.set(key, since);
    if (at - since >= FAIL_FIRE_MS) await this.raise(hive, CONFIG_KEY, "hub", `the hub cannot read ${hive}'s config repo (for ${mins(at - since)} min): ${error}`);
  }

  /** a check not PASS for 5 minutes (an overloaded machine, M07: for the hive's overloadHours, #605) is a FIRE; it clears when the check passes */
  private async checkFires(hive: string, checks: CheckRow[]): Promise<void> {
    const at = this.now();
    const key = lc(hive);
    const overloadMs = overloadHoursOf((await this.d.decisions.get(hive)).decisions) * 3600_000;
    // a silent machine's checks are last known, not live, and nothing would clear them
    const silent = new Set(this.d.store.machines(key).filter((m) => !this.fresh(m)).map((m) => m.machineId));
    // "no TM" is told once by the site (tm-down), not once per machine and project (P02, P08)
    const noTm = !this.d.store.tm(key);
    for (const c of checks) {
      const covered = silent.has(c.machineId) || (noTm && (c.id === "P02" || c.id === "P08"));
      if (c.status === "PASS" || covered) this.d.store.clearFire(key, checkKey(c), at);
      else if (c.id === "M07" && c.status === "FAIL" && at - c.since < overloadMs) this.d.store.clearFire(key, checkKey(c), at);
      else if (at - c.since >= FAIL_FIRE_MS && !this.firedElsewhere(key, c)) await this.raise(hive, checkKey(c), "hub", `${c.id} ${c.scope} on machine ${c.machineId} has been ${c.status} for ${mins(at - c.since)} min: ${c.detail}`);
    }
  }

  /** a project's or hive's problem is one FIRE, however many machines report it */
  private firedElsewhere(key: string, c: CheckRow): boolean {
    if (!c.scope.startsWith("project:") && !c.scope.startsWith("hive:")) return false;
    const tail = `:${c.id}:${c.scope}`;
    return this.d.store.openFires(key).some((f) => f.key.startsWith("check:") && f.key.endsWith(tail) && f.key !== checkKey(c));
  }

  /**
   * one silent machine is a status on its account's card (a laptop sleeps); no machine reporting at all is one FIRE, since
   * nobody is left to do the hive's work (#605). It clears on the next report.
   */
  private async silentFire(hive: string): Promise<void> {
    const key = lc(hive);
    const at = this.now();
    // the FIRE per silent machine that older hubs raised
    for (const f of this.d.store.openFires(key)) if (f.key.startsWith("machine-silent:")) this.d.store.clearFire(key, f.key, at);
    const machines = this.d.store.machines(key);
    if (!machines.length || machines.some((m) => this.fresh(m))) return;
    const last = machines.reduce((a, b) => (b.reportedAt > a.reportedAt ? b : a));
    await this.raise(hive, NO_MACHINES_KEY, "hub", `no machine is reporting, so nobody is left to do the work; the last was ${last.signedIn}'s, ${mins(at - last.reportedAt)} min ago`);
  }

  /** every tick: silent machines, long-failing checks, unreadable config, and a fresh election for every hive */
  async tick(): Promise<void> {
    const changed: string[] = [];
    for (const hive of this.served.values()) {
      await this.silentFire(hive);
      await this.checkFires(hive, this.d.store.checks(lc(hive)));
      if (await this.elect(hive)) changed.push(hive);
    }
    if (changed.length) this.d.changed?.(changed);
  }

  /** a config-repo write failed (#327): a FIRE for that file, until a write of it succeeds */
  async writeFailed(hive: string, path: string, login: string, error: string): Promise<void> {
    await this.raise(hive, writeKey(path), "hub", `${login}'s change to ${path} in ${hive} was not saved: ${error}`);
  }

  writeSucceeded(hive: string, path: string): void {
    if (this.d.store.clearFire(lc(hive), writeKey(path), this.now())) this.log(`${hive}: ${path} written again; its FIRE is cleared`);
  }

  /** the FIRE about cutting a release or rolling one out (#593): raised with a text (a new text replaces the old one), cleared with null */
  async releaseFire(hive: string, what: "cut" | "rollout", text: string | null): Promise<void> {
    const key = `release:${what}`;
    if (text !== null && this.d.store.openFires(lc(hive)).some((f) => f.key === key && f.text === text)) return;
    this.d.store.clearFire(lc(hive), key, this.now());
    if (text !== null) await this.raise(hive, key, "hub", text);
  }

  /** the hive's machines, checks and TM machine as a rollout reads them (#593) */
  rolloutView(hive: string): { machines: RolloutMachine[]; checks: CheckRow[]; tmMachine: string | null } {
    const key = lc(hive);
    const at = this.now();
    return {
      // by the report itself: fresh() is lenient after a hub restart, and a dead machine must not pass for a live one
      machines: this.d.store.machines(key).map((m) => ({ machineId: m.machineId, login: m.signedIn, release: m.release, reportedAt: m.reportedAt, fresh: at - m.reportedAt <= STALE_MS, shared: this.d.store.machineHives(m.machineId).length > 1 })),
      checks: this.d.store.checks(key),
      tmMachine: this.d.store.tm(key)?.machineId ?? null,
    };
  }

  private async raise(hive: string, key: string, source: string, text: string, machineId: string | null = null): Promise<void> {
    const fire = this.d.store.raiseFire(lc(hive), key, source, text, this.now(), machineId);
    if (!fire) return;
    this.log(`${hive}: FIRE ${key}: ${text}`);
    const { decisions, error } = await this.d.decisions.get(hive);
    const topic = decisions?.ntfyTopic ?? null;
    if (!topic || !this.d.deliver) {
      this.d.store.setDelivery(fire.id, decisions ? "stored; the hive has no ntfy topic" : `stored; ntfy topic unknown: ${error ?? "config not read"}`);
      return;
    }
    const sent = await this.d.deliver(hive, fire, topic).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }));
    this.d.store.setDelivery(fire.id, sent.ok ? sent.value : `ntfy failed: ${sent.error}`);
    if (!sent.ok) this.log(`${hive}: FIRE ${key} not delivered to ntfy: ${sent.error}`);
  }

  // ---- live and views ----

  async live(hive: string): Promise<LiveHive> {
    const key = lc(hive);
    const { decisions, error } = await this.d.decisions.get(hive);
    const assignments = this.liveAccounts(hive).sort((a, b) => a.login.localeCompare(b.login));
    return {
      hive,
      tm: this.d.store.tm(key),
      assignments,
      pausedNow: decisions
        ? { projects: decisions.projects.filter((p) => p.paused).map((p) => p.repo), accounts: Object.entries(decisions.accounts).filter(([, a]) => a.paused).map(([l]) => l) }
        : null,
      upgradeTarget: decisions?.release ?? null,
      error,
      // the last report of every account live in the hive (the rows liveAccounts counts), so each machine (above all
      // the TM's) sees its peers' usage. An account that moved machines leaves a frozen row behind, so per login the
      // newest snapshot wins, not the last row. A machine keeps its last copy of an account that drops out.
      usage: this.peerUsage(key),
      // always sent, so an empty list clears the machine's copy
      noWorkflowScope: await this.noWorkflowScope(hive),
    };
  }

  /** the logins without the `workflow` scope (#689); one that left the hive is left out, one that cannot be checked stays */
  private async noWorkflowScope(hive: string): Promise<string[]> {
    const out: string[] = [];
    for (const login of this.d.store.noWorkflowScope(lc(hive))) {
      const m = await this.d.membership.isMember(hive, login);
      if (!m.ok || m.value) out.push(login);
    }
    return out;
  }

  /** per lower-cased login, the newest usage snapshot among the rows liveAccounts counts */
  private peerUsage(key: string): Record<string, UsageSnapshot> {
    const out: Record<string, UsageSnapshot> = {};
    for (const a of this.liveRows(key)) {
      const l = lc(a.login);
      if (a.usage && (!out[l] || a.usage.at > out[l].at)) out[l] = a.usage;
    }
    return out;
  }

  /** the `live` frame for one machine: the hives it reports in whose membership the signed-in login has */
  async liveFor(login: string, machineId: string): Promise<LiveMsg> {
    const hives: LiveHive[] = [];
    for (const hive of this.served.values()) {
      if (!this.d.store.machine(lc(hive), machineId)) continue;
      const m = await this.d.membership.isMember(hive, login);
      if (!m.ok) {
        this.log(`live for ${login}@${machineId}: ${hive} left out: ${m.error}`);
        continue;
      }
      if (m.value) hives.push(await this.live(hive));
    }
    return { type: "live", at: this.now(), hives };
  }

  /** what a member sees of a hive (the site's hive: sitehive.ts reads it) */
  async view(hive: string): Promise<HiveView> {
    const key = lc(hive);
    const { decisions, error } = await this.d.decisions.get(hive);
    const checks = this.d.store.checks(key);
    return {
      hive,
      name: decisions?.name ?? null,
      release: decisions?.release ?? null,
      noWorkflowScope: await this.noWorkflowScope(hive),
      tm: this.d.store.tm(key),
      machines: this.d.store.machines(key).map((m) => ({ ...m, hive, stale: !this.fresh(m) })),
      accounts: this.d.store.accounts(key).map(({ login, machineId, live, usage, reportedAt }) => ({ login, machineId, live, usage, reportedAt })),
      failing: checks.filter((c) => c.status !== "PASS").map((c) => ({ ...c, hive })),
      passing: checks.filter((c) => c.status === "PASS").length,
      fires: this.d.store.fires(key).map((f) => ({ ...f, hive })),
      error,
    };
  }
}

const CONFIG_KEY = "config-unreadable";
export const NO_MACHINES_KEY = "machines-silent";
const checkKey = (c: { machineId: string; id: string; scope: string }) => `check:${c.machineId}:${c.id}:${c.scope}`;
const claimKey = (login: string) => `claim-refused:${lc(login)}`;
const writeKey = (path: string) => `config-write:${path}`;

/** post a FIRE to the hive's ntfy topic */
export function ntfyDeliver(fetchImpl: typeof fetch = fetch, server = "https://ntfy.sh") {
  return async (hive: string, fire: FireRow, topic: string): Promise<Parsed<string>> => {
    try {
      const res = await fetchImpl(`${server}/${encodeURIComponent(topic)}`, {
        method: "POST",
        headers: { Title: `FIRE in ${hive}`, Priority: "urgent", Tags: "fire" },
        body: fire.text,
      });
      return res.ok ? { ok: true, value: `ntfy ${res.status}` } : { ok: false, error: `ntfy answered ${res.status}` };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };
}
