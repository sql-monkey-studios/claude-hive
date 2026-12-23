// Keeps each project's sources fresh (GitHub polled, the channel streamed into SQLite) and tells listeners when to re-read.
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import type { AccountLimits, ChannelMessage, EpicDetail, Gate, IntakeStatus, Merge, ProjectState, ProjectSummary, SourceStatus, StudioState, DecisionBlock, DecisionItem, Usage, Verdict } from "../shared/types.js";
import { newestDecision, parseDecisionBlock, type DecisionRead, type DecisionSource } from "./decision-block.js";
import { ACTIVITY_S } from "./state.js";
import { openFires, type FireEntry, siteAccounts, siteLimits, siteReasons, siteSource, type SiteReader, type SiteSnapshot } from "./sitehive.js";
import { UNPROMPTED_NOTE, type SettledItem } from "../shared/core/settled.js";
import type { Parsed } from "../shared/core/protocol.js";
import type { MachineActivityRow } from "./hives/machine-activity.js";
import { digestProject, type DigestHive, type DigestProject } from "./digest.js";
import { followChannel } from "./channel.js";
import type { HubConfig, ProjectConfig } from "./config.js";
import type { HubDb } from "./db.js";
import { GitHubError, type Account, type GhComment, type GhIssue, type GitHub } from "./github.js";
import { DECISION_TEXT_MAX, STUDIO_DEFAULT_LIMITS, isStudioOwner, STUDIO_SETTINGS_DEFAULTS, type StudioSettings, type TicketMakerMode, isTicketMakerMode, type LimitsUpdate } from "../shared/types.js";
import { isoToEpoch, parseManifestVersion, parseUsage } from "./parse.js";
import { HUB_SENDER } from "./relay.js";
import { scrub } from "./scrub.js";
import { NO_EPISODE, nextEpisode, rollup, type Episode, type Health, type HealthFacts, type HealthReason } from "../shared/health.js";
import { tmHolder, tmSkips } from "../shared/tmliveness.js";
import { beaconIsStale, beaconSeen } from "../shared/pace.js";
import { board, available, lanes, type BoardEntry, type AvailableEntry, type WorkProject } from "./work.js";
import { deriveState, tmFacts, type StateInput, type Dep, epicTickets, gateNumbers, foreignGates, foreignDepsOf, foreignKey, sameRepo, progressOf, decisionItems, toEpics, CALL_NOTES } from "./state.js";
import { DEFAULT_ACCOUNT } from "./hives/decisions.js";
import { absentHoursOf, atlasOn, hiveModels, overloadHoursOf, rolloutOf } from "../shared/core/config.js";
import { DECISION_BUSY, DECISION_CHANGED, DECISION_NOT_WAITING } from "../shared/core/decisions.js";
import { stopLimits } from "../shared/core/stops.js";
import { PLANS, PLAN_LABEL, type Plan } from "../shared/budget.js";
import { describeSettings } from "./hives/writes.js";
import type { ConfigWriter, WriteResult } from "./hives/writes.js";

const ISSUES_EVERY_MS = 60_000;
const ROSTER_EVERY_MS = 10 * 60_000;
/** db project key and change-event id for studio-wide state and hub actions */
export const STUDIO = "_studio";
const TICKET_MAKER_LABEL: Record<TicketMakerMode, string> = { full: "full", suggestions: "suggestions only", off: "off" };
const noHive = () => new StudioError(404, "the site shows no hive");

export interface Decision {
  project: string;
  login: string;
  verdict: Verdict;
  reason: string | null;
  item: DecisionItem;
  /** given in a member's session without a permission prompt (#642) */
  unprompted?: boolean;
}

export class StudioError extends Error {
  constructor(
    public status: 400 | 403 | 404 | 409 | 502,
    message: string,
  ) {
    super(message);
  }
}

interface ProjectData {
  cfg: ProjectConfig;
  accounts: Account[];
  issues: GhIssue[];
  merges: Merge[];
  epics: GhIssue[];
  epicLinks: Map<number, Dep[]>;
  gates: Gate[];
  /** each open ready-for-human question's newest decision block (readDecisions), with the updated_at it was read at */
  decisionReads: Map<number, { updated: string; members: string; read: DecisionRead }>;
  github: SourceStatus;
  channel: SourceStatus;
  rosterAt: number;
  /** the claude-hive version installed on the repo's main (tools/agents/MANIFEST); null when unknown or not installed */
  hiveVersion: string | null;
}

/** what the machine channel carries (TICK is the ntfy-only fallback for a dead hub) */
/** seconds a `cap` report keeps an account counted as reading the machine channel (the runner refreshes every 5 min) */
const CAPABLE_TTL = 900;
const MACHINE_TYPES = new Set(["CLAIM", "RELEASE", "USAGE", "ASK", "ANSWER", "INFO", "FIRE", "HELLO", "TM"]);
const nowS = () => Math.floor(Date.now() / 1000);
/** the hive's own repo (claude-hive): a project tab like a game, but its triagemaster is the studio's (see latestFor) */
export const isHiveRepo = (repo: string) => /\/claude-hive$/i.test(repo);
const down = (): SourceStatus => ({ ok: false, at: null, error: "not read yet" });

export interface StoreDeps {
  config: HubConfig;
  db: HubDb;
  github: GitHub;
  /** project id -> ntfy topic; a project without one shows the channel as not configured */
  topics: Record<string, string | undefined>;
  /** the Discord bug-channel intake (discord.ts): its status shows on each project; absent in tests */
  intake?: { status(project: string): IntakeStatus | null };
  /** the login the hub's token posts as: only its answer comments close a decision block (#573) */
  hubLogin?: () => Promise<Parsed<string>>;
  /** for tests: the fetch the channel stream uses */
  fetchImpl?: typeof fetch;
  /** for tests: the clock, epoch seconds */
  now?: () => number;
  /**
   * the new hive the site shows (sitehive.ts): when set, accounts, the TM, FIREs, the activity feed and the health light
   * come from it instead of the old channel. The tabs follow its projects.json through syncProjects.
   */
  site?: SiteReader;
  /** what the machines are doing now (#423), for each account's "now" on the site; absent in tests that do not cover it */
  /** one hive's machine activity (#423), kept per (hive, machine) */
  machineActivity?: (hive: string) => MachineActivityRow[];
  /** writes to the site's hive's config repo (hives/writes.ts, #379); every studio control goes through it while `site` is set */
  siteWriter?: () => SiteWriter | null;
  /** read the site's hive again after a write, so the answer shows the change */
  siteRefresh?: () => Promise<void>;
  /** every entry of the hive's settled log as last read (`SettledSite.peek` in settled-site.ts, #565): the Decisions panel's prior-decision guard; absent: none */
  settled?: () => SettledItem[];
  /** for tests: where the hub's log lines go (default console.log) */
  log?: (line: string) => void;
}

export type SiteWriter = Pick<ConfigWriter, "addProject" | "removeProject" | "orderProjects" | "updateProject" | "updateAccount" | "updateSettings">;

/** a tab: a project of the site's hive (or of hub.config.json) */
export type LiveProject = ProjectConfig & { paused?: boolean; ticketMaker?: TicketMakerMode | null };

/** a TM handover with its cause (issue #272): the rule that picked the new holder and why each account above it was passed over */
export interface TmHandover { project: string; at: number; from: string | null; to: string | null; reason: string; skipped: { handle: string; why: string }[] }

export class HubStore {
  private data = new Map<string, ProjectData>();
  private events = new EventEmitter();
  private abort = new AbortController();
  /** the tabs, in order: hub.config.json's projects until syncProjects gives the hive's */
  private list: LiveProject[];
  /** per project: its GitHub poll and its channel stream, so a project leaving the list stops both */
  private projectTimers = new Map<string, NodeJS.Timeout>();
  private projectAbort = new Map<string, AbortController>();
  /** project id -> ntfy topic: from the hub's env, else reported by a member's voice runner (offerTopic) */
  private topics: Record<string, string | undefined>;
  private started = false;
  /** lowercased handle -> epoch s of its newest tick (issue #185), kept in tm_ticks so a restart forgets nothing */
  private tmTicks = new Map<string, number>();
  /** project id -> the triagemaster last reported (verdicts), so a lease running out refreshes the dashboards */
  private lastTm = new Map<string, string | null>();
  /** TM handovers with their cause (issue #272), newest last; persisted in tm_handovers */
  private handoverLog: TmHandover[] = [];

  constructor(private deps: StoreDeps) {
    this.events.setMaxListeners(0);
    // the decisions-issue tables (#380) and the account buttons' table (#381) are gone with their features
    deps.db.raw.exec("DROP TABLE IF EXISTS owner_answers; DROP TABLE IF EXISTS decision_clock; DROP TABLE IF EXISTS controls;");
    deps.db.raw.exec(`CREATE TABLE IF NOT EXISTS channel_topics (project TEXT PRIMARY KEY, topic TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tm_ticks (handle TEXT PRIMARY KEY, at INTEGER NOT NULL);`);
    for (const r of deps.db.raw.prepare("SELECT handle, at FROM tm_ticks").all() as { handle: string; at: number }[]) this.tmTicks.set(r.handle, r.at);
    deps.db.raw.exec(`CREATE TABLE IF NOT EXISTS tm_handovers (project TEXT NOT NULL, at INTEGER NOT NULL, from_h TEXT, to_h TEXT,
      reason TEXT NOT NULL, skipped TEXT NOT NULL);`);
    this.handoverLog = (deps.db.raw.prepare("SELECT project, at, from_h AS fromH, to_h AS toH, reason, skipped FROM tm_handovers ORDER BY at DESC LIMIT 50").all() as
      { project: string; at: number; fromH: string | null; toH: string | null; reason: string; skipped: string }[])
      .reverse().map((r) => ({ project: r.project, at: r.at, from: r.fromH, to: r.toH, reason: r.reason, skipped: JSON.parse(r.skipped) }));
    this.topics = { ...deps.topics };
    const saved = deps.db.raw.prepare("SELECT project, topic FROM channel_topics").all() as { project: string; topic: string }[];
    for (const r of saved) if (!this.topics[r.project]) this.topics[r.project] = r.topic;
    this.list = [...deps.config.projects];
    for (const cfg of deps.config.projects) this.data.set(cfg.id, this.blank(cfg));
  }

  private blank(cfg: ProjectConfig): ProjectData {
    return { cfg, accounts: [], issues: [], merges: [], epics: [], epicLinks: new Map(), gates: [], decisionReads: new Map(), github: down(), channel: down(), rosterAt: 0, hiveVersion: null };
  }

  projects(): ProjectSummary[] {
    return this.list.map(({ id, name, repo, paused }) => {
      // the tab's count (#468): its open decisions, red when it also has an open fire
      const st = this.state(id);
      return { id, name, repo, ...(paused === undefined ? {} : { paused }), decisions: st?.decisions.length ?? 0, fire: (st?.fires.length ?? 0) > 0 };
    });
  }

  /** the tabs' configs, in order */
  projectConfigs(): LiveProject[] {
    return [...this.list];
  }

  /**
   * Make the tabs this list (the site's hive's projects.json, sitehive.ts siteProjects): a new project is read from
   * GitHub and polled from now on, one that left stops being polled and disappears. No restart needed.
   */
  syncProjects(list: LiveProject[]): void {
    const want = new Set(list.map((p) => p.id));
    let changed = list.length !== this.list.length || list.some((p, i) => {
      const was = this.list[i];
      return !was || was.id !== p.id || was.repo !== p.repo || was.paused !== p.paused || was.ticketMaker !== p.ticketMaker;
    });
    for (const id of [...this.data.keys()]) {
      if (want.has(id)) continue;
      this.data.delete(id);
      clearInterval(this.projectTimers.get(id));
      this.projectTimers.delete(id);
      this.projectAbort.get(id)?.abort();
      this.projectAbort.delete(id);
      this.lastTm.delete(id);
      console.log(`hub: project ${id} left the hive's projects.json; its tab is gone`);
    }
    this.list = [...list];
    for (const p of list) {
      const d = this.data.get(p.id);
      if (d) {
        d.cfg = p;
        continue;
      }
      changed = true;
      this.data.set(p.id, this.blank(p));
      console.log(`hub: project ${p.id} (${p.repo}) joined from the hive's projects.json`);
      if (this.started) this.watch(p.id);
    }
    if (changed) this.changedAll();
  }

  /** a project's first GitHub read, its poll and (when it has a topic) its channel stream */
  private watch(id: string): void {
    void this.refreshGitHub(id, true);
    this.projectTimers.set(id, setInterval(() => void this.refreshGitHub(id), ISSUES_EVERY_MS));
    this.follow(id);
  }

  /** the site's hive, when the store shows one and it has been read */
  private site(): SiteSnapshot | null {
    return this.deps.site?.snapshot() ?? null;
  }

  /** the site's hive was read again: every dashboard re-reads */
  siteChanged(): void {
    this.changedAll();
  }

  /** what the site hive's machines are doing now (#423); none when the store was not given the activity */
  private activityRows(hive: string): MachineActivityRow[] {
    return this.deps.machineActivity?.(hive) ?? [];
  }

  /** the one roster: the union of the projects' rosters, each account at its best rank */
  roster(): { accounts: Account[] } {
    const byHandle = new Map<string, Account>();
    for (const d of this.data.values())
      for (const a of d.accounts) {
        const had = byHandle.get(a.handle);
        if (!had || a.rank < had.rank) byHandle.set(a.handle, a);
      }
    return { accounts: [...byHandle.values()].sort((a, b) => a.rank - b.rank || a.handle.localeCompare(b.handle)) };
  }

  /** who may log in on the old channel's paths: anyone in a project's roster */
  allowedHandles(): Set<string> {
    const s = new Set<string>();
    for (const d of this.data.values()) for (const a of d.accounts) s.add(a.handle.toLowerCase());
    return s;
  }

  /** the logins that may change studio controls: today every studio member (roster or allowed login) */
  members(): string[] {
    return [...this.allowedHandles()];
  }

  /** 403 unless the login may change studio controls (the one gate every studio control goes through) */
  private requireMember(login: string, what: string): void {
    // the site's hive: signing in already required membership of its config repo (#369), which is who may change it
    if (this.site() && this.deps.siteWriter?.()) return;
    if (!isStudioOwner(login, this.members())) throw new StudioError(403, `${login} is not a studio member and may not ${what}`);
  }

  studioState(): StudioState {
    const { accounts } = this.roster();
    const now = nowS();
    const site = this.site();
    return {
      members: this.members(),
      // the site's hive: its accounts in succession order, in = not paused, with its stops
      accounts: site
        ? siteAccounts(site, accounts, this.activityRows(site.hive)).map((a) => {
            const own = site.decisions?.accounts[a.handle.toLowerCase()] ?? DEFAULT_ACCOUNT;
            return {
              handle: a.handle,
              displayName: a.displayName,
              active: !a.paused,
              limits: siteLimits(site, a.handle),
              now: a.now ?? null,
              // the whole account (#467): its usage, pace and machines, shown once here instead of on every project tab
              card: a,
              plan: own.plan,
              resetSpendHours: stopLimits(own.limits).resetSpendHours,
            };
          })
        : accounts.map((a) => ({
            handle: a.handle,
            displayName: a.displayName,
            active: true,
            limits: this.limitsOf(a.handle),
          })),
      settings: this.settings(),
      ...(site ? { lanes: this.lanesOf(site, accounts) } : {}),
      ...(site && site.decisions
        ? {
            hive: {
              id: site.hive,
              release: site.decisions.release,
              autoUpgrade: site.decisions.autoUpgrade,
              atlas: atlasOn(site.decisions),
              models: hiveModels(site.decisions),
              absentHours: absentHoursOf(site.decisions),
              overloadHours: overloadHoursOf(site.decisions),
              rollout: rolloutOf(site.decisions),
              // private (#607): the studio state is only served to signed-in members; anything else built from it must leave this out
              ...(site.decisions.costTrackerUrl ? { costTrackerUrl: site.decisions.costTrackerUrl } : {}),
              ...(site.decisions.trial
                ? { trial: { release: site.decisions.trial.release, on: site.view.machines.find((m) => m.machineId === site.decisions!.trial!.machineId)?.signedIn ?? null, running: site.decisions.trial.runningSince !== undefined, silent: site.decisions.trial.silent === true, stopped: site.decisions.trial.stopped ?? null } }
                : {}),
              projects: this.list.map((p) => ({ repo: p.repo, name: p.name, paused: !!p.paused })),
            },
          }
        : {}),
      ticketMaker: this.stackRepos().map((repo) => ({
        repo,
        name: this.list.find((x) => x.repo.toLowerCase() === repo.toLowerCase())?.name ?? (isHiveRepo(repo) ? "The hive" : repo.split("/")[1]),
        mode: (site && this.list.find((x) => x.repo.toLowerCase() === repo.toLowerCase())?.ticketMaker) || this.ticketMakerOf(repo),
      })),
      triagemasters: this.list.map((p) => ({ projectId: p.id, name: p.name, handle: this.state(p.id)?.triagemaster ?? null })),
      stack: this.stackRepos().map((repo) => {
        const p = this.list.find((x) => x.repo.toLowerCase() === repo.toLowerCase());
        // the hive's own repo is listed by name so it reads as "The hive", not a repo slug
        return { repo, projectId: p?.id ?? null, name: p?.name ?? (isHiveRepo(repo) ? "The hive" : repo.split("/")[1]) };
      }),
      activity: this.deps.db.messagesSince(STUDIO, now - 7 * 24 * 3600),
      progress: this.stackRepos().flatMap((repo) => {
        const entry = [...this.data].find(([, d]) => d.cfg.repo.toLowerCase() === repo.toLowerCase());
        if (!entry) return [];
        const [id, d] = entry;
        return [progressOf(id, d.cfg.name, this.state(id)?.epics ?? toEpics(d.epics, new Set(), d.epicLinks, d.gates, d.cfg.repo))];
      }),
    };
  }

  /** each project's issues and derived tickets, in the hive's priority order (lanes, board and available read these) */
  private workProjects(): WorkProject[] {
    return this.list.flatMap((p) => {
      const d = this.data.get(p.id);
      const s = d ? this.state(p.id) : null;
      return d && s ? [{ id: p.id, name: d.cfg.name, repo: d.cfg.repo, issues: d.issues, tickets: s.tickets, read: d.github.ok }] : [];
    });
  }

  /** every open issue (and PR) the hub holds, per project repo it has read at least once: call-ask.ts picks the tickets (#635) */
  openIssues(): { repo: string; issues: GhIssue[] | null }[] {
    return this.list.flatMap((p) => {
      const d = this.data.get(p.id);
      return d ? [{ repo: d.cfg.repo, issues: d.github.at !== null ? d.issues : null }] : [];
    });
  }

  private lanesOf(site: SiteSnapshot, roster: Account[]) {
    const accounts = siteAccounts(site, roster, this.activityRows(site.hive)).map((a) => ({ handle: a.handle, displayName: a.displayName, active: !a.paused }));
    return lanes(accounts, this.workProjects());
  }

  /**
   * The hive's board (tickets in development with who holds each) and the tickets available to take (#493), for the site's
   * hive, and `unread`, the repos whose last GitHub read failed; null when the site shows no hive or `project` is not one of
   * its projects. `project` (owner/name) limits the available list to one repo.
   */
  work(project?: string): { hive: string; board: BoardEntry[]; available: AvailableEntry[]; unread: string[] } | null {
    const site = this.site();
    if (!site) return null;
    const projects = this.workProjects();
    // a project named in `project` that the hive does not list is not "nothing available": it is no such project
    if (project && !projects.some((p) => p.repo.toLowerCase() === project.toLowerCase())) return null;
    const inDevelopment = board(projects);
    // the repos whose last GitHub read failed (or has not happened): their lists may be empty or old, never a clean "nothing"
    return { hive: site.hive, board: inDevelopment, available: available(projects, inDevelopment, project), unread: projects.filter((p) => !p.read).map((p) => p.repo) };
  }

  /** The site's open FIREs and the ones cleared in the last 24 hours, for the terminal (#599); null when the site shows no hive. */
  fires(now = Date.now()): { hive: string; fires: FireEntry[] } | null {
    const site = this.site();
    return site ? { hive: site.hive, fires: this.deps.site!.fires(now - 24 * 3600_000) } : null;
  }

  /**
   * The Decisions panel's items for one project of the site's hive (#564), the list and order the tab shows, for the terminal's
   * token-signed route; `unread` when the project's last GitHub read failed (the list may be empty or old). `project` is the
   * repo (owner/name), any case. Null when the site shows no hive or the hive lists no such project.
   */
  decisions(project: string): { hive: string; id: string; repo: string; decisions: DecisionItem[]; unread: boolean } | null {
    const site = this.site();
    const hit = site && this.projectOf(project);
    const s = hit && this.state(hit.id);
    return site && hit && s ? { hive: site.hive, id: hit.id, repo: hit.d.cfg.repo, decisions: s.decisions, unread: !hit.d.github.ok } : null;
  }

  /**
   * One item as GitHub says now (#564): the issue and its comments are read again, the same reads an answer makes, so the
   * block is the current one even when the panel's 60 s read still holds an older one. Null when the project is unknown or
   * the item is no longer waiting (closed, relabelled, never a decision, already answered). 502 when GitHub cannot be read.
   */
  async decisionNow(project: string, n: number): Promise<DecisionItem | null> {
    const hit = this.projectOf(project);
    if (!hit || !Number.isInteger(n) || n <= 0) return null;
    const gh = this.deps.github;
    const fresh = await gh.issue(hit.d.cfg.repo, n).catch(() => undefined);
    if (fresh === undefined) throw new StudioError(502, "could not read the issue from GitHub");
    const item = fresh && fresh.state !== "closed" ? decisionItems([fresh])[0] : undefined;
    if (!item || !fresh) return null;
    if (item.kind !== "question") return { ...item, block: null };
    const read = await this.freshRead(hit.d, fresh, await this.closerOf(hit.d.cfg.repo, fresh));
    return read.answered ? null : { ...item, block: read.block };
  }

  /** a project of the hive by its repo (owner/name, any case) */
  private projectOf(repo: string): { id: string; d: ProjectData } | null {
    const p = this.list.find((x) => x.repo.toLowerCase() === repo.toLowerCase());
    const d = p && this.data.get(p.id);
    return p && d ? { id: p.id, d } : null;
  }

  /** the projects' repos in priority order */
  private stackRepos(): string[] {
    // projects.json's order is the priority order
    return this.list.map((p) => p.repo);
  }

  /** tell a project's listeners its state changed (the TM's state record or tick moved) */
  touch(id: string): void {
    this.changed(id);
  }

  state(id: string): ProjectState | null {
    const input = this.stateInput(id);
    if (!input) return null;
    const state = deriveState(input);
    this.noteHints(input.repo, state.decisions);
    return state;
  }

  /** the panel's prior-decision hints already logged (`<repo>#<n> -> <ref>`): each is logged once, which is what #565's V14 counts */
  private hinted = new Set<string>();
  private noteHints(repo: string, items: DecisionItem[]): void {
    for (const d of items) {
      if (!d.prior) continue;
      const key = `${repo}#${d.number} -> ${d.prior.ref}`;
      if (this.hinted.has(key)) continue;
      this.hinted.add(key);
      (this.deps.log ?? console.log)(`hub: settled hint ${key}`);
    }
  }

  /** what deriveState and the health light both read for one project */
  private stateInput(id: string, legacy = false): StateInput | null {
    const d = this.data.get(id);
    if (!d) return null;
    const now = nowS();
    const roster = this.roster().accounts;
    const site = legacy ? null : this.site();
    const recent = [...this.deps.db.messagesSince(id, now - 24 * 3600), ...this.deps.db.messagesSince(STUDIO, now - 24 * 3600)];
    return {
      id,
      name: d.cfg.name,
      repo: d.cfg.repo,
      now,
      accounts: roster.length ? roster : d.accounts,
      issues: d.issues,
      merges: d.merges,
      epics: d.epics,
      epicLinks: d.epicLinks,
      foreignWaiting: this.foreignWaiting(d.cfg.repo),
      gates: d.gates,
      decisionReads: new Map([...d.decisionReads].map(([n, v]) => [n, v.read])),
      ...(this.deps.settled ? { settled: this.deps.settled() } : {}),
      recent: recent.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id)),
      latest: this.latestFor(id),
      limits: (h) => this.limitsOf(h),
      settings: this.settings(),
      ticks: (h) => this.tmTicks.get(h.toLowerCase()) ?? null,
      // on the site's hive the old channel is not a source: the config repo read is
      sources: site ? { github: d.github, channel: { ok: true, at: null, error: null }, hive: siteSource(site) } : { github: d.github, channel: d.channel },
      intake: this.deps.intake?.status(id) ?? null,
      ...(site
        ? {
            site: {
              accounts: siteAccounts(site, roster, this.activityRows(site.hive)),
              tm: site.view.tm?.login ?? null,
              fires: openFires(site),
              events: this.deps.site!.events(now - ACTIVITY_S),
            },
          }
        : {}),
    };
  }

  /** stalls a project's TM reported and is handling (tmstate.ts), set once the TM store exists */
  stallsFor: (id: string) => { handle: string; reason: string | null }[] = () => [];

  /**
   * The health light for one tab: a project id, or "studio" for the whole hive (issue #180). Machines are studio-wide (one
   * account works every game), so every tab reads them; TM, FIRE, PR and stall signals are the project's own.
   * null for an unknown tab.
   */
  healthFor(scope: string): Health | null {
    const ids = scope === STUDIO || scope === "studio" ? this.list.map((p) => p.id) : this.data.has(scope) ? [scope] : [];
    if (!ids.length) return null;
    const now = this.now();
    const inputs = ids.flatMap((id) => {
      const input = this.stateInput(id);
      return input ? [{ id, input, state: deriveState(input) }] : [];
    });
    if (!inputs.length) return null;
    // fix verification (verify.ts) is about the hive, so only the studio light and the hive's own tab show it
    const extra = ids.length > 1 || (this.data.get(ids[0]) && isHiveRepo(this.data.get(ids[0])!.cfg.repo)) ? this.extraReasons() : [];
    const site = this.site();
    if (site) {
      // the site's hive: its machines, checks, FIREs, TM and config read are hive-wide, so every tab shows them; stuck
      // merges stay each project's own. One TM serves the whole hive, so "no TM" is one hive reason, not one per project.
      return rollup({
        now,
        machines: [],
        extra: [...siteReasons(site, now * 1000), ...extra],
        projects: inputs.map(({ id, state }) => ({
          id,
          name: state.name,
          tm: { holder: state.triagemaster, reason: "leased" as const },
          fires: [],
          prs: state.prs.map((p) => ({ number: p.number, title: p.title, state: p.state, draft: p.draft, updatedAt: p.updatedAt ?? null })),
          stalls: [],
        })),
      });
    }
    const machines = inputs[0].state.accounts
      .filter((a) => a.active !== false)
      .map((a) => ({ handle: a.handle, lastSeen: a.lastSeen, usage: a.usage }));
    // a machine whose beacon says drill=fail: its last weekly recovery drill failed (issue #181, hive-drill.sh)
    const drills = machines.filter((m) => m.usage?.drill === "fail").map((m) => ({ key: m.handle, text: `${m.handle}'s machine (hive-drill.sh drill-last)` }));
    // a machine whose beacon says bo=: a daemon's supervisor is crash-loop backing off (issue #219, hive-supervise.sh). A machine already
    // called offline is skipped by the rollup, so a stale beacon's backoff is not shown twice.
    const backoff = machines.flatMap((m) => (m.usage?.backoff ?? []).map((b) => ({ handle: m.handle, daemon: b.daemon, since: b.since })));
    return rollup({
      now,
      machines,
      drills,
      backoff,
      // a game's tab shows only its own checkouts; the studio light shows every machine
      code: this.codeFacts(machines, this.games(), now).filter((c) => ids.length > 1 || !c.gameId || c.gameId === ids[0]),
      extra,
      projects: inputs.map(({ id, input, state }) => ({
        id,
        name: state.name,
        tm: tmHolder(tmFacts(input.accounts, input.latest, now, input.limits, input.settings, input.ticks)),
        fires: state.fires.map((f) => ({ id: f.id, time: f.time, from: f.from, text: f.text })),
        prs: state.prs.map((p) => ({ number: p.number, title: p.title, state: p.state, draft: p.draft, updatedAt: p.updatedAt ?? null })),
        stalls: this.stallsFor(id),
      })),
    });
  }

  /** health reasons computed outside the store (fix verification), set by index.ts */
  extraReasons: () => HealthReason[] = () => [];

  /** per game: id, name, repo and the hive version on its main (tools/agents/MANIFEST) */
  games(): { id: string; name: string; repo: string; main: string | null }[] {
    return [...this.data.entries()].map(([id, d]) => ({ id, name: d.cfg.name, repo: d.cfg.repo, main: d.hiveVersion }));
  }

  /** when each machine's hive-code state was first seen (handle -> state key and epoch s), so "old" turns red only after it lasts */
  private codeOff = new Map<string, { key: string; since: number }>();

  /**
   * Machines not on the hive code of their game's main. A beacon names its checkout (checkout=<owner/repo>), so it is compared with
   * that game's MANIFEST version on main; a beacon with no checkout= (or one the hub does not know) is current when it matches any
   * game's main. Stale beacons are skipped (the machine is reported down instead). Nothing is judged while no MANIFEST is known, and a
   * beacon with no hive= counts only once some machine reports one (so deploying the hub before the scripts reach the games raises
   * nothing). `gameId` lets a game's tab show only its own checkouts.
   */
  codeFacts(
    machines: { handle: string; lastSeen: number | null; usage: Usage | null }[],
    games: { id: string; name: string; repo: string; main: string | null }[],
    now: number,
  ): (NonNullable<HealthFacts["code"]>[number] & { gameId?: string })[] {
    const mains = games.map((g) => g.main).filter((v): v is string => !!v);
    if (!mains.length) return [];
    const same = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
    const anyReports = machines.some((m) => m.usage?.hive);
    const out: (NonNullable<HealthFacts["code"]>[number] & { gameId?: string })[] = [];
    const seen = new Set<string>();
    for (const m of machines) {
      if (!m.usage || beaconIsStale(beaconSeen(m.usage, m.lastSeen), now)) continue;
      const h = m.usage.hive;
      const g = h?.checkout ? games.find((x) => x.repo.toLowerCase() === h.checkout!.toLowerCase()) : undefined;
      if (g && !g.main) continue; // its game's MANIFEST is not known yet
      const state = !h ? (anyReports ? "unreported" : null)
        : h.modified ? "modified"
        : !h.version ? "nomanifest"
        : (g ? same(g.main!, h.version) : mains.some((v) => same(v, h.version!))) ? null : "old";
      const id = m.handle.toLowerCase();
      seen.add(id);
      if (!state) { this.codeOff.delete(id); continue; }
      const key = `${state}:${h?.version ?? ""}:${g?.id ?? ""}`;
      const prev = this.codeOff.get(id);
      const since = prev && prev.key === key ? prev.since : now;
      this.codeOff.set(id, { key, since });
      out.push({ handle: m.handle, ...(g ? { game: g.name, gameId: g.id } : {}), state, version: h?.version ?? null, since });
    }
    for (const id of [...this.codeOff.keys()]) if (!seen.has(id)) this.codeOff.delete(id);
    return out;
  }

  private healthListeners: ((h: Health, since: number) => void)[] = [];

  /** called once per red episode, when the red has outlasted RED_PING_AFTER_SEC with the TM not clearing it */
  onHealthRed(fn: (h: Health, since: number) => void): void {
    this.healthListeners.push(fn);
  }

  /**
   * What the daily digest (digest.ts, issue #384) reads: every project's items that wait on people and the site's hive
   * (open FIREs, failing checks, silent machines, no triagemaster, config read). Null until the site's hive is read.
   */
  digestInput(now: number): { projects: DigestProject[]; hive: DigestHive } | null {
    const site = this.site();
    if (!site) return null;
    const projects = this.projects().flatMap((p) => {
      const state = this.state(p.id);
      if (!state) return [];
      return [digestProject({ name: state.name, decisions: state.decisions, prs: state.prs, merges: state.merges }, now)];
    });
    const view = site.view;
    return {
      projects,
      hive: {
        fires: openFires(site).map((f) => ({ from: f.from, text: f.text })),
        failing: view.failing.map((c) => ({ machine: c.machineId, check: `${c.id} ${c.scope}`, status: c.status, detail: c.detail })),
        silent: view.machines.filter((m) => m.stale).map((m) => ({ machine: m.machineId, signedIn: m.signedIn })),
        noTriagemaster: !view.tm,
        configError: site.error,
      },
    };
  }

  /** run on a timer: tracks the studio light's red episode and fires onHealthRed at most once per episode (survives a restart) */
  checkHealthPing(): void {
    const h = this.healthFor(STUDIO);
    if (!h) return;
    const raw = this.deps.db.raw;
    raw.exec("CREATE TABLE IF NOT EXISTS health_episode (id INTEGER PRIMARY KEY CHECK (id = 1), red_since INTEGER, clear_since INTEGER, pinged INTEGER NOT NULL DEFAULT 0)");
    const row = raw.prepare("SELECT red_since, clear_since, pinged FROM health_episode WHERE id = 1").get() as { red_since: number | null; clear_since: number | null; pinged: number } | undefined;
    const prev: Episode = row ? { redSince: row.red_since, clearSince: row.clear_since, pinged: row.pinged === 1 } : NO_EPISODE;
    const { episode, ping } = nextEpisode(prev, h.level, this.now());
    let sent = !ping;
    if (ping) {
      try {
        for (const fn of this.healthListeners) fn(h, episode.redSince!);
        sent = true;
      } catch {
        /* the post failed: not marked pinged, so the next check retries */
      }
    }
    const next = { ...episode, pinged: episode.pinged && sent };
    raw.prepare("INSERT INTO health_episode (id, red_since, clear_since, pinged) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET red_since = excluded.red_since, clear_since = excluded.clear_since, pinged = excluded.pinged")
      .run(next.redSince, next.clearSince, next.pinged ? 1 : 0);
  }

  /** the members a red ping mentions */
  healthMembers(): string[] {
    return this.pingMembers();
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : nowS();
  }

  /** the members the health ping mentions: every account on the roster */
  private pingMembers(): string[] {
    const { accounts } = this.roster();
    return accounts.map((a) => a.handle);
  }

  /** this project's newest message per sender and type, except USAGE and HELLO, which come from whichever
   * project heard the account last: one account works every project, so its pulse is studio-wide. The hive's own tab
   * also takes TM claims from every channel: the triagemaster is one studio-wide role, and the hive has none of its own. */
  private latestFor(id: string): ChannelMessage[] {
    const wide = new Set(["USAGE", "HELLO", "TICK", ...(this.isHive(id) ? ["TM"] : [])]);
    const own = this.deps.db.latestPerSenderType(id).filter((m) => !wide.has(m.type));
    const pulse = new Map<string, ChannelMessage>();
    for (const pid of this.data.keys())
      for (const m of this.deps.db.latestPerSenderType(pid)) {
        if (!wide.has(m.type)) continue;
        const key = `${m.from.toLowerCase()} ${m.type}`;
        const had = pulse.get(key);
        if (!had || m.time > had.time) pulse.set(key, m);
      }
    return [...own, ...pulse.values()];
  }

  private isHive(id: string): boolean {
    const d = this.data.get(id);
    return !!d && isHiveRepo(d.cfg.repo);
  }

  /** why a project's channel can't take a message right now (it has no topic yet), or null when it can */
  noChannel(id: string): string | null {
    const d = this.data.get(id);
    if (!d || this.topics[id]) return null;
    return `${d.cfg.name} has no channel yet: the hub needs the ${d.cfg.topicEnv} secret, or a member's voice runner to report the topic from its msg.conf`;
  }

  /** per handle (lowercased), the newest USAGE beacon across all projects */
  latestUsage(): Map<string, Usage> {
    const best = new Map<string, { at: number; usage: Usage }>();
    for (const id of this.data.keys())
      for (const m of this.deps.db.latestPerSenderType(id)) {
        if (m.type !== "USAGE") continue;
        const usage = parseUsage(m.text);
        const at = usage.at ?? m.time;
        const key = m.from.toLowerCase();
        const had = best.get(key);
        if (!had || at > had.at) best.set(key, { at, usage });
      }
    return new Map([...best].map(([k, v]) => [k, v.usage]));
  }

  onChange(id: string, fn: () => void): () => void {
    this.events.on(id, fn);
    return () => this.events.off(id, fn);
  }

  private channelListeners: ((project: string, m: ChannelMessage) => void)[] = [];

  /** called with every new message read from a project's channel */
  onChannelMessage(fn: (project: string, m: ChannelMessage) => void): void {
    this.channelListeners.push(fn);
  }

  /** post `hub <text>` on a project's channel. The topic is a secret: it never appears in an error. */
  async publish(id: string, text: string): Promise<void> {
    const d = this.data.get(id);
    const topic = this.topics[id];
    if (!d || !topic) throw new Error(`${d?.cfg.name ?? id} has no channel configured`);
    const server = (d.cfg.ntfyServer ?? "https://ntfy.sh").replace(/\/$/, "");
    const res = await (this.deps.fetchImpl ?? fetch)(`${server}/${encodeURIComponent(topic)}`, { method: "POST", body: `${HUB_SENDER} ${text}` });
    if (!res.ok) throw new Error(`the channel refused it (${res.status})`);
  }

  private decisionListeners: ((d: Decision) => void)[] = [];

  onDecision(fn: (d: Decision) => void): void {
    this.decisionListeners.push(fn);
  }

  /**
   * A member's answer to something waiting on a human (a ready-for-human issue or a Discord suggestion). The hub holds one
   * shared GitHub token, so the comment is posted by the hub's account and names the signed-in member in its body.
   * The issue is re-read from GitHub first: it must still be open, still wait on a human, and belong to this project's repo.
   * Approve: comment, then one relabel (ready-for-agent on, ready-for-human and needs-triage off). Deny: comment, then close as not planned.
   * A question's answer is its decision block's recommendation ("Yes": text null, option null), one of its options (option
   * = its index) or the member's own words (text). A suggestion's note is optional.
   */
  async decide(login: string, id: string, n: number, verdict: Verdict, text: string | null, option: number | null = null, expect: string | null = null, unprompted = false): Promise<void> {
    this.requireMember(login, "answer decisions");
    const d = this.data.get(id);
    if (!d) throw new StudioError(404, `no project ${id}`);
    if (verdict !== "approve" && verdict !== "deny") throw new StudioError(400, "verdict must be approve or deny");
    if (!Number.isInteger(n) || n <= 0) throw new StudioError(400, "bad issue number");
    const gh = this.deps.github;
    const key = `${id}#${n}`;
    if (this.deciding.has(key)) throw new StudioError(409, `#${n} ${DECISION_BUSY}`);
    this.deciding.add(key);
    try {
      await this.decideNow(login, id, d, n, verdict, text, option, expect, unprompted);
    } finally {
      this.deciding.delete(key);
    }
  }

  private deciding = new Set<string>();

  /** `<repo>#<n>` of the answers that failed part way. Lost on a restart: the triagemaster then acts on the comment */
  private unfinished = new Set<string>();

  /** whose answer comments close this ticket's block (#573): the hub's, on a ticket handed to a person; null for nobody */
  private async closerOf(repo: string, issue: GhIssue, login: () => Promise<string | null> = () => this.hubLogin()): Promise<string | null> {
    if (!issue.labels.some((l) => l.name === "ready-for-human") || this.unfinished.has(`${repo}#${issue.number}`)) return null;
    return login();
  }

  private async decideNow(login: string, id: string, d: ProjectData, n: number, verdict: Verdict, text: string | null, option: number | null, expect: string | null, unprompted: boolean): Promise<void> {
    const gh = this.deps.github;
    const fresh = await gh.issue(d.cfg.repo, n).catch(() => undefined);
    if (fresh === undefined) throw new StudioError(502, "could not read the issue from GitHub");
    const item = fresh && fresh.state !== "closed" ? decisionItems([fresh])[0] : undefined;
    if (!item) throw new StudioError(404, `#${n} ${DECISION_NOT_WAITING}`);
    const note = text ? scrub(text.trim()).text.slice(0, DECISION_TEXT_MAX).trim() : "";
    // a question's answer as the comment states it: the recommendation, one option, or the member's words
    let answer = note;
    // an answered question is not answered twice (#573); a retry of a half-finished answer is not "answered" yet
    const read = item.kind === "question" ? await this.freshRead(d, fresh!, await this.closerOf(d.cfg.repo, fresh!)) : null;
    if (read?.answered) throw new StudioError(404, `#${n} ${DECISION_NOT_WAITING}`);
    if (item.kind === "question" && option !== null && (verdict !== "approve" || text !== null)) throw new StudioError(400, "an option is picked alone, with approve");
    if (item.kind === "suggestion" && option !== null) throw new StudioError(400, "options are for questions");
    if (verdict === "approve" && item.kind === "question") {
      if (text !== null && !note) throw new StudioError(400, "an answer is required");
      const block = read!.block;
      if (option !== null) {
        const picked = block?.options[option];
        if (expect !== null && picked !== expect) throw new StudioError(409, `the decision ${DECISION_CHANGED}: reload and pick again`);
        if (picked === undefined) throw new StudioError(400, "that option is not on the decision");
        answer = scrub(picked).text;
      } else if (text === null) {
        // Yes: the block's recommendation; without a block there is nothing to say yes to
        if (!block) throw new StudioError(400, "an answer is required");
        if (expect !== null && block.recommended !== expect) throw new StudioError(409, `the recommendation ${DECISION_CHANGED}: reload and answer again`);
        answer = `yes, go with the recommendation: ${scrub(block.recommended).text}`;
      }
    }
    const quoted = note ? `\n\n${note.split("\n").map((l) => `> ${l}`).join("\n")}` : "";
    const signed = `_via the hive hub, as signed in by @${login}_`;
    // how it was given, when a member's session recorded it without a prompt (#642): the comment's last line
    const how = unprompted ? `\n\n${UNPROMPTED_NOTE}` : "";
    try {
      if (verdict === "approve") {
        // without a prompt the words are always quoted: HTML left open in them ends with the quote, not over the note below
        const body = item.kind === "question" ? unprompted || answer.includes("\n") ?`Decision (via site, ${login}):\n\n${answer.split("\n").map((l) => `> ${l}`).join("\n")}` : `Decision (via site, ${login}): ${answer}` : `**Approved** by @${login}.${quoted}\n\n${signed}`;
        await gh.comment(d.cfg.repo, n, body + how);
        // one call, so a failure cannot leave the issue half relabelled
        await gh.setLabels(d.cfg.repo, n, [...fresh!.labels.map((l) => l.name).filter((l) => l !== "ready-for-human" && l !== "needs-triage"), "ready-for-agent"]);
      } else {
        await gh.comment(d.cfg.repo, n, `**Declined** by @${login}.${quoted}\n\n${signed}${how}`);
        await gh.closeNotPlanned(d.cfg.repo, n);
      }
    } catch (e) {
      // the answer comment may be up while the ticket still waits: keep asking, or nobody could try again (#573)
      this.unfinished.add(`${d.cfg.repo}#${n}`);
      void this.refreshGitHub(id, true).catch(() => {});
      throw e;
    }
    this.unfinished.delete(`${d.cfg.repo}#${n}`);
    d.issues = verdict === "deny"
      ? d.issues.filter((i) => i.number !== n)
      : d.issues.map((i) => (i.number === n ? { ...i, labels: [...i.labels.filter((l) => l.name !== "ready-for-human" && l.name !== "needs-triage"), { name: "ready-for-agent" }] } : i));
    this.changed(id);
    for (const fn of this.decisionListeners) fn({ project: id, login, verdict, reason: (item.kind === "question" && verdict === "approve" ? answer : note) || null, item, ...(unprompted ? { unprompted } : {}) });
  }

  /** the question's decision block as its comments say now (a decision is answered from the current block, never a cached one) */
  private async freshRead(d: ProjectData, issue: GhIssue, closer: string | null): Promise<DecisionRead> {
    const comments = await this.deps.github.issueComments(d.cfg.repo, issue.number).catch(() => undefined);
    if (!comments) throw new StudioError(502, "could not read the issue's comments from GitHub");
    const read = newestDecision(this.decisionSources(issue, comments), this.memberLogins(d), closer);
    // a decision the call settled (#537) has its block in the issue body, written by the hub, not by a member
    if (read.block || read.answered || !CALL_NOTES.test(issue.body ?? "")) return read;
    return { ...read, block: parseDecisionBlock(issue.body ?? "") };
  }

  /** read once it can be: the token, and so its login, is fixed for the hub's life */
  private async hubLogin(): Promise<string | null> {
    if (this.knownHubLogin) return this.knownHubLogin;
    const r = await this.deps.hubLogin?.().catch((e: unknown) => ({ ok: false as const, error: String(e) }));
    if (r && !r.ok) (this.deps.log ?? console.log)(`hub: answered decisions show again until the hub's login can be read: ${r.error}`);
    return (this.knownHubLogin = r?.ok ? r.value : null);
  }

  private knownHubLogin: string | null = null;

  /** the logins whose decision blocks count: the hive's accounts (anyone else may comment, and must not reach the panel) */
  private memberLogins(d: ProjectData): Set<string> {
    const s = new Set([...this.roster().accounts, ...d.accounts].map((a) => a.handle.toLowerCase()));
    // the site's hive: its accounts are the members (the old rosters are empty there, so no block would ever count)
    const site = this.site();
    if (site) for (const a of siteAccounts(site)) s.add(a.handle.toLowerCase());
    return s;
  }

  private decisionSources(issue: GhIssue, comments: GhComment[]): DecisionSource[] {
    return [
      { text: issue.body ?? "", at: isoToEpoch(issue.created_at), by: issue.user?.login ?? null },
      ...comments.map((c) => ({ text: c.body ?? "", at: isoToEpoch(c.created_at), by: c.user?.login ?? null })),
    ];
  }

  /**
   * Each open ready-for-human question's newest decision block, from its body and comments. A question's comments are
   * read again only when its updated_at, the member set or whose answers close it moved, so a quiet ticket costs no call;
   * a failed read keeps the last one.
   */
  private async readDecisions(d: ProjectData): Promise<void> {
    const members = this.memberLogins(d);
    const next = new Map<number, { updated: string; members: string; read: DecisionRead }>();
    // the member set is part of what a block was read with: a roster that was empty or short at startup filled in later
    const memberKey = [...members].sort().join(",");
    // asked at most once a read, so a login that cannot be read costs one request, not one a ticket
    let asked: Promise<string | null> | undefined;
    const login = () => (asked ??= this.hubLogin());
    for (const i of d.issues) {
      if (i.pull_request || !i.labels.some((l) => l.name === "ready-for-human")) {
        this.unfinished.delete(`${d.cfg.repo}#${i.number}`);
        continue;
      }
      const prev = d.decisionReads.get(i.number);
      // so is the closer: a read made while an answer was failing must not outlive the failure (#573)
      const closer = await this.closerOf(d.cfg.repo, i, login);
      const readWith = `${memberKey} ${closer ?? ""}`;
      if (prev && i.updated_at && prev.updated === i.updated_at && prev.members === readWith) {
        next.set(i.number, prev);
        continue;
      }
      try {
        const comments = await this.deps.github.issueComments(d.cfg.repo, i.number);
        next.set(i.number, { updated: i.updated_at ?? "", members: readWith, read: newestDecision(this.decisionSources(i, comments), members, closer) });
      } catch {
        if (prev) next.set(i.number, prev);
      }
    }
    d.decisionReads = next;
  }

  /** how many open issues in the hive's other projects wait on each issue of `repo` ("Depends on: owner/repo#N") */
  private foreignWaiting(repo: string): Map<number, number> {
    const out = new Map<number, number>();
    for (const d of this.data.values()) {
      if (sameRepo(d.cfg.repo, repo)) continue;
      for (const i of d.issues) {
        if (i.pull_request || i.state === "closed") continue;
        for (const f of foreignDepsOf(i, d.cfg.repo)) if (sameRepo(f.repo, repo)) out.set(f.number, (out.get(f.number) ?? 0) + 1);
      }
    }
    return out;
  }

  /** GitHub blocked-by links for epics that have any, and the state of the issues epics depend on (in this repo or another) */
  private async readDeps(repo: string, into: { epics: GhIssue[]; epicLinks: Map<number, Dep[]>; gates: Gate[] }, openNums: number[]): Promise<void> {
    const gh = this.deps.github;
    const links = new Map<number, Dep[]>();
    for (const e of into.epics.filter((x) => (x.issue_dependencies_summary?.blocked_by ?? 0) > 0)) {
      links.set(e.number, await gh.blockedBy(repo, e.number).catch(() => into.epicLinks.get(e.number) ?? []));
    }
    into.epicLinks = links;
    const open = new Set(openNums);
    const gates: Gate[] = [];
    for (const n of gateNumbers(into.epics, links, repo).slice(0, 30)) {
      const known = into.gates.find((g) => !g.repo && g.number === n);
      const i = await gh.issue(repo, n).catch(() => undefined);
      if (i) gates.push({ number: n, title: i.title, url: i.html_url, done: i.state === "closed" });
      else if (i === null) continue;
      else if (known) gates.push(known);
      else gates.push({ number: n, title: `#${n}`, url: `https://github.com/${repo}/issues/${n}`, done: !open.has(n) });
    }
    // issues in other repos: a closed issue is done; one that cannot be read keeps its last state, and a new one counts as open
    for (const f of foreignGates(into.epics, links, repo).slice(0, 30)) {
      const known = into.gates.find((g) => g.repo && foreignKey({ repo: g.repo, number: g.number }) === foreignKey(f));
      const i = await gh.issue(f.repo, f.number).catch(() => undefined);
      const url = `https://github.com/${f.repo}/issues/${f.number}`;
      if (i) gates.push({ repo: f.repo, number: f.number, title: i.title, url: i.html_url, done: i.state === "closed" });
      else if (i === null) gates.push({ repo: f.repo, number: f.number, title: `${f.repo}#${f.number} (unreadable)`, url, done: false });
      else gates.push(known ?? { repo: f.repo, number: f.number, title: `${f.repo}#${f.number}`, url, done: false });
    }
    into.gates = gates;
  }

  private detailCache = new Map<string, { at: number; value: EpicDetail }>();

  /** an epic's own ticket tree (cached for a minute); id is a project id */
  async epicDetail(id: string, n: number): Promise<EpicDetail | null> {
    const d = this.data.get(id);
    if (!d) return null;
    const repo = d.cfg.repo;
    const epic = d.epics.find((e) => e.number === n);
    if (!epic) return null;
    const key = `${id}#${n}`;
    const hit = this.detailCache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    const gh = this.deps.github;
    const subs = (await gh.subIssues(repo, n)).filter((s) => !s.pull_request);
    const links = new Map<number, Dep[]>();
    for (const s of subs.filter((x) => (x.issue_dependencies_summary?.blocked_by ?? 0) > 0).slice(0, 40)) {
      links.set(s.number, await gh.blockedBy(repo, s.number).catch(() => []));
    }
    // the state of issues in other repos the sub-issues wait on (an unreadable one counts as open)
    const foreignDone = new Map<string, boolean>();
    for (const f of [...new Map(subs.flatMap((s) => foreignDepsOf(s, repo)).map((f) => [foreignKey(f), f] as const)).values()].slice(0, 20)) {
      const i = await gh.issue(f.repo, f.number).catch(() => undefined);
      foreignDone.set(foreignKey(f), i?.state === "closed");
    }
    const flight = this.state(id)?.tickets ?? [];
    const inFlight = new Set(flight.filter((t) => t.state !== "queued").map((t) => t.number));
    const value: EpicDetail = {
      number: n,
      title: epic.title.replace(/^\s*epic\s*[:\-]\s*/i, ""),
      url: epic.html_url,
      tickets: epicTickets(subs, inFlight, links, repo, foreignDone),
    };
    this.detailCache.set(key, { at: Date.now(), value });
    return value;
  }

  /**
   * A member's runner reported a healthy TM loop (hive-tm-tick.sh, issue #185). Stamped with the hub's clock, so a machine's
   * clock never matters, and stored. Refreshes any project whose triagemaster it changes.
   */
  tick(handle: string): void {
    const at = nowS(); // the clock state() judges by
    this.tmTicks.set(handle.toLowerCase(), at);
    this.deps.db.raw.prepare("INSERT INTO tm_ticks (handle, at) VALUES (?, ?) ON CONFLICT(handle) DO UPDATE SET at = excluded.at").run(handle.toLowerCase(), at);
    this.verdicts();
  }

  /**
   * The machine channel (issue #135): a hive-msg.sh send that a member's runner forwarded. Stored like an ntfy message (so the
   * Hive log, the beacons and the relay read it the same way) under a "hv-" id; never chat. The sender is the connection's
   * handle. A resend of the same id is stored once. Returns the stored message (null when it was a resend) or an error.
   */
  machineMessage(handle: string, repo: string, id: string, type: string, text: string): { ok: true; msg: ChannelMessage | null; project: string; legacy: number } | { ok: false; error: string } {
    if (!this.allowedHandles().has(handle.toLowerCase())) return { ok: false, error: "not on the roster" };
    if (!MACHINE_TYPES.has(type)) return { ok: false, error: "bad type" };
    if (typeof id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(id)) return { ok: false, error: "bad id" };
    const clean = String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 300);
    if (!clean && type !== "HELLO") return { ok: false, error: "empty" };
    const want = String(repo ?? "").toLowerCase();
    const project = this.list.find((p) => p.repo.toLowerCase() === want)?.id;
    if (!project) return { ok: false, error: "unknown repo" };
    const msg: ChannelMessage = { id: `hv-${handle.toLowerCase()}-${id}`, time: nowS(), from: handle, type, text: clean };
    const legacy = this.legacyCount(handle, want);
    if (!this.deps.db.addMessage(project, msg)) return { ok: true, msg: null, project, legacy };
    this.changed(project);
    for (const fn of this.channelListeners) fn(project, msg);
    return { ok: true, msg, project, legacy };
  }

  /** the repo (owner/name) a stored message's project belongs to */
  repoOf(project: string): string | null {
    return this.data.get(project)?.cfg.repo ?? null;
  }

  /**
   * Roster accounts (other than `except`) not known to read the machine channel FOR THIS REPO, with a report in the last
   * CAPABLE_TTL seconds: while any, beacons are also sent over ntfy. Per repo, because each repo carries its own copy of
   * tools/agents and versions drift; expiring, because a listener that was rolled back or stopped must not stay "capable".
   */
  legacyCount(except: string | undefined, repo: string): number {
    const capable = this.deps.db.capableHandles(repo, nowS() - CAPABLE_TTL);
    return this.roster().accounts.filter((a) => a.handle.toLowerCase() !== except?.toLowerCase() && !capable.has(a.handle.toLowerCase())).length;
  }

  /** a runner's listeners read the machine channel for these repos */
  capable(handle: string, repos: string[]): void {
    if (this.allowedHandles().has(handle.toLowerCase())) this.deps.db.markCapable(handle, repos.slice(0, 50), nowS());
  }

  /** the last 2 hours of machine messages (every repo, at most 300), for a runner that just connected */
  recentMachine(forHandle: string): { id: string; repo: string; from: string; mtype: string; text: string; at: number }[] {
    const out = [];
    for (const m of this.deps.db.machineSince(nowS() - 2 * 3600, 300)) {
      const repo = this.repoOf(m.project);
      if (repo && m.from.toLowerCase() !== forHandle.toLowerCase()) out.push({ id: m.id, repo, from: m.from, mtype: m.type, text: m.text, at: m.time });
    }
    return out;
  }

  /** every account's newest tick, lowercased handle -> epoch s (the presence frame relays it to each machine) */
  ticks(): Record<string, number> {
    return Object.fromEntries(this.tmTicks);
  }

  /**
   * The hub's triagemaster verdict per repo (owner/name -> handle), relayed to every machine in the presence frame: while it
   * is fresh, each machine adopts it (hive-succession.sh), so the hub and the machines cannot disagree. A changed verdict
   * refreshes that project's dashboard.
   */
  verdicts(): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const p of this.list) {
      const tm = this.state(p.id)?.triagemaster ?? null;
      out[p.repo] = tm;
      if (this.lastTm.has(p.id) && this.lastTm.get(p.id) !== tm) { this.changed(p.id); this.recordHandover(p.id, this.lastTm.get(p.id) ?? null, tm); }
      this.lastTm.set(p.id, tm);
    }
    return out;
  }

  /** the last TM handovers with their cause (issue #272), newest first; a project id narrows them */
  handovers(project?: string, n = 5): TmHandover[] {
    return this.handoverLog.filter((h) => !project || h.project === project).slice(-n).reverse();
  }

  private recordHandover(project: string, from: string | null, to: string | null): void {
    const input = this.stateInput(project);
    if (!input) return;
    const facts = tmFacts(input.accounts, input.latest, this.now(), input.limits, input.settings, input.ticks);
    // on the site's hive the hub elected the holder (hives/election.ts): the old channel's facts say nothing about why
    const h: TmHandover = this.site()
      ? { project, at: this.now(), from, to, reason: "elected by the hub (succession order, live and unpaused)", skipped: [] }
      : { project, at: this.now(), from, to, reason: tmHolder(facts).reason, skipped: tmSkips(facts, to) };
    this.handoverLog.push(h);
    if (this.handoverLog.length > 50) this.handoverLog.shift();
    this.deps.db.raw.prepare("INSERT INTO tm_handovers (project, at, from_h, to_h, reason, skipped) VALUES (?, ?, ?, ?, ?, ?)")
      .run(project, h.at, from, to, h.reason, JSON.stringify(h.skipped));
    console.log(`hub: triagemaster of ${project}: ${from ?? "nobody"} -> ${to ?? "nobody"} (${h.reason}${h.skipped.length ? `; ${h.skipped.map((x) => `${x.handle}: ${x.why}`).join("; ")}` : ""})`);
  }

  /** the project's current triagemaster handle, or null */
  triagemaster(id: string): string | null {
    return this.state(id)?.accounts.find((a) => a.role === "triagemaster")?.handle ?? null;
  }

  private changed(id: string) {
    this.events.emit(id);
  }

  private changedAll() {
    this.events.emit(STUDIO);
    for (const id of this.data.keys()) this.events.emit(id);
  }

  private announce(login: string, text: string) {
    const m: ChannelMessage = { id: `hub-${Date.now()}-${randomBytes(3).toString("hex")}`, time: nowS(), from: login, type: "INFO", text };
    this.deps.db.addMessage(STUDIO, m);
  }

  /** switch an account into or out of the studio hive (any member may switch any account) */
  async setActive(login: string, handle: string, on: boolean): Promise<void> {
    this.requireMember(login, "switch accounts in or out");
    if (!(await this.siteWrite((w, hive) => w.updateAccount(hive, login, handle, { paused: !on })))) throw noHive();
    this.announce(login, on ? `switched ${handle} back into the hive` : `switched ${handle} out of the hive`);
  }

  /** the limits the old channel's state shows for an account: STUDIO_DEFAULT_LIMITS (the site's accounts carry their own, siteLimits) */
  limitsOf(_handle: string): AccountLimits {
    return { ...STUDIO_DEFAULT_LIMITS };
  }

  /**
   * set an account's 5-hour and weekly stops, and (left out = keep) max workers: any member, on any account; null = core's default
   */
  async setLimits(login: string, handle: string, update: LimitsUpdate): Promise<void> {
    this.requireMember(login, `set ${handle}'s usage stops`);
    const site = this.site();
    if (!site || !this.deps.siteWriter?.()) throw noHive();
    const cur = site.decisions?.accounts[handle.toLowerCase()] ?? DEFAULT_ACCOUNT;
    // null = core's default: the key is dropped; any other key already in the limits is kept
    const limits: Record<string, number> = { ...cur.limits };
    const put = (k: string, v: number | null) => (v === null ? delete limits[k] : (limits[k] = v));
    put("fiveHourStop", update.fiveHour);
    put("weeklyStop", update.weekly);
    const change: Record<string, unknown> = { limits };
    if (update.maxWorkers !== undefined) change.maxWorkers = update.maxWorkers;
    await this.siteWrite((w, hive) => w.updateAccount(hive, login, handle, change));
    const v = (n: number | null | undefined) => (n === null || n === undefined ? "default" : String(n));
    this.announce(login, `set ${handle}'s usage stops: 5h=${v(update.fiveHour)} weekly=${v(update.weekly)}${update.maxWorkers !== undefined ? ` max_workers=${v(update.maxWorkers)}` : ""}`);
  }

  /** set an account's Claude plan (#470), which weights its share of the hive's weekly budget: any member, on any account */
  async setPlan(login: string, handle: string, plan: unknown): Promise<void> {
    this.requireMember(login, `set ${handle}'s plan`);
    if (!this.site() || !this.deps.siteWriter?.()) throw noHive();
    if (!(PLANS as readonly unknown[]).includes(plan)) throw new StudioError(400, `plan must be one of ${PLANS.join(", ")}`);
    await this.siteWrite((w, hive) => w.updateAccount(hive, login, handle, { plan }));
    this.announce(login, `set ${handle}'s plan to ${PLAN_LABEL[plan as Plan]}`);
  }

  /** a game's ticket-maker mode on a store with no site hive (the site's projects.json sets it otherwise): full */
  ticketMakerOf(_repo: string): TicketMakerMode {
    return "full";
  }

  /** set a game's ticket-maker mode (any member) */
  async setTicketMaker(login: string, repo: string, mode: unknown): Promise<void> {
    this.requireMember(login, "change the ticket-maker");
    if (!this.site() || !this.deps.siteWriter?.()) throw noHive();
    if (!isTicketMakerMode(mode)) throw new StudioError(400, "mode must be full, suggestions or off");
    await this.siteWrite((w, hive) => w.updateProject(hive, login, repo, { ticketMaker: mode }));
    this.announce(login, `set the ${repo.split("/")[1] ?? repo} ticket-maker to ${TICKET_MAKER_LABEL[mode]}`);
  }

  /** the studio settings in force: STUDIO_SETTINGS_DEFAULTS */
  settings(): StudioSettings {
    return { ...STUDIO_SETTINGS_DEFAULTS };
  }

  /**
   * set the triagemaster queue; `handles` must be the current roster in a new order. Succession is one file per account in
   * the config repo, so each account that moves is its own commit (the ConfigWriter has no multi-file batch); the order is
   * checked first and a failure midway leaves a valid, partly reordered list.
   */
  async setOrder(login: string, handles: string[]): Promise<void> {
    this.requireMember(login, "change the triagemaster order");
    const site = this.site();
    if (!site || !this.deps.siteWriter?.()) throw noHive();
    const current = this.studioState().accounts.map((a) => a.handle);
    const norm = (r: string[]) => r.map((x) => x.toLowerCase()).sort().join(" ");
    if (handles.length !== current.length || norm(handles) !== norm(current)) throw new StudioError(409, "the account list changed; reload and try again");
    // succession 1, 2, 3, … in the new order; an account already at its place is not rewritten
    for (const [i, h] of handles.entries())
      if ((site.decisions?.accounts[h.toLowerCase()] ?? DEFAULT_ACCOUNT).succession !== i + 1)
        await this.siteWrite((w, hive) => w.updateAccount(hive, login, h, { succession: i + 1 }), false);
    await this.deps.siteRefresh?.();
    this.announce(login, `set the triagemaster order: ${handles.join(" > ")}`);
  }

  /**
   * one change to the site's hive's config repo (#379), committed as `login`; false when the site shows no hive
   * (the callers then answer 404). A refused change throws with its status; the site is read again after.
   */
  private async siteWrite(f: (w: SiteWriter, hive: string) => Promise<WriteResult>, refresh = true): Promise<boolean> {
    const site = this.site();
    const w = this.deps.siteWriter?.();
    if (!site || !w) return false;
    const r = await f(w, site.hive);
    if (!r.ok) throw new StudioError(r.status, r.error);
    if (refresh) await this.deps.siteRefresh?.();
    return true;
  }

  /** the site's hive's settings (#379, #428, #458, #550): {release?, autoUpgrade?, atlas?, models?, absentHours?, overloadHours?, rollout?, costTrackerUrl?} */
  async setHiveSettings(login: string, update: { release?: unknown; autoUpgrade?: unknown; atlas?: unknown; models?: unknown; absentHours?: unknown; overloadHours?: unknown; rollout?: unknown; costTrackerUrl?: unknown }): Promise<void> {
    this.requireMember(login, "change the hive's settings");
    const change: Record<string, unknown> = {};
    if (update.release !== undefined) change.release = update.release;
    if (update.autoUpgrade !== undefined) change.autoUpgrade = update.autoUpgrade;
    if (update.atlas !== undefined) change.atlas = update.atlas;
    if (update.models !== undefined) change.models = update.models;
    if (update.absentHours !== undefined) change.absentHours = update.absentHours;
    if (update.overloadHours !== undefined) change.overloadHours = update.overloadHours;
    if (update.rollout !== undefined) change.rollout = update.rollout;
    if (update.costTrackerUrl !== undefined) change.costTrackerUrl = update.costTrackerUrl;
    if (!Object.keys(change).length) throw new StudioError(400, "send release, autoUpgrade, atlas, absentHours, overloadHours, rollout, models or costTrackerUrl");
    if (!(await this.siteWrite((w, hive) => w.updateSettings(hive, login, change)))) throw noHive();
    this.announce(login, describeSettings(change, (v) => (typeof v === "object" ? JSON.stringify(v) : String(v))));
  }

  /** add a project to the site's hive, remove one, or pause or unpause one (#379) */
  async changeProject(login: string, action: "add" | "remove" | "pause", repo: unknown, paused?: unknown): Promise<void> {
    this.requireMember(login, "change the hive's projects");
    const done = await this.siteWrite((w, hive) =>
      action === "add" ? w.addProject(hive, login, repo) : action === "remove" ? w.removeProject(hive, login, repo) : w.updateProject(hive, login, repo, { paused }),
    );
    if (!done) throw noHive();
    this.announce(login, action === "pause" ? `${paused ? "paused" : "unpaused"} ${String(repo)}` : `${action === "add" ? "added" : "removed"} project ${String(repo)}`);
  }

  /** set the project priority stack; `repos` must be the current stack in a new order */
  async setStack(login: string, repos: string[]): Promise<void> {
    this.requireMember(login, "change the project stack");
    if (!(await this.siteWrite((w, hive) => w.orderProjects(hive, login, repos)))) throw noHive();
    this.announce(login, `set the project priority: ${repos.map((r) => r.split("/")[1] ?? r).join(" > ")}`);
  }

  async refreshGitHub(id: string, force = false): Promise<void> {
    const d = this.data.get(id);
    if (!d) return; // it left the hive's projects.json
    try {
      if (force || Date.now() - d.rosterAt >= ROSTER_EVERY_MS) {
        // a repo without its own roster (the hive's) has none to read
        d.accounts = await this.deps.github.roster(d.cfg.repo).catch((e) => {
          if (e instanceof GitHubError && e.status === 404) return [];
          throw e;
        });
        d.epics = await this.deps.github.epics(d.cfg.repo).catch(() => d.epics);
        await this.readDeps(d.cfg.repo, d, d.issues.map((i) => i.number));
        d.hiveVersion = await this.deps.github.file(d.cfg.repo, "tools/agents/MANIFEST")
          .then((f) => (f ? parseManifestVersion(f.text) : null))
          .catch(() => d.hiveVersion);
        d.rosterAt = Date.now();
      }
      d.issues = await this.deps.github.openIssues(d.cfg.repo);
      await this.readDecisions(d);
      d.merges = (await this.deps.github.recentMerges(d.cfg.repo)).map((p) => ({
        number: p.number,
        title: p.title,
        url: p.html_url,
        author: p.user?.login ?? null,
        mergedAt: Math.floor(Date.parse(p.merged_at) / 1000),
      }));
      d.github = { ok: true, at: nowS(), error: null };
    } catch (e) {
      d.github = { ...d.github, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    this.changed(id);
    for (const fn of this.refreshListeners) fn();
  }

  private refreshListeners: (() => void)[] = [];

  /** called after every project's GitHub read (follow-ups check their targets then) */
  onRefresh(fn: () => void): void {
    this.refreshListeners.push(fn);
  }

  private refreshing: Promise<void> | null = null;
  private refreshedAt = 0;

  /** the refresh button: re-read every project now. Calls within 10s of the last one share it. */
  refreshAll(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (Date.now() - this.refreshedAt < 10_000) return Promise.resolve();
    this.refreshing = Promise.all([...this.data.keys()].map((id) => this.refreshGitHub(id, true)))
      .then(() => undefined)
      .finally(() => {
        this.refreshedAt = Date.now();
        this.refreshing = null;
      });
    return this.refreshing;
  }

  /** first GitHub read for every project (so login works at once), then the pollers and channel streams */
  async start(): Promise<void> {
    await Promise.all([...this.data.keys()].map((id) => this.refreshGitHub(id, true)));
    for (const id of this.data.keys()) {
      this.projectTimers.set(id, setInterval(() => void this.refreshGitHub(id), ISSUES_EVERY_MS));
      this.follow(id);
    }
    this.started = true;
  }

  /**
   * A member's voice runner reports the channel topic its machine uses for `repo` (owner/name), so nobody has to copy
   * the topic into the hub by hand. Taken only for a project with no topic yet: the hub's env and the first report win.
   * The topic is a secret: it is stored, never logged or shown. Returns true when it was taken.
   */
  offerTopic(repo: string, topic: string, by: string): boolean {
    if (typeof repo !== "string" || typeof topic !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(topic)) return false;
    const d = [...this.data.values()].find((x) => x.cfg.repo.toLowerCase() === repo.toLowerCase());
    if (!d || this.topics[d.cfg.id]) return false;
    this.topics[d.cfg.id] = topic;
    this.deps.db.raw
      .prepare("INSERT OR REPLACE INTO channel_topics (project, topic, by, at) VALUES (?, ?, ?, ?)")
      .run(d.cfg.id, topic, by, nowS());
    if (this.started) this.follow(d.cfg.id);
    return true;
  }

  private follow(id: string) {
    const d = this.data.get(id);
    if (!d) return;
    const topic = this.topics[id];
    if (!topic) {
      d.channel = { ok: false, at: null, error: d.cfg.topicEnv ? `no channel yet: set ${d.cfg.topicEnv} on the hub, or it connects when a member's voice runner reports it` : "no channel: a project of the new hive has none" };
      return;
    }
    let stop = this.projectAbort.get(id);
    if (!stop) {
      stop = new AbortController();
      this.projectAbort.set(id, stop);
    }
    void followChannel(
      d.cfg.ntfyServer ?? "https://ntfy.sh",
      topic,
      {
        since: () => this.deps.db.lastId(id) ?? "12h",
        onMessage: (m) => {
          d.channel = { ok: true, at: nowS(), error: null };
          // a dual-published message already arrived over the machine channel: it is that one message, not two
          if (this.deps.db.takeTwin(id, m)) return;
          if (this.deps.db.addMessage(id, m)) {
            this.changed(id);
            for (const fn of this.channelListeners) fn(id, m);
          }
        },
        onStatus: (ok, error) => {
          d.channel = { ok, at: ok ? nowS() : d.channel.at, error };
          this.changed(id);
        },
      },
      AbortSignal.any([this.abort.signal, stop.signal]),
      this.deps.fetchImpl,
    );
  }

  stop() {
    this.abort.abort();
    for (const t of this.projectTimers.values()) clearInterval(t);
  }
}
