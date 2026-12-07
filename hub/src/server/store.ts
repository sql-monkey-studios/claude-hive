// Keeps each project's sources fresh (GitHub polled, the channel streamed into SQLite) and tells listeners when to re-read.
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import type { AccountLimits, ChannelMessage, Control, EpicDetail, OwnerDecisions, Gate, IssueRef, Merge, ProjectState, ProjectSummary, SourceStatus, StudioState, Suggestion, Usage, Verdict } from "../shared/types.js";
import { ACTIVITY_S } from "./state.js";
import { openFires, siteAccounts, siteLimits, siteReasons, siteSource, type SiteReader, type SiteSnapshot } from "./sitehive.js";
import { followChannel } from "./channel.js";
import type { HubConfig, ProjectConfig } from "./config.js";
import type { HubDb } from "./db.js";
import { GitHubError, type Account, type GhIssue, type GitHub } from "./github.js";
import { DECISION_WINDOW_S, DEFAULT_LIMITS_KEY, NO_LIMITS, STUDIO_DEFAULT_LIMITS, isStudioOwner, STUDIO_SETTINGS_DEFAULTS, STUDIO_SETTINGS_SPEC, type StudioSettings, type TicketMakerMode, isTicketMakerMode, type LimitsUpdate } from "../shared/types.js";
import { isSetting, parseActive, parseLimits, parseManifestVersion, parseSettings, parseStack, parseTicketMaker, parseUsage, renderActive, renderStack, setConfLines, setLimitsLine } from "./parse.js";
import { HUB_SENDER } from "./relay.js";
import { scrub } from "./scrub.js";
import { NO_EPISODE, nextEpisode, rollup, type Episode, type Health, type HealthFacts, type HealthReason } from "../shared/health.js";
import { tmHolder, tmSkips } from "../shared/tmliveness.js";
import { beaconIsStale, beaconSeen } from "../shared/pace.js";
import { decidedDecisions, deriveState, tmFacts, type StateInput, epicTickets, gateNumbers, issueRef, openDecisions, parseHiveConf, progressOf, suggestions, toEpics } from "./state.js";
import { DEFAULT_ACCOUNT } from "./hives/decisions.js";
import type { ConfigWriter, WriteResult } from "./hives/writes.js";

const ISSUES_EVERY_MS = 60_000;
/** GitHub's contents API may serve a file's old text for up to a minute after a commit: the hub's own write wins this long */
const WRITE_HOLD_MS = 2 * 60_000;
const ROSTER_EVERY_MS = 10 * 60_000;
/** db project key and change-event id for studio-wide state and hub actions */
export const STUDIO = "_studio";
const ACTIVE_PATH = "hive/accounts-active.conf";
const STACK_PATH = "hive/projects.conf";
const ACTIVE_HEADER = `# Accounts switched in (on) or out (off) of the studio hive. An account missing here is on.
# In: works on its own. Off: finishes or releases its claims, starts nothing new, and gets no work.
# Line order is the triagemaster queue: the highest account that is in holds the role. Edited from the hub app.
`;
const LIMITS_PATH = "hive/account-limits.conf";
const LIMITS_HEADER = `# Per-account ticket limits for the studio hive. Edited from the hub app.
# five_h: start no work at this % of the 5-hour window used. weekly: at this % of the weekly budget used, take no tickets,
# start no work and pass on the triagemaster role (ignored in the last reset_spend_hours before the account's weekly
# reset, settings.conf; 100% always stops). auto_file=1/0: this account's Claude may (or may not)
# file tickets on its own, always after a dupe check; set by any studio member.
# max_workers: the most workers this account's machine runs at once.
# The "*" line is the studio default for everyone; an account's own line wins key by key.
`;
/** the retired chat_switch_margin line, and any header comment naming it, are dropped when settings are saved */
const dropRetiredSettings = (t: string) => t.split(/\r?\n/).filter((l) => !/\bchat_switch_margin\b/.test(l)).join("\n");
const SETTINGS_PATH = "hive/settings.conf";
const TICKET_MAKER_PATH = "hive/ticket-maker.conf";
const TICKET_MAKER_HEADER = `# Each game's ticket-maker, set in the hub app (any studio member). A game not listed is full.
# full: the triagemaster also files its own ideas and bug hunts. suggestions: only what people report (public reports
# still need an approval) and owner/dev asks; reviewer-found bugs go to the decisions tab first and are filed once approved.
# off: the hive files nothing and works the existing tickets.
`;
const TICKET_MAKER_LABEL: Record<TicketMakerMode, string> = { full: "full", suggestions: "suggestions only", off: "off" };
const SETTINGS_HEADER = `# Studio-wide hive settings, read by every machine and the hub. Edited from the hub app (any studio member).
# reset_spend_hours: this close to an account's weekly reset its weekly stop is ignored, so the leftover gets used.
# offline_hours: a machine silent this long counts as offline.
# ready_ticket_min: the triagemaster files and assigns more when someone has fewer ready tickets than this.
`;
const STACK_HEADER = `# Project priority stack for the studio hive. Top line is highest priority.
# Workers pick tickets by priority first (critical/high/medium/low), then project rank. Edited from the hub app.
`;

interface StudioData {
  accounts: Account[];
  rosterAt: number;
  active: Map<string, boolean>;
  /** keyed by lowercased handle */
  limits: Map<string, AccountLimits>;
  settings: Partial<StudioSettings>;
  /** keyed by lowercased repo */
  ticketMaker: Map<string, TicketMakerMode>;
  stack: string[];
  issues: IssueRef[];
  docs: { path: string; url: string }[];
  epics: GhIssue[];
  epicLinks: Map<number, number[]>;
  gates: Gate[];
  source: SourceStatus;
}

export interface Decision {
  project: string;
  login: string;
  verdict: Verdict;
  reason: string | null;
  suggestion: Suggestion;
}

export { DECISION_WINDOW_S };

/** an open decision nobody has answered for DECISION_WINDOW_S: the hub pings every member in chat once */
export interface OverdueDecision {
  project: string;
  issue: number;
  url: string;
  label: string;
  members: string[];
}

/** an owner decision answered in the hub */
export interface OwnerAnswer {
  project: string;
  login: string;
  issue: number;
  url: string;
  label: string;
  text: string;
  answer: string;
  /** set when this answer replaced another member's within the window */
  overrides: { by: string; answer: string } | null;
  /** the same member changed their own answer */
  revises: { answer: string } | null;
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
  epicLinks: Map<number, number[]>;
  gates: Gate[];
  github: SourceStatus;
  channel: SourceStatus;
  rosterAt: number;
  /** hive.conf's DECISIONS_ISSUE and that issue's body */
  decisions: { issue: number; url: string; body: string } | null;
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
  /** for tests: the fetch the channel stream uses */
  fetchImpl?: typeof fetch;
  /** for tests: the clock, epoch seconds */
  now?: () => number;
  /**
   * the new hive the site shows (sitehive.ts): when set, accounts, the TM, FIREs, the activity feed and the health light
   * come from it instead of the old channel. The tabs follow its projects.json through syncProjects.
   */
  site?: SiteReader;
  /** writes to the site's hive's config repo (hives/writes.ts, #379); every studio control goes through it while `site` is set */
  siteWriter?: () => SiteWriter | null;
  /** read the site's hive again after a write, so the answer shows the change */
  siteRefresh?: () => Promise<void>;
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
  private timers: NodeJS.Timeout[] = [];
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
  /** studio files the hub committed: path -> the text and blob sha it wrote, and when (see WRITE_HOLD_MS) */
  private written = new Map<string, { text: string; sha: string; at: number }>();
  private studio: StudioData = { accounts: [], rosterAt: 0, active: new Map(), limits: new Map(), settings: {}, ticketMaker: new Map(), stack: [], issues: [], docs: [], epics: [], epicLinks: new Map(), gates: [], source: down() };

  constructor(private deps: StoreDeps) {
    this.events.setMaxListeners(0);
    deps.db.raw.exec(`CREATE TABLE IF NOT EXISTS owner_answers (
      project TEXT NOT NULL, key TEXT NOT NULL, answer TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (project, key));
    CREATE TABLE IF NOT EXISTS decision_clock (
      project TEXT NOT NULL, key TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL DEFAULT 0, pinged_at INTEGER,
      PRIMARY KEY (project, key));
    CREATE TABLE IF NOT EXISTS channel_topics (project TEXT PRIMARY KEY, topic TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tm_ticks (handle TEXT PRIMARY KEY, at INTEGER NOT NULL);`);
    for (const r of deps.db.raw.prepare("SELECT handle, at FROM tm_ticks").all() as { handle: string; at: number }[]) this.tmTicks.set(r.handle, r.at);
    deps.db.raw.exec(`CREATE TABLE IF NOT EXISTS tm_handovers (project TEXT NOT NULL, at INTEGER NOT NULL, from_h TEXT, to_h TEXT,
      reason TEXT NOT NULL, skipped TEXT NOT NULL);`);
    this.handoverLog = (deps.db.raw.prepare("SELECT project, at, from_h AS fromH, to_h AS toH, reason, skipped FROM tm_handovers ORDER BY at DESC LIMIT 50").all() as
      { project: string; at: number; fromH: string | null; toH: string | null; reason: string; skipped: string }[])
      .reverse().map((r) => ({ project: r.project, at: r.at, from: r.fromH, to: r.toH, reason: r.reason, skipped: JSON.parse(r.skipped) }));
    // when the first answer was given: the 24h override window runs from it (0 on rows from before: use "at")
    const cols = deps.db.raw.prepare("PRAGMA table_info(owner_answers)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "first_at")) deps.db.raw.exec("ALTER TABLE owner_answers ADD COLUMN first_at INTEGER NOT NULL DEFAULT 0");
    this.topics = { ...deps.topics };
    const saved = deps.db.raw.prepare("SELECT project, topic FROM channel_topics").all() as { project: string; topic: string }[];
    for (const r of saved) if (!this.topics[r.project]) this.topics[r.project] = r.topic;
    this.list = [...deps.config.projects];
    for (const cfg of deps.config.projects) this.data.set(cfg.id, this.blank(cfg));
  }

  private blank(cfg: ProjectConfig): ProjectData {
    return { cfg, accounts: [], issues: [], merges: [], epics: [], epicLinks: new Map(), gates: [], github: down(), channel: down(), rosterAt: 0, decisions: null, hiveVersion: null };
  }

  projects(): ProjectSummary[] {
    return this.list.map(({ id, name, repo, paused }) => ({ id, name, repo, ...(paused === undefined ? {} : { paused }) }));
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

  /** the one studio roster: the studio repo's accounts, or until it has any, the union of the game repos' rosters */
  roster(): { accounts: Account[]; from: "studio" | "projects" } {
    if (this.deps.config.studio && this.studio.accounts.length > 0) return { accounts: this.ordered(this.studio.accounts), from: "studio" };
    const byHandle = new Map<string, Account>();
    for (const d of this.data.values())
      for (const a of d.accounts) {
        const had = byHandle.get(a.handle);
        if (!had || a.rank < had.rank) byHandle.set(a.handle, a);
      }
    return {
      accounts: this.ordered([...byHandle.values()].sort((a, b) => a.rank - b.rank || a.handle.localeCompare(b.handle))),
      from: "projects",
    };
  }

  /** the triagemaster queue: accounts in the studio accounts file's line order, then the rest by rank */
  private ordered(accounts: Account[]): Account[] {
    const order = [...this.studio.active.keys()].map((h) => h.toLowerCase());
    const at = (a: Account) => {
      const i = order.indexOf(a.handle.toLowerCase());
      return i < 0 ? order.length : i;
    };
    return [...accounts].sort((a, b) => at(a) - at(b) || a.rank - b.rank || a.handle.localeCompare(b.handle));
  }

  /** who may log in: the studio roster plus anyone in a game repo's roster (during the move to one roster) */
  allowedHandles(): Set<string> {
    const s = new Set<string>();
    for (const a of this.studio.accounts) s.add(a.handle.toLowerCase());
    for (const d of this.data.values()) for (const a of d.accounts) s.add(a.handle.toLowerCase());
    return s;
  }

  private isActive(handle: string): boolean | null {
    return this.deps.config.studio ? (this.studio.active.get(handle) ?? true) : null;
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
    const { accounts, from } = this.roster();
    const now = nowS();
    const site = this.site();
    return {
      repo: this.deps.config.studio?.repo ?? null,
      members: this.members(),
      rosterFrom: from,
      // the site's hive: its accounts in succession order, in = not paused, with its stops
      accounts: site
        ? siteAccounts(site, accounts).map((a) => ({ handle: a.handle, displayName: a.displayName, active: !a.paused, reserve: a.role === "reserve", limits: siteLimits(site, a.handle) }))
        : accounts.map((a) => ({
            handle: a.handle,
            displayName: a.displayName,
            active: this.isActive(a.handle) ?? true,
            reserve: a.reserve,
            limits: this.limitsOf(a.handle),
          })),
      settings: this.settings(),
      ...(site && site.decisions
        ? {
            hive: {
              id: site.hive,
              release: site.decisions.release,
              autoUpgrade: site.decisions.autoUpgrade,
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
      issues: this.studio.issues,
      docs: this.studio.docs,
      epics: toEpics(this.studio.epics, new Set(), this.studio.epicLinks, this.studio.gates),
      gates: this.studio.gates,
      progress: this.stackRepos().flatMap((repo) => {
        const entry = [...this.data].find(([, d]) => d.cfg.repo.toLowerCase() === repo.toLowerCase());
        if (!entry) return [];
        const [id, d] = entry;
        return [progressOf(id, d.cfg.name, this.state(id)?.epics ?? toEpics(d.epics, new Set(), d.epicLinks, d.gates))];
      }),
      source: this.studio.source,
    };
  }

  /** the stack file's order, with configured projects it doesn't list appended in config order */
  private stackRepos(): string[] {
    // the site's hive: projects.json's order is the priority order
    if (this.site()) return this.list.map((p) => p.repo);
    const out = [...this.studio.stack];
    for (const p of this.list)
      if (!out.some((r) => r.toLowerCase() === p.repo.toLowerCase())) out.push(p.repo);
    return out;
  }

  /** the project's control presses (control.ts), set once the controls exist */
  controlsFor: (id: string) => Control[] = () => [];

  /** tell a project's listeners its state changed (a control press moved) */
  touch(id: string): void {
    this.changed(id);
  }

  state(id: string): ProjectState | null {
    const input = this.stateInput(id);
    return input ? deriveState(input) : null;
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
      active: new Map(roster.map((a) => [a.handle, this.isActive(a.handle) ?? true])),
      hasStudio: !!this.deps.config.studio,
      issues: d.issues,
      merges: d.merges,
      epics: d.epics,
      epicLinks: d.epicLinks,
      gates: d.gates,
      recent: recent.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id)),
      latest: this.latestFor(id),
      limits: (h) => this.limitsOf(h),
      settings: this.settings(),
      ticks: (h) => this.tmTicks.get(h.toLowerCase()) ?? null,
      // on the site's hive the old channel is not a source: the config repo read is
      sources: site ? { github: d.github, channel: { ok: true, at: null, error: null }, hive: siteSource(site) } : { github: d.github, channel: d.channel },
      controls: this.controlsFor(id),
      decisions: this.decisionsOf(id, d),
      ...(site
        ? {
            site: {
              accounts: siteAccounts(site, roster),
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
      .filter((a) => a.active !== false && a.role !== "reserve")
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
        tm: tmHolder(tmFacts(input.accounts, input.latest, now, input.hasStudio ? input.active : undefined, input.limits, input.settings, input.ticks)),
        fires: state.fires.map((f) => ({ id: f.id, time: f.time, from: f.from, text: f.text })),
        prs: state.prs.map((p) => ({ number: p.number, title: p.title, state: p.state, draft: p.draft, updatedAt: p.updatedAt ?? null })),
        stalls: this.stallsFor(id),
      })),
    });
  }

  /** health reasons computed outside the store (fix verification), set by index.ts */
  extraReasons: () => HealthReason[] = () => [];

  /** every machine with a fresh beacon, with the hive version and game checkout it reports (fix verification waits until all run a fix) */
  liveCheckouts(now = this.now()): { handle: string; game: string; version: string | null; modified: boolean }[] {
    const first = this.data.keys().next().value;
    // the old hive's beacons (hive= version and checkout): a new hive machine reports neither, so it is not tracked here
    const input = first === undefined ? null : this.stateInput(first, true);
    if (!input) return [];
    const games = this.games();
    return deriveState(input).accounts
      .filter((a) => a.active !== false && a.role !== "reserve" && a.usage && !beaconIsStale(beaconSeen(a.usage, a.lastSeen), now))
      .map((a) => {
        const h = a.usage!.hive;
        const g = games.find((x) => x.repo.toLowerCase() === h?.checkout?.toLowerCase());
        return { handle: a.handle, game: g?.name ?? h?.checkout ?? "?", version: h?.version ?? null, modified: h?.modified ?? false };
      });
  }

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

  /** the open items with any hub answer still waiting for the triagemaster to apply */
  private decisionsOf(id: string, d: ProjectData): OwnerDecisions | null {
    if (!d.decisions) return null;
    const rows = this.deps.db.raw.prepare("SELECT key, answer, by, at, first_at FROM owner_answers WHERE project = ?").all(id) as { key: string; answer: string; by: string; at: number; first_at: number }[];
    const answers = new Map(rows.map((r) => [r.key, r]));
    return {
      issue: d.decisions.issue,
      url: d.decisions.url,
      decided: decidedDecisions(d.decisions.body),
      items: openDecisions(d.decisions.body).map((o) => {
        const a = answers.get(o.key);
        return { ...o, answered: a ? this.answeredView(a) : null };
      }),
    };
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : nowS();
  }

  private overdueListeners: ((o: OverdueDecision) => void)[] = [];

  onDecisionOverdue(fn: (o: OverdueDecision) => void): void {
    this.overdueListeners.push(fn);
  }

  private answeredView(a: { by: string; at: number; first_at: number; answer: string }) {
    const firstAt = a.first_at || a.at;
    const windowEndsAt = firstAt + DECISION_WINDOW_S;
    return { by: a.by, at: a.at, firstAt, windowEndsAt, final: this.now() >= windowEndsAt, answer: a.answer };
  }

  private answerListeners: ((a: OwnerAnswer) => void)[] = [];

  onOwnerAnswer(fn: (a: OwnerAnswer) => void): void {
    this.answerListeners.push(fn);
  }

  /**
   * Any studio member answers an open item on the decisions issue (the isStudioOwner seam). The answer goes on the issue
   * as a comment; the triagemaster applies it and moves the item out of Open. The first answer stands, but another
   * member (or the same one) may replace it within DECISION_WINDOW_S of that first answer; the override is announced.
   * After the window the answer is final: further answers are refused (409) until the item leaves Open.
   */
  async answerDecision(login: string, id: string, key: string, answer: string): Promise<void> {
    this.requireMember(login, "answer decisions");
    const d = this.data.get(id);
    if (!d) throw new StudioError(404, `no project ${id}`);
    const dec = d.decisions;
    if (!dec) throw new StudioError(404, `${d.cfg.name} has no decisions issue`);
    const raw = this.deps.db.raw;
    const item = openDecisions(dec.body).find((o) => o.key === key);
    const text = scrub(answer.trim()).text.slice(0, 1000);
    if (!text) throw new StudioError(400, "the answer is empty");
    const now = this.now();
    // check and write in one synchronous transaction, before any await, so two answers cannot both think they are first.
    // The row outlives the item's stay in Open: the triagemaster applies an answer at once, and an override within the
    // window still lands (the TM re-applies it).
    type Prev = { answer: string; by: string; at: number; first_at: number };
    const decide = raw.transaction((): { prev: Prev | undefined; firstAt: number } => {
      const prev = raw.prepare("SELECT answer, by, at, first_at FROM owner_answers WHERE project = ? AND key = ?").get(id, key) as Prev | undefined;
      if (!item && !(prev && now - (prev.first_at || prev.at) < DECISION_WINDOW_S)) throw new StudioError(404, "that decision is no longer open");
      const firstAt = prev ? prev.first_at || prev.at : now;
      if (prev && now - firstAt >= DECISION_WINDOW_S) throw new StudioError(409, `${prev.by}'s answer has stood for over 24 hours and is final`);
      raw.prepare("INSERT OR REPLACE INTO owner_answers (project, key, answer, by, at, first_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, key, text, login, now, firstAt);
      return { prev, firstAt };
    });
    const { prev } = decide();
    const label = item?.label ?? key;
    const same = !!prev && prev.by.toLowerCase() === login.toLowerCase();
    const overrides = prev && !same ? { by: prev.by, answer: prev.answer } : null;
    const revises = prev && same ? { answer: prev.answer } : null;
    const note = overrides ? `\n\n_overrides @${prev!.by}'s earlier answer: ${prev!.answer}_` : revises ? `\n\n_revises their earlier answer: ${prev!.answer}_` : "";
    try {
      await this.deps.github.comment(d.cfg.repo, dec.issue, `**${label}**: ${text}\n\n— answered in the hive hub by @${login}${note}`);
    } catch (e) {
      // not recorded on the issue: put the row back as it was
      if (prev) raw.prepare("INSERT OR REPLACE INTO owner_answers (project, key, answer, by, at, first_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, key, prev.answer, prev.by, prev.at, prev.first_at);
      else raw.prepare("DELETE FROM owner_answers WHERE project = ? AND key = ?").run(id, key);
      throw e;
    }
    this.changed(id);
    for (const fn of this.answerListeners) fn({ project: id, login, issue: dec.issue, url: dec.url, label, text: item?.text ?? "", answer: text, overrides, revises });
  }

  /** the active, non-reserve members: who the 24h ping mentions */
  private pingMembers(): string[] {
    const { accounts } = this.roster();
    return accounts.filter((a) => !a.reserve && (this.isActive(a.handle) ?? true)).map((a) => a.handle);
  }

  /**
   * Stamps each open decision the first time the hub sees it, and fires onDecisionOverdue once (per decision, stamped)
   * for an unanswered one that has waited DECISION_WINDOW_S. Forgets stamps for items that left Open.
   */
  checkDecisionPings(id: string): void {
    const d = this.data.get(id);
    if (!d?.decisions) return;
    const raw = this.deps.db.raw;
    const now = this.now();
    const open = openDecisions(d.decisions.body);
    const seen = raw.prepare("INSERT INTO decision_clock (project, key, first_seen, last_seen) VALUES (?, ?, ?, ?) ON CONFLICT(project, key) DO UPDATE SET last_seen = excluded.last_seen");
    const get = raw.prepare("SELECT first_seen, pinged_at FROM decision_clock WHERE project = ? AND key = ?");
    const answered = raw.prepare("SELECT 1 FROM owner_answers WHERE project = ? AND key = ?");
    const stamp = raw.prepare("UPDATE decision_clock SET pinged_at = ? WHERE project = ? AND key = ?");
    // an item that left Open keeps its clock for a window, so one odd refresh does not restart it
    raw.prepare("DELETE FROM decision_clock WHERE project = ? AND last_seen < ?").run(id, now - DECISION_WINDOW_S);
    // the decisions issue has no per-item timestamp, so the wait starts when the hub first saw the item
    for (const o of open) {
      seen.run(id, o.key, now, now);
      const c = get.get(id, o.key) as { first_seen: number; pinged_at: number | null };
      if (c.pinged_at !== null || now - c.first_seen < DECISION_WINDOW_S || answered.get(id, o.key)) continue;
      try {
        for (const fn of this.overdueListeners) fn({ project: id, issue: d.decisions.issue, url: d.decisions.url, label: o.label, members: this.pingMembers() });
        stamp.run(now, id, o.key);
      } catch {
        /* the post failed: unstamped, so the next refresh retries */
      }
    }
  }

  /** reads hive.conf and the decisions issue; forgets hub answers whose item has left Open */
  private async readDecisions(id: string, d: ProjectData): Promise<void> {
    const conf = await this.deps.github.file(d.cfg.repo, "hive.conf").catch(() => undefined);
    if (conf === undefined) return; // keep what we had
    const { decisionsIssue } = parseHiveConf(conf?.text ?? "");
    if (!decisionsIssue) {
      d.decisions = null;
      return;
    }
    const issue = await this.deps.github.issue(d.cfg.repo, decisionsIssue).catch(() => undefined);
    if (issue === undefined) return;
    if (!issue || issue.state === "closed") {
      d.decisions = null;
      return;
    }
    d.decisions = { issue: decisionsIssue, url: issue.html_url, body: issue.body ?? "" };
    const open = new Set(openDecisions(d.decisions.body).map((o) => o.key));
    // an answer outlives its item's stay in Open until its override window has passed
    const del = this.deps.db.raw.prepare("DELETE FROM owner_answers WHERE project = ? AND key = ?");
    const now = this.now();
    for (const r of this.deps.db.raw.prepare("SELECT key, at, first_at FROM owner_answers WHERE project = ?").all(id) as { key: string; at: number; first_at: number }[])
      if (!open.has(r.key) && now - (r.first_at || r.at) >= DECISION_WINDOW_S) del.run(id, r.key);
    this.checkDecisionPings(id);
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
   * A member's yes or no on a Discord suggestion. Approve: label it approved and say so on the ticket (the triagemaster
   * then sets ready-for-agent, priority and assignee). Deny: close it as not planned, with the reason when one is given.
   */
  async decide(login: string, id: string, n: number, verdict: Verdict, reason: string | null): Promise<void> {
    const d = this.data.get(id);
    if (!d) throw new StudioError(404, `no project ${id}`);
    const issue = d.issues.find((i) => i.number === n);
    const s = issue ? suggestions([issue])[0] : undefined;
    if (!issue || !s) throw new StudioError(404, `#${n} is not a suggestion waiting for a decision`);
    const why = reason ? scrub(reason.trim()).text.slice(0, 500) : null;
    const gh = this.deps.github;
    if (verdict === "approve") {
      await gh.addLabel(d.cfg.repo, n, "approved", "0e8a16", "Approved by a dev (hub or Discord ✅)");
      await gh.comment(d.cfg.repo, n, `✅ Approved in the hive hub by ${login}.`);
      issue.labels = [...issue.labels, { name: "approved" }];
    } else {
      await gh.comment(d.cfg.repo, n, `Declined in the hive hub by ${login}.${why ? `\n\nReason: ${why}` : ""}`);
      await gh.closeNotPlanned(d.cfg.repo, n);
      d.issues = d.issues.filter((i) => i.number !== n);
    }
    this.changed(id);
    for (const fn of this.decisionListeners) fn({ project: id, login, verdict, reason: why, suggestion: s });
  }

  /** GitHub blocked-by links for epics that have any, and the state of the plain tickets epics depend on */
  private async readDeps(repo: string, into: { epics: GhIssue[]; epicLinks: Map<number, number[]>; gates: Gate[] }, openNums: number[]): Promise<void> {
    const gh = this.deps.github;
    const links = new Map<number, number[]>();
    for (const e of into.epics.filter((x) => (x.issue_dependencies_summary?.blocked_by ?? 0) > 0)) {
      links.set(e.number, await gh.blockedBy(repo, e.number).catch(() => into.epicLinks.get(e.number) ?? []));
    }
    into.epicLinks = links;
    const open = new Set(openNums);
    const gates: Gate[] = [];
    for (const n of gateNumbers(into.epics, links).slice(0, 30)) {
      const known = into.gates.find((g) => g.number === n);
      const i = await gh.issue(repo, n).catch(() => undefined);
      if (i) gates.push({ number: n, title: i.title, url: i.html_url, done: i.state === "closed" });
      else if (i === null) continue;
      else if (known) gates.push(known);
      else gates.push({ number: n, title: `#${n}`, url: `https://github.com/${repo}/issues/${n}`, done: !open.has(n) });
    }
    into.gates = gates;
  }

  private detailCache = new Map<string, { at: number; value: EpicDetail }>();

  /** an epic's own ticket tree (cached for a minute); id is a project id or "studio" */
  async epicDetail(id: string, n: number): Promise<EpicDetail | null> {
    const repo = id === STUDIO ? this.deps.config.studio?.repo : this.data.get(id)?.cfg.repo;
    if (!repo) return null;
    const epics = id === STUDIO ? this.studio.epics : this.data.get(id)!.epics;
    const epic = epics.find((e) => e.number === n);
    if (!epic) return null;
    const key = `${id}#${n}`;
    const hit = this.detailCache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    const gh = this.deps.github;
    const subs = (await gh.subIssues(repo, n)).filter((s) => !s.pull_request);
    const links = new Map<number, number[]>();
    for (const s of subs.filter((x) => (x.issue_dependencies_summary?.blocked_by ?? 0) > 0).slice(0, 40)) {
      links.set(s.number, await gh.blockedBy(repo, s.number).catch(() => []));
    }
    const flight = id === STUDIO ? [] : (this.state(id)?.tickets ?? []);
    const inFlight = new Set(flight.filter((t) => t.state !== "queued").map((t) => t.number));
    const value: EpicDetail = {
      number: n,
      title: epic.title.replace(/^\s*epic\s*[:\-]\s*/i, ""),
      url: epic.html_url,
      tickets: epicTickets(subs, inFlight, links),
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
    const studioRepo = this.deps.config.studio?.repo.toLowerCase();
    const project = studioRepo && want === studioRepo ? STUDIO : this.list.find((p) => p.repo.toLowerCase() === want)?.id;
    if (!project) return { ok: false, error: "unknown repo" };
    const msg: ChannelMessage = { id: `hv-${handle.toLowerCase()}-${id}`, time: nowS(), from: handle, type, text: clean };
    const legacy = this.legacyCount(handle, want);
    if (!this.deps.db.addMessage(project, msg)) return { ok: true, msg: null, project, legacy };
    this.changed(project);
    if (project !== STUDIO) for (const fn of this.channelListeners) fn(project, msg);
    return { ok: true, msg, project, legacy };
  }

  /** the repo (owner/name) a stored message's project belongs to */
  repoOf(project: string): string | null {
    return project === STUDIO ? (this.deps.config.studio?.repo ?? null) : (this.data.get(project)?.cfg.repo ?? null);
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
    // the studio repo (#290): machines run their hive from the studio checkout, and the hive has one triagemaster for the whole
    // studio, so the studio gets the same verdict as the games (the first project's that names one). Without it a studio-home
    // machine had no hub verdict and elected locally.
    const studio = this.deps.config.studio?.repo;
    if (studio && !(studio in out)) out[studio] = this.list.map((p) => out[p.repo]).find((v) => !!v) ?? null;
    return out;
  }

  /** the last TM handovers with their cause (issue #272), newest first; a project id narrows them */
  handovers(project?: string, n = 5): TmHandover[] {
    return this.handoverLog.filter((h) => !project || h.project === project).slice(-n).reverse();
  }

  private recordHandover(project: string, from: string | null, to: string | null): void {
    const input = this.stateInput(project);
    if (!input) return;
    const facts = tmFacts(input.accounts, input.latest, this.now(), input.hasStudio ? input.active : undefined, input.limits, input.settings, input.ticks);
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

  async refreshStudio(force = false): Promise<void> {
    const repo = this.deps.config.studio?.repo;
    if (!repo) {
      this.studio.source = { ok: false, at: null, error: "no studio repo in hub.config.json" };
      return;
    }
    const gh = this.deps.github;
    try {
      if (force || Date.now() - this.studio.rosterAt >= ROSTER_EVERY_MS) {
        this.studio.accounts = await gh.roster(repo, "accounts").catch((e) => {
          if (e instanceof GitHubError && e.status === 404) return [];
          throw e;
        });
        this.studio.docs = await gh.markdownDocs(repo);
        this.studio.epics = await gh.epics(repo).catch(() => this.studio.epics);
        await this.readDeps(repo, this.studio, this.studio.issues.map((i) => i.number));
        this.studio.rosterAt = Date.now();
      }
      this.studio.issues = (await gh.openIssues(repo)).filter((i) => !i.pull_request).map(issueRef);
      const [active, stack, limits, settings, tmaker] = await Promise.all(
        [ACTIVE_PATH, STACK_PATH, LIMITS_PATH, SETTINGS_PATH, TICKET_MAKER_PATH].map(async (p) => this.heldWrite(p) ?? (await gh.file(repo, p))),
      );
      this.studio.settings = parseSettings(settings?.text ?? "");
      this.studio.ticketMaker = parseTicketMaker(tmaker?.text ?? "");
      this.studio.active = parseActive(active?.text ?? "");
      this.studio.limits = parseLimits(limits?.text ?? "");
      this.studio.stack = parseStack(stack?.text ?? "");
      this.studio.source = { ok: true, at: nowS(), error: null };
    } catch (e) {
      this.studio.source = { ...this.studio.source, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    this.changedAll();
  }

  /**
   * the text the hub itself committed to a studio file in the last WRITE_HOLD_MS, else null. Read in place of GitHub so a
   * stale read right after the commit does not flash the old value back.
   */
  private heldWrite(path: string): { text: string; sha: string } | null {
    const w = this.written.get(path);
    if (!w) return null;
    if (Date.now() - w.at < WRITE_HOLD_MS) return w;
    this.written.delete(path);
    return null;
  }

  /** read-modify-commit a studio file, retrying once (from a fresh GitHub read) if someone committed in between */
  private async commitStudio(path: string, header: string, edit: (text: string) => string, message: string) {
    const repo = this.deps.config.studio?.repo;
    if (!repo) throw new StudioError(400, "no studio repo in hub.config.json");
    for (let attempt = 0; ; attempt++) {
      const f = (attempt === 0 ? this.heldWrite(path) : null) ?? (await this.deps.github.file(repo, path));
      try {
        const text = edit(f?.text ?? header);
        const sha = await this.deps.github.putFile(repo, path, text, f?.sha ?? null, message);
        this.written.set(path, { text, sha, at: Date.now() });
        return;
      } catch (e) {
        if (e instanceof GitHubError && e.status === 409 && attempt === 0) continue;
        throw new StudioError(502, e instanceof Error ? e.message : String(e));
      }
    }
  }

  private announce(login: string, text: string) {
    const m: ChannelMessage = { id: `hub-${Date.now()}-${randomBytes(3).toString("hex")}`, time: nowS(), from: login, type: "INFO", text };
    this.deps.db.addMessage(STUDIO, m);
  }

  /** switch an account into or out of the studio hive (any member may switch any account) */
  async setActive(login: string, handle: string, on: boolean): Promise<void> {
    this.requireMember(login, "switch accounts in or out");
    if (await this.siteWrite((w, hive) => w.updateAccount(hive, login, handle, { paused: !on }))) {
      this.announce(login, on ? `switched ${handle} back into the hive` : `switched ${handle} out of the hive`);
      return;
    }
    const a = this.roster().accounts.find((x) => x.handle.toLowerCase() === handle.toLowerCase());
    if (!a) throw new StudioError(400, `${handle} is not in the roster`);
    const verb = on ? "switched in" : "switched out";
    await this.commitStudio(ACTIVE_PATH, ACTIVE_HEADER, (t) => setConfLines(t, [[a.handle, on ? "on" : "off"]]), `hub: ${login} ${verb} ${a.handle}`);
    this.studio.active.set(a.handle, on);
    this.announce(login, on ? `switched ${a.handle} back into the hive` : `switched ${a.handle} out of the hive`);
    this.changedAll();
  }

  /** the limits in force for an account: its own line, then the "*" line, then STUDIO_DEFAULT_LIMITS, key by key */
  limitsOf(handle: string): AccountLimits {
    const own = this.studio.limits.get(handle.toLowerCase()) ?? NO_LIMITS;
    const all = this.studio.limits.get(DEFAULT_LIMITS_KEY) ?? NO_LIMITS;
    return {
      fiveHour: own.fiveHour ?? all.fiveHour ?? STUDIO_DEFAULT_LIMITS.fiveHour,
      weekly: own.weekly ?? all.weekly ?? STUDIO_DEFAULT_LIMITS.weekly,
      autoFile: own.autoFile ?? all.autoFile ?? STUDIO_DEFAULT_LIMITS.autoFile,
      maxWorkers: own.maxWorkers ?? all.maxWorkers ?? STUDIO_DEFAULT_LIMITS.maxWorkers,
    };
  }

  /**
   * set an account's ticket limits (null = the game's account conf). 5h/weekly: any studio member, on any account.
   * autoFile (left out = keep): likewise.
   */
  async setLimits(login: string, handle: string, update: LimitsUpdate): Promise<void> {
    const site = this.site();
    if (site && this.deps.siteWriter?.()) {
      this.requireMember(login, `set ${handle}'s usage stops`);
      const cur = site.decisions?.accounts[handle.toLowerCase()] ?? DEFAULT_ACCOUNT;
      // null = core's default: the key is dropped; other limits (reserve, …) are kept
      const limits: Record<string, number> = { ...cur.limits };
      const put = (k: string, v: number | null) => (v === null ? delete limits[k] : (limits[k] = v));
      put("fiveHourStop", update.fiveHour);
      put("weeklyStop", update.weekly);
      const change: Record<string, unknown> = { limits };
      if (update.maxWorkers !== undefined) change.maxWorkers = update.maxWorkers;
      await this.siteWrite((w, hive) => w.updateAccount(hive, login, handle, change));
      const v = (n: number | null | undefined) => (n === null || n === undefined ? "default" : String(n));
      this.announce(login, `set ${handle}'s usage stops: 5h=${v(update.fiveHour)} weekly=${v(update.weekly)}${update.maxWorkers !== undefined ? ` max_workers=${v(update.maxWorkers)}` : ""}`);
      return;
    }
    const a = this.roster().accounts.find((x) => x.handle.toLowerCase() === handle.toLowerCase());
    if (!a) throw new StudioError(400, `${handle} is not in the roster`);
    const current = this.limitsOf(a.handle);
    const all = this.limitsOf(DEFAULT_LIMITS_KEY);
    const limits: AccountLimits = {
      fiveHour: update.fiveHour ?? all.fiveHour,
      weekly: update.weekly ?? all.weekly,
      autoFile: update.autoFile === undefined ? current.autoFile : (update.autoFile ?? all.autoFile),
      maxWorkers: update.maxWorkers === undefined ? current.maxWorkers : (update.maxWorkers ?? all.maxWorkers),
    };
    const autoChanged = limits.autoFile !== current.autoFile;
    this.requireMember(login, `set ${a.handle}'s ticket limits`);
    const v = (n: number | null) => (n === null ? "default" : String(n));
    const summary = `5h=${v(limits.fiveHour)} weekly=${v(limits.weekly)} max_workers=${v(limits.maxWorkers ?? null)}${autoChanged ? ` auto_file=${limits.autoFile === null ? "default" : limits.autoFile ? 1 : 0}` : ""}`;
    // the "*" line goes in first if the file has none, so machines and the hub agree on the default
    const withDefault = (t: string) => (parseLimits(t).has(DEFAULT_LIMITS_KEY) ? t : setLimitsLine(t, DEFAULT_LIMITS_KEY, STUDIO_DEFAULT_LIMITS));
    await this.commitStudio(LIMITS_PATH, LIMITS_HEADER, (t) => setLimitsLine(withDefault(t), a.handle, limits), `hub: ${login} set ${a.handle} ticket limits ${summary}`);
    this.studio.limits.set(a.handle.toLowerCase(), { ...limits });
    this.announce(login, `set ${a.handle}'s ticket limits: ${summary}`);
    this.changedAll();
  }

  /** a game's ticket-maker mode: its line in hive/ticket-maker.conf, else full */
  ticketMakerOf(repo: string): TicketMakerMode {
    return this.studio.ticketMaker.get(repo.toLowerCase()) ?? "full";
  }

  /** set a game's ticket-maker mode (any studio member) */
  async setTicketMaker(login: string, repo: string, mode: unknown): Promise<void> {
    this.requireMember(login, "change the ticket-maker");
    if (this.site() && this.deps.siteWriter?.()) {
      if (!isTicketMakerMode(mode)) throw new StudioError(400, "mode must be full, suggestions or off");
      await this.siteWrite((w, hive) => w.updateProject(hive, login, repo, { ticketMaker: mode }));
      this.announce(login, `set the ${repo.split("/")[1] ?? repo} ticket-maker to ${TICKET_MAKER_LABEL[mode]}`);
      return;
    }
    const r = this.stackRepos().find((x) => x.toLowerCase() === String(repo).toLowerCase());
    if (!r) throw new StudioError(400, `${repo} is not a studio game`);
    if (!isTicketMakerMode(mode)) throw new StudioError(400, "mode must be full, suggestions or off");
    if (this.ticketMakerOf(r) === mode) return;
    const name = this.list.find((x) => x.repo.toLowerCase() === r.toLowerCase())?.name ?? r.split("/")[1];
    await this.commitStudio(TICKET_MAKER_PATH, TICKET_MAKER_HEADER, (t) => setConfLines(t, [[r, mode]]), `hub: ${login} set ${name} ticket-maker ${mode}`);
    this.studio.ticketMaker.set(r.toLowerCase(), mode);
    this.announce(login, `set the ${name} ticket-maker to ${TICKET_MAKER_LABEL[mode]}`);
    this.changedAll();
  }

  /** the studio settings in force: the file's values over STUDIO_SETTINGS_DEFAULTS */
  settings(): StudioSettings {
    return { ...STUDIO_SETTINGS_DEFAULTS, ...this.studio.settings };
  }

  /** change studio settings (any studio member); every key given must be in range. The file is written in full. */
  async setSettings(login: string, update: Partial<StudioSettings>): Promise<void> {
    this.requireMember(login, "change the studio settings");
    if (!Object.keys(update).length) throw new StudioError(400, "no settings given");
    // a page loaded before chatSwitchMargin was retired may still send it: ignore it
    const names = Object.keys(update).filter((n) => n !== "chatSwitchMargin") as (keyof StudioSettings)[];
    if (!names.length) return;
    for (const n of names) {
      if (!Object.hasOwn(STUDIO_SETTINGS_SPEC, n)) throw new StudioError(400, `unknown setting ${n}`);
      const { min, max } = STUDIO_SETTINGS_SPEC[n];
      if (!isSetting(n, update[n])) throw new StudioError(400, `${n} must be a whole number from ${min} to ${max}`);
    }
    const next = { ...this.settings(), ...Object.fromEntries(names.map((n) => [n, update[n]])) };
    const changed = names.filter((n) => next[n] !== this.settings()[n]);
    if (!changed.length) return;
    const all = (Object.keys(STUDIO_SETTINGS_SPEC) as (keyof StudioSettings)[]).map((n) => [STUDIO_SETTINGS_SPEC[n].key, String(next[n])] as [string, string]);
    const summary = changed.map((n) => `${STUDIO_SETTINGS_SPEC[n].key}=${next[n]}`).join(" ");
    await this.commitStudio(SETTINGS_PATH, SETTINGS_HEADER, (t) => setConfLines(dropRetiredSettings(t), all), `hub: ${login} set studio settings ${summary}`);
    this.studio.settings = next;
    this.announce(login, `set studio settings: ${summary}`);
    this.changedAll();
  }

  /** set the triagemaster queue; `handles` must be the current roster in a new order */
  async setOrder(login: string, handles: string[]): Promise<void> {
    this.requireMember(login, "change the triagemaster order");
    const site = this.site();
    if (site && this.deps.siteWriter?.()) {
      const current = this.studioState().accounts.map((a) => a.handle);
      const norm = (r: string[]) => r.map((x) => x.toLowerCase()).sort().join(" ");
      if (handles.length !== current.length || norm(handles) !== norm(current)) throw new StudioError(409, "the account list changed; reload and try again");
      // succession 1, 2, 3, … in the new order; an account already at its place is not rewritten
      for (const [i, h] of handles.entries())
        if ((site.decisions?.accounts[h.toLowerCase()] ?? DEFAULT_ACCOUNT).succession !== i + 1)
          await this.siteWrite((w, hive) => w.updateAccount(hive, login, h, { succession: i + 1 }), false);
      await this.deps.siteRefresh?.();
      this.announce(login, `set the triagemaster order: ${handles.join(" > ")}`);
      return;
    }
    const current = this.roster().accounts;
    const norm = (r: string[]) => r.map((x) => x.toLowerCase()).sort().join(" ");
    if (handles.length !== current.length || norm(handles) !== norm(current.map((a) => a.handle)))
      throw new StudioError(409, "the roster changed; reload and try again");
    const ordered = handles.map((h) => current.find((a) => a.handle.toLowerCase() === h.toLowerCase())!);
    const lines: [string, boolean][] = ordered.map((a) => [a.handle, this.isActive(a.handle) ?? true]);
    await this.commitStudio(ACTIVE_PATH, ACTIVE_HEADER, (t) => renderActive(t, lines), `hub: ${login} reordered the triagemaster queue`);
    this.studio.active = new Map(lines);
    this.announce(login, `set the triagemaster order: ${ordered.map((a) => a.displayName).join(" > ")}`);
    this.changedAll();
  }

  /**
   * one change to the site's hive's config repo (#379), committed as `login`; false when the site shows no new hive
   * (the old studio files are written instead). A refused change throws with its status; the site is read again after.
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

  /** the site's hive's settings (#379): {release?, autoUpgrade?} */
  async setHiveSettings(login: string, update: { release?: unknown; autoUpgrade?: unknown }): Promise<void> {
    this.requireMember(login, "change the hive's settings");
    const change: Record<string, unknown> = {};
    if (update.release !== undefined) change.release = update.release;
    if (update.autoUpgrade !== undefined) change.autoUpgrade = update.autoUpgrade;
    if (!Object.keys(change).length) throw new StudioError(400, "send release or autoUpgrade");
    if (!(await this.siteWrite((w, hive) => w.updateSettings(hive, login, change)))) throw new StudioError(404, "the site shows no hive");
    this.announce(login, `set ${Object.entries(change).map(([k, v]) => `${k}=${String(v)}`).join(" ")}`);
  }

  /** add a project to the site's hive, remove one, or pause or unpause one (#379) */
  async changeProject(login: string, action: "add" | "remove" | "pause", repo: unknown, paused?: unknown): Promise<void> {
    this.requireMember(login, "change the hive's projects");
    const done = await this.siteWrite((w, hive) =>
      action === "add" ? w.addProject(hive, login, repo) : action === "remove" ? w.removeProject(hive, login, repo) : w.updateProject(hive, login, repo, { paused }),
    );
    if (!done) throw new StudioError(404, "the site shows no hive");
    this.announce(login, action === "pause" ? `${paused ? "paused" : "unpaused"} ${String(repo)}` : `${action === "add" ? "added" : "removed"} project ${String(repo)}`);
  }

  /** set the project priority stack; `repos` must be the current stack in a new order */
  async setStack(login: string, repos: string[]): Promise<void> {
    this.requireMember(login, "change the project stack");
    if (await this.siteWrite((w, hive) => w.orderProjects(hive, login, repos))) {
      this.announce(login, `set the project priority: ${repos.map((r) => r.split("/")[1] ?? r).join(" > ")}`);
      return;
    }
    const current = this.stackRepos();
    const norm = (r: string[]) => r.map((x) => x.toLowerCase()).sort().join(" ");
    if (repos.length !== current.length || norm(repos) !== norm(current))
      throw new StudioError(409, "the project list changed; reload and try again");
    const ordered = repos.map((r) => current.find((c) => c.toLowerCase() === r.toLowerCase())!);
    await this.commitStudio(STACK_PATH, STACK_HEADER, (t) => renderStack(t, ordered), `hub: ${login} reordered the project stack`);
    this.studio.stack = ordered;
    const names = this.studioState().stack.map((s) => s.name);
    this.announce(login, `set the project priority: ${names.join(" > ")}`);
    this.changedAll();
  }

  async refreshGitHub(id: string, force = false): Promise<void> {
    const d = this.data.get(id);
    if (!d) return; // it left the hive's projects.json
    try {
      if (force || Date.now() - d.rosterAt >= ROSTER_EVERY_MS) {
        // a repo without its own roster (the hive's) is fine once there is a studio roster
        d.accounts = await this.deps.github.roster(d.cfg.repo).catch((e) => {
          if (e instanceof GitHubError && e.status === 404 && this.deps.config.studio) return [];
          throw e;
        });
        d.epics = await this.deps.github.epics(d.cfg.repo).catch(() => d.epics);
        await this.readDeps(d.cfg.repo, d, d.issues.map((i) => i.number));
        await this.readDecisions(id, d);
        d.hiveVersion = await this.deps.github.file(d.cfg.repo, "tools/agents/MANIFEST")
          .then((f) => (f ? parseManifestVersion(f.text) : null))
          .catch(() => d.hiveVersion);
        d.rosterAt = Date.now();
      }
      d.issues = await this.deps.github.openIssues(d.cfg.repo);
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

  /** the refresh button: re-read every project and the studio repo now. Calls within 10s of the last one share it. */
  refreshAll(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (Date.now() - this.refreshedAt < 10_000) return Promise.resolve();
    this.refreshing = Promise.all([...[...this.data.keys()].map((id) => this.refreshGitHub(id, true)), this.refreshStudio(true)])
      .then(() => undefined)
      .finally(() => {
        this.refreshedAt = Date.now();
        this.refreshing = null;
      });
    return this.refreshing;
  }

  /** first GitHub read for every project (so login works at once), then the pollers and channel streams */
  async start(): Promise<void> {
    await Promise.all([...[...this.data.keys()].map((id) => this.refreshGitHub(id, true)), this.refreshStudio(true)]);
    if (this.deps.config.studio) this.timers.push(setInterval(() => void this.refreshStudio(), ISSUES_EVERY_MS));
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
    for (const t of this.timers) clearInterval(t);
    for (const t of this.projectTimers.values()) clearInterval(t);
  }
}
