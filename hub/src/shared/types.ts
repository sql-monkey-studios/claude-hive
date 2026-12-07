// Shapes shared by the hub server and the web app.

export interface ChannelMessage {
  /** ntfy message id */
  id: string;
  /** epoch seconds */
  time: number;
  /** account handle that sent it */
  from: string;
  /** CLAIM RELEASE USAGE ASK ANSWER INFO FIRE HELLO TM */
  type: string;
  text: string;
  /** the sender's message id when the ntfy copy carried one (a "m-<id>" tag; the machine channel's dedupe key, issue #135) */
  mid?: string;
}

export interface Usage {
  fiveHour: number | null;
  fiveHourReset: string | null;
  weekly: number | null;
  weeklyReset: string | null;
  agents: number | null;
  /** epoch seconds the usage snapshot was taken */
  at: number | null;
  mode: "AT" | "MT" | null;
  /** hive-pace.sh state */
  pace: "AHEAD" | "ON_PACE" | "BEHIND" | "BURN" | "UNKNOWN" | null;
  /** UNKNOWN only: the beacon's why= token (missing, unreadable, no-data, stale-3h, stale-20m) */
  paceWhy: string | null;
  /** last closed 5h window: final 5h % and idle minutes with ready work */
  lastWindow: { used: number; idleMinutes: number } | null;
  /** the ticket-maker mode the machine runs (its beacon's tmaker=; an old "on" reads as full) */
  ticketMaker: TicketMakerMode | null;
  /** thr=1 on the beacon: the machine is self-throttled (issue #179); absent from an older hub */
  throttled?: boolean;
  /** the beacon's thr_why= (comma-joined reasons such as load=5.1/8cpu), not why= */
  throttleWhy?: string | null;
  /** drill=fail on the beacon: this machine's last weekly recovery drill failed (issue #181); absent or null otherwise */
  drill?: "fail" | null;
  /** tmcrash=<n> on the beacon: the machine's headless claude session ended n passes in a row in under 60 s (issue #215); absent or null otherwise */
  tmCrash?: number | null;
  /** repo_access=1|0 on the beacon (issue #242): false = the account cannot read the studio repo or push to a stacked repo, so it is not eligible for TM; null or absent = no fact (an old install) */
  repoAccess?: boolean | null;
  /** bo=<kind>@<since epoch>,... on the beacon: daemons whose supervisor is crash-loop backing off (issue #219); absent or empty otherwise */
  backoff?: { daemon: string; since: number }[];
  /** hive=<sha>[-modified] on the beacon: the claude-hive version the machine runs (its checkout's tools/agents/MANIFEST), modified when
   *  a tracked hive file is hand-edited; version null for hive=none or unknown (no usable MANIFEST). checkout=<owner/repo>: the game
   *  checkout it came from. Absent or null: the beacon carries no hive= (older code). */
  hive?: { version: string | null; modified: boolean; checkout: string | null } | null;
}

export interface AccountState {
  handle: string;
  displayName: string;
  role: "triagemaster" | "dev" | "reserve";
  /** epoch seconds of the last HELLO or USAGE, null when never heard */
  lastSeen: number | null;
  online: boolean;
  /** switched into the studio hive (studio/hive/accounts-active.conf); null when there is no studio repo */
  active: boolean | null;
  usage: Usage | null;
  /** the new hive (accounts/<login>.json): paused, so it starts nothing; absent from the old hive */
  paused?: boolean;
  /** the new hive: the most workers its machine runs at once; null = the hive default; absent from the old hive */
  maxWorkers?: number | null;
  /** the new hive: the machines it reports from; absent from the old hive */
  machines?: string[];
}

export type TicketState = "queued" | "working" | "in review" | "review passed" | "review blocked";

/** ticket priorities, most urgent first (#132). The old p1/p2/p3 labels still read as high/medium/low until every repo is migrated. */
export const PRIORITIES = ["critical", "high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];
const OLD_PRIORITY: Record<string, Priority> = { p1: "high", p2: "medium", p3: "low" };
/** the most urgent priority among a ticket's label names, or null when it has none */
export function priorityOf(labels: string[]): Priority | null {
  const found = labels.map((n) => (PRIORITIES as readonly string[]).includes(n) ? (n as Priority) : OLD_PRIORITY[n]).filter((p): p is Priority => !!p);
  return PRIORITIES.find((p) => found.includes(p)) ?? null;
}

export interface Ticket {
  number: number;
  title: string;
  url: string;
  priority: Priority | null;
  assignee: string | null;
  claimedBy: string | null;
  state: TicketState;
  pr: { number: number; url: string } | null;
  conflictRisk: boolean;
}

export interface ProjectState {
  id: string;
  name: string;
  repo: string;
  /** epoch seconds the state was computed */
  now: number;
  triagemaster: string | null;
  accounts: AccountState[];
  tickets: Ticket[];
  fires: ChannelMessage[];
  /** newest last; heartbeats (HELLO, USAGE) left out */
  stream: ChannelMessage[];
  /** open PRs, blocked first */
  prs: PullRequest[];
  /** PRs merged in the last 7 days, newest first */
  merges: Merge[];
  /** Discord reports waiting for a yes or no: open needs-triage issues with a source Discord message */
  suggestions: Suggestion[];
  /** plain tickets an epic depends on (the tree's gates) */
  gates: Gate[];
  /** the decisions issue's open items; null when hive.conf names no DECISIONS_ISSUE */
  decisions: OwnerDecisions | null;
  /** button presses still on their way (queued or sent) and those finished in the last 10 minutes, oldest first */
  controls: Control[];
  /** issues labelled epic, open and closed, in issue order: the roadmap map */
  epics: Epic[];
  /** hive: the new hive's config repo read (projects.json, accounts/), present when the site shows a new hive */
  sources: { github: SourceStatus; channel: SourceStatus; hive?: SourceStatus };
}

export interface SourceStatus {
  ok: boolean;
  /** epoch seconds of the last successful read */
  at: number | null;
  error: string | null;
}

export interface ProjectSummary {
  id: string;
  name: string;
  repo: string;
  /** paused in the hive's projects.json: the hive starts no new work there */
  paused?: boolean;
}

export interface Me {
  login: string;
  hiveName: string;
  studioName: string;
}

/** an account's ticket limits (studio/hive/account-limits.conf); null = the "*" line, the studio default for everyone */
export interface AccountLimits {
  /** stop taking tickets at this % of the 5-hour window used (FIVE_H_STOP_USED) */
  fiveHour: number | null;
  /** stop at this % of the weekly budget used (MIN_WEEKLY_REMAINING_FOR_TICKETS = 100 - weekly); ignored in the last 24h before the weekly reset */
  weekly: number | null;
  /** auto_file=1/0: this account's Claude may file tickets on its own (always after a dupe check); null = the game's default */
  autoFile: boolean | null;
  /** max_workers=1-6: the most workers this account's machine runs at once (the pace governor's ceiling); null/absent = the studio default */
  maxWorkers?: number | null;
}

/** the PUT .../limits body: maxWorkers left out keeps the current value, so older clients that send only fiveHour/weekly don't wipe it */
export type LimitsUpdate = Omit<AccountLimits, "autoFile" | "maxWorkers"> & { maxWorkers?: number | null };

/** an account with no line in the limits file */
/** a usage beacon older than this is stale: hive-beacon.sh's hourly resend gate plus 15 min (BEACON_STALE_SECS in hive-env.sh) */
export const BEACON_STALE_SEC = 3600 + 900;
export const NO_LIMITS: AccountLimits = { fiveHour: null, weekly: null, autoFile: null };

/** the limits file's line for everyone (an account's own line wins key by key) */
export const DEFAULT_LIMITS_KEY = "*";

/** the studio default until the limits file has a "*" line: stop tickets at 95% of the 5h window and 90% of the week, auto-file on */
export const STUDIO_DEFAULT_LIMITS: { fiveHour: number; weekly: number; autoFile: boolean; maxWorkers: number } = { fiveHour: 95, weekly: 90, autoFile: true, maxWorkers: 3 };
/** a max_workers value: an integer 1-6 */
export const isMaxWorkers = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 6;

/**
 * THE seam for "may this login change a studio control" (ticket-maker modes, studio settings, account limits and auto-file,
 * the triagemaster order, the project stack, the roster's active switches). For now there are no owner-only controls: every
 * studio member may change everything, a member being anyone on the hub's roster or allowed logins (case-insensitive), not
 * any GitHub user. To restrict a control to some members again, change this one function.
 */
export const isStudioOwner = (login: string, members: Iterable<string>): boolean => {
  const l = login.toLowerCase();
  for (const m of members) if (m.toLowerCase() === l) return true;
  return false;
};

/** studio-wide hive settings: studio/hive/settings.conf, edited from the hub; the scripts and the hub both read it */
export interface StudioSettings {
  /** reset_spend_hours: this close to an account's weekly reset its weekly stop is ignored, so the leftover gets used */
  resetSpendHours: number;
  /** offline_hours: a machine silent this long counts as offline (no triagemaster, no hand-backs) */
  offlineHours: number;
  /** ready_ticket_min: the triagemaster files and assigns more when someone has fewer ready tickets than this */
  readyTicketMin: number;
}
export const STUDIO_SETTINGS_DEFAULTS: StudioSettings = { resetSpendHours: 24, offlineHours: 6, readyTicketMin: 5 };

/**
 * a game's ticket-maker (studio hive/ticket-maker.conf, any studio member can change it). full: the triagemaster also files its own ideas and bug
 * hunts. suggestions: only what people report (public reports still need an approval) and owner/dev asks; reviewer-found bugs
 * go to the decisions tab and become tickets only once approved. off: the hive files nothing and works the existing tickets.
 */
export type TicketMakerMode = "full" | "suggestions" | "off";
export const TICKET_MAKER_MODES: readonly TicketMakerMode[] = ["full", "suggestions", "off"];
export const isTicketMakerMode = (v: unknown): v is TicketMakerMode => typeof v === "string" && (TICKET_MAKER_MODES as readonly string[]).includes(v);
/** each setting's file key and allowed range (integers) */
export const STUDIO_SETTINGS_SPEC: Record<keyof StudioSettings, { key: string; min: number; max: number }> = {
  resetSpendHours: { key: "reset_spend_hours", min: 0, max: 72 },
  offlineHours: { key: "offline_hours", min: 1, max: 48 },
  readyTicketMin: { key: "ready_ticket_min", min: 0, max: 50 },
};

/** the studio hive's shared config, from the studio repo */
export interface StudioState {
  /** owner/name of the studio repo, null when the hub config names none */
  repo: string | null;
  /** the logins that may change studio controls (today: every studio member); absent from an older hub */
  members?: string[];
  /** where the roster came from: the studio repo, or the union of the game repos' rosters until it exists */
  rosterFrom: "studio" | "projects";
  accounts: { handle: string; displayName: string; active: boolean; reserve: boolean; limits: AccountLimits }[];
  /** studio-wide hive settings (defaults filled in); the old hive's, unused while `hive` is set */
  settings: StudioSettings;
  /**
   * the new hive the site shows (#379): when set, every control on the page writes to its config repo (accounts in/out,
   * stops, order, ticket-maker, project priority, projects, release). Absent from an older hub.
   */
  hive?: { id: string; release: string; autoUpgrade: boolean; projects: { repo: string; name: string; paused: boolean }[] };
  /** each game's ticket-maker mode, in stack order ("full" when the file names none) */
  ticketMaker: { repo: string; name: string; mode: TicketMakerMode }[];
  /** who holds triagemaster in each game: the highest account that is in and viable (online, usage left) */
  triagemasters: { projectId: string; name: string; handle: string | null }[];
  /** project priority stack, top first */
  stack: { repo: string; projectId: string | null; name: string }[];
  /** hub actions (toggles, reorders), newest last */
  activity: ChannelMessage[];
  /** each game's progress, in stack order */
  progress: ProjectProgress[];
  /** epics in the studio repo */
  epics: Epic[];
  /** plain tickets a studio epic depends on */
  gates: Gate[];
  /** open issues in the studio repo: studio business tasks */
  issues: IssueRef[];
  /** markdown docs at the studio repo's root and in docs/ */
  docs: { path: string; url: string }[];
  source: SourceStatus;
}

// ---- the voice (docs/hub/voice-protocol.md) ----

export interface ChatMessage {
  id: string;
  /** epoch seconds */
  time: number;
  /** a member's GitHub login, or "hive" for the voice */
  author: string;
  text: string;
  /** the tab open when it was sent (project id or "studio"); for hive replies, the tab of the question */
  tab: string;
  /** user messages are always "done"; hive replies go queued -> answering -> done | error */
  status: "queued" | "answering" | "done" | "error";
  /** for hive replies: the user message it answers */
  replyTo: string | null;
  /** which member's machine answered (hive replies) */
  host: string | null;
  /** true when the scrubber removed a sensitive identifier */
  redacted: boolean;
  /** an image sent with the message; fetched through GET /api/chat/attachments/:id (members only) */
  attachment?: Attachment;
}

export type AttachmentType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** a stored chat attachment: `id` is the server-made file name stem, `name` the sender's file name (display only) */
export interface Attachment {
  id: string;
  name: string;
  type: AttachmentType;
  size: number;
  /** only in an ask's context (never stored): the hub link to open it, which needs a member's hub login (issue #249) */
  url?: string;
}

/** the attachment of the question an `ask` answers (issue #249): the voice cannot see the image, so `viewable` is false and it must say so, never guess */
export interface AskAttachment {
  name: string;
  type: AttachmentType;
  size: number;
  /** the member-only hub link; no token or signature in it */
  url: string;
  viewable: false;
}

export interface VoiceStatus {
  state: "awake" | "asleep";
  /** handle of the active host */
  host: string | null;
  /** handles of connected standby hosts */
  standby: string[];
  queued: number;
  /** tab (game id or "studio") -> the handle answering it; a tab missing here is asleep */
  speakers: Record<string, string>;
}

export interface ChatState {
  messages: ChatMessage[];
  voice: VoiceStatus;
}

/** what the triagemaster reports each tick (hive-tm-state.sh), as the chat voice sees it: context.tm (a game's tab) or context.tms (the studio tab) */
export interface TmContext {
  /** the account holding the triagemaster role (the hub's own reading); the account that reported when `reported` */
  holder: string;
  /**
   * false when the hub knows a triagemaster but holds no report from it (it never reported, or only another account did):
   * the record is then the hub's own view (holder, workers from the beacons) with empty ticket lists, never null (issue #250)
   */
  reported: boolean;
  /** when not reported: the account whose report the hub holds for the game instead, if any */
  otherReporter?: string | null;
  /** epoch seconds of the TM's last tick; the age is how old the whole record is; null when it has not reported */
  tickAt: number | null;
  tickAgeSec: number | null;
  /** the record is older than TM_STATE_STALE_SEC (or there is none): the TM may be down or paused */
  stale: boolean;
  ticketMaker: TicketMakerMode | null;
  nudgeMinutes: number | null;
  lastAction: { text: string; at: number | null; ageSec: number | null } | null;
  activity: { text: string; at: number | null; ageSec: number | null } | null;
  /** ready tickets nobody took: why, who they were offered to and when */
  unassigned: { number: number; title: string; reason: string; offeredTo: string | null; offeredAt: number | null; firstSeenAt: number | null }[];
  /** open PRs: who must act next and how long they have waited */
  reviewQueue: { pr: number; title: string; state: string; holder: string | null; ageSec: number }[];
  /** open ASKs to the TM */
  asks: { from: string; text: string; ageSec: number }[];
  /** the TM's recent assignment decisions with their reasons, oldest first */
  decisions: { at: number; ticket: number; to: string; reason: string }[];
  /** every account: the hub's own reading of its beacon (beaconAgeSec, beaconStale) plus what the TM knows (assigned, ready, reason) */
  workers: TmWorker[];
}

export interface TmWorker {
  handle: string;
  role: "triagemaster" | "dev" | "reserve";
  /** switched into the studio hive */
  active: boolean | null;
  weeklyUsed: number | null;
  fiveHourUsed: number | null;
  agents: number | null;
  /** seconds since the account's usage beacon was taken; null when none was ever heard */
  beaconAgeSec: number | null;
  /** no beacon, or older than BEACON_STALE_SEC: its numbers may be out of date */
  beaconStale: boolean;
  /** at its own 5-hour or weekly stop (from the TM) */
  atStop: boolean | null;
  assigned: number | null;
  ready: number | null;
  /** no agents running while it has ready tickets queued, and nothing explains it (in, fresh beacon, not at a stop): say so */
  idleWithWork: boolean;
  /** why it idles, in the TM's words */
  reason: string | null;
}

/** a TM record older than this is flagged stale (the beacon tick runs it about every 5 minutes) */
export const TM_STATE_STALE_SEC = 20 * 60;

/** one account's live session state in one project, from the beacons, the claims and the channel (issue #250) */
export interface SessionRow {
  handle: string;
  role: "triagemaster" | "dev" | "reserve";
  /** switched into the studio hive */
  active: boolean | null;
  /** a beacon or HELLO in the last hour */
  online: boolean;
  /** the account's voice runner is connected to the hub right now (null: not known) */
  runnerConnected: boolean | null;
  /** Claude Code sessions running on that account's machine (usage beacon agents=), null when no beacon */
  running: number | null;
  weeklyUsed: number | null;
  fiveHourUsed: number | null;
  lastSeenAgeSec: number | null;
  /** tickets this account holds (claimed or assigned and not done), with where each stands */
  working: { number: number; title: string; state: string; pr: number | null }[];
  /** its newest channel message other than a heartbeat: what it last did */
  lastAction: { type: string; text: string; ageSec: number } | null;
}

/** who answers this ask and why (issue #250): the triagemaster when it can, else a stand-in that says so */
export interface AnsweredBy {
  handle: string;
  /** the tab's triagemaster as the hub sees it (null: none, or the studio tab) */
  tm: string | null;
  /** true when the answering host is the triagemaster */
  isTm: boolean;
  /** why a stand-in answers: the TM's runner is not connected, or it is out of usage */
  standInReason: string | null;
}

export interface AskContext {
  hiveName: string;
  studioName: string;
  tab: string;
  project: ProjectState | null;
  /** the studio tab only: every game's state (each with its newest channel messages), for questions about the whole hive */
  projects?: ProjectState[];
  studio: StudioState;
  /** a game's tab: the triagemaster's last report for it; null when it has not reported yet */
  tm?: TmContext | null;
  /** the studio tab: the triagemaster's last report per project id (a game with a TM but no report gets the hub's own view, reported: false) */
  tms?: Record<string, TmContext>;
  /** every project's accounts: running sessions, what each works on, last action, role (all tabs) */
  sessions?: Record<string, SessionRow[]>;
  /** the host answering this ask and whether it is the triagemaster (set by the voice hub as it sends the ask) */
  answeredBy?: AnsweredBy;
  /** the hive's health light, studio-wide (all tabs): every red and amber reason, e.g. a machine down or on old hive code, no live
   *  triagemaster, a FIRE, a hive fix that failed */
  health?: { level: "green" | "amber" | "red"; reasons: { level: "amber" | "red"; key: string; text: string; scope?: string }[] };
  /** hive fixes from the last week (verify.ts): merged, then deploying to every machine, watching their live check, verified or failed */
  fixes?: { issue: number; pr: number; title: string; status: "deploying" | "watching" | "verified" | "failed"; liveKey: string | null; mergedAt: number; deployedAt: number | null; doneAt: number | null }[];
  /** the last triagemaster handovers with their cause (issue #272), newest first: the rule that picked the new holder (leased, eligible,
   *  soonest-free, ...) and why each account ranked above it was passed over */
  handovers?: { project: string; at: number; from: string | null; to: string | null; reason: string; skipped: { handle: string; why: string }[] }[];
  /** questions relayed to sessions that have no ANSWER yet (issue #272), newest first: who, since when, whether re-asked */
  relays?: { qid: string; project: string; handle: string; asker: string; text: string; since: number; nudged: boolean }[];
  /** the open tab's conversation, oldest first */
  history: ChatMessage[];
}

/** how long another member can override a decision's first answer, and how long a decision waits before the admin ping */
export const DECISION_WINDOW_S = 24 * 3600;

/** why the hive asks a human instead of deciding alone (template/docs/agents/hive.md, "Ask or decide") */
export type DecisionRule = "owner-call" | "review-bug" | "ticket-maker" | "contradiction" | "secret";
export const DECISION_RULES: Record<DecisionRule, string> = {
  "owner-call": "A product, design or priority call that only a human can make.",
  "review-bug": "A reviewer found a bug outside the PR's scope; a member approves filing it.",
  "ticket-maker": "Ticket-maker is in suggestions mode, so a member approves before a ticket is filed.",
  contradiction: "The change would replace or bypass something already settled; a member confirms.",
  secret: "It needs a credential, store submission or account the hive must never handle itself.",
};
export const DECISION_RULE_IDS = Object.keys(DECISION_RULES) as DecisionRule[];

/** one open item on a project's owner-decisions issue (the "## Open" checklist) */
export interface OwnerDecision {
  /** the item's bold label, or its first words: how an answer finds it again */
  key: string;
  label: string;
  /** the question: the rest of the line (markdown) without its Options/Recommended/Next/Rule tags */
  text: string;
  /** `Options: a; b` tag: the answers on offer (empty when untagged) */
  options: string[];
  /** `Recommended: x` tag */
  recommended: string | null;
  /** `Next: y` tag: what happens once it is answered */
  next: string | null;
  /** why the hive asks: the `Rule:` tag, else inferred from the label */
  rule: DecisionRule;
  /** answered in the hub (any member may override until firstAt + 24h, then it is final), waiting for the triagemaster to apply it and move it out of Open */
  answered: { by: string; at: number; firstAt: number; windowEndsAt: number; final: boolean; answer: string } | null;
}
/** a settled item under "## Decided" (a checked box) */
export interface DecidedItem {
  label: string;
  text: string;
  rule: DecisionRule;
}
export interface OwnerDecisions {
  issue: number;
  url: string;
  items: OwnerDecision[];
  /** the "## Decided" checked items, in issue order */
  decided: DecidedItem[];
}

/** the hub's buttons (docs/hub/voice-protocol.md, "Controls"): each runs one allowlisted hive-control.sh verb on a member's machine */
export type ControlAction = "ticketmaker";
export const CONTROL_VALUES: Record<ControlAction, readonly string[]> = { ticketmaker: ["on", "off"] };
export interface ControlState {
  ticketmaker: "on" | "off";
}
export interface Control {
  id: string;
  project: string;
  /** the account whose machine runs it */
  target: string;
  action: ControlAction;
  value: string;
  /** who pressed the button */
  by: string;
  /** queued: the machine is offline; sent: waiting for its answer */
  status: "queued" | "sent" | "done" | "failed" | "expired" | "replaced";
  error: string | null;
  /** epoch seconds */
  created: number;
  updated: number;
}

export type HostToHub =
  | { type: "hello"; handle: string; version: string }
  | { type: "topics"; topics: Record<string, string> }
  /** the triagemaster's state record (hive-tm-state.sh), sent by the runner of the account holding the role; the hub checks the sender holds it */
  | { type: "tm-state"; repo: string; state: unknown }
  /** hive-tm-tick.sh found this machine's TM loop healthy (issue #185); the hub stamps it with its own clock */
  | { type: "tick" }
  /**
   * the machine channel (issue #135): a hive-msg.sh send the runner picked up from hub-outbox/. The hub takes the sender from
   * the connection, never from the frame. `id` is unique per sender; a resend is acked again and stored once.
   */
  | { type: "msg"; id: string; repo: string; mtype: string; text: string }
  /** this machine's channel listener reads hub messages (hive-msg.sh listen is alive): beacons may go hub-only once everyone does */
  | { type: "cap"; repos: string[] }
  | { type: "control-result"; id: string; ok: boolean; state?: ControlState; error?: string }
  | { type: "delta"; id: string; text: string }
  | { type: "done"; id: string; text: string }
  | { type: "error"; id: string; error: string }
  /** the answer to a `summarize` (issue #178): text, or an error */
  | { type: "summary"; id: string; text?: string; error?: string };

export type HubToHost =
  | { type: "role"; active: boolean }
  /** every known runner's last connection, handle -> epoch seconds (now for a connected one); the runner writes it to peer-presence.txt for the scripts' hive_viable */
  /**
   * every ~30 s and at hello: the hub's clock, who is connected (seen), every account's newest tick (lowercased handle ->
   * epoch s, hub clock) and the hub's triagemaster verdict per repo (owner/name -> handle); the runner writes them to
   * peer-ticks.txt and hub-tm.txt (issue #185)
   */
  | { type: "presence"; at: number; seen: Record<string, number>; ticks?: Record<string, number>; tm?: Record<string, string | null> }
  /** `tm`: on a project tab, whether this host holds the project's triagemaster role (false: a stand-in answers); absent on the studio tab */
  | { type: "ask"; id: string; from: string; tab: string; text: string; attachment?: AskAttachment; context: AskContext; tm?: boolean }
  /** the machine channel (issue #135): another machine's message (or a replay of the last 2 h at hello) for the runner to file in hub-inbox.log */
  | { type: "msg"; id: string; repo: string; from: string; mtype: string; text: string; at: number; replay?: true }
  /**
   * the answer to a `msg`: ok false means refused (unknown repo, bad type, rate limit): the sender then falls back to ntfy.
   * `legacy` counts roster accounts that have not said their listener reads the channel; while it is above 0 a beacon also goes to ntfy.
   */
  | { type: "msg-ack"; id: string; ok: boolean; legacy?: number; error?: string }
  | { type: "control"; id: string; repo: string; action: ControlAction; value: string }
  /** one plain model run with no tools for the What's new headline (issue #178); answered with `summary` */
  | { type: "summarize"; id: string; prompt: string };

export interface PullRequest {
  number: number;
  title: string;
  url: string;
  author: string | null;
  state: "review blocked" | "review passed" | "awaiting review";
  draft: boolean;
  /** epoch s of its last change on GitHub (a label counts); absent from an older hub */
  updatedAt?: number | null;
  /** issues it says it closes */
  issues: number[];
}

export interface Merge {
  number: number;
  title: string;
  url: string;
  author: string | null;
  /** epoch seconds */
  mergedAt: number;
}

export interface IssueRef {
  number: number;
  title: string;
  url: string;
  labels: string[];
}

export interface Epic {
  number: number;
  /** without a leading "Epic:" */
  title: string;
  url: string;
  closed: boolean;
  /** sub-issues, from GitHub's sub-issue summary */
  total: number;
  completed: number;
  /** 0..100: closed = 100; otherwise completed / total, or 0 with no sub-issues */
  percent: number;
  /** the epic itself is a ticket in flight (working or in review) */
  active: boolean;
  /** issues this epic waits on (other epics or plain tickets), from "Depends on: #N" lines and GitHub's blocked-by links */
  deps: number[];
  /** open and some dependency is not done yet */
  locked: boolean;
}

export interface ProjectProgress {
  id: string;
  name: string;
  /** mean of the epics' percents, 0 when there are none */
  percent: number;
  epics: number;
  done: number;
  underway: number;
}

export interface Suggestion {
  number: number;
  /** the hive's ticket title: its reading of the report */
  title: string;
  url: string;
  /** who posted it on Discord, when the ticket names them */
  author: string | null;
  /** the Discord channel, without # */
  channel: string | null;
  /** the poster's words, quoted from the ticket (or its first paragraph) */
  quote: string;
  discordId: string;
  labels: string[];
}

export type Verdict = "approve" | "deny";

/** a plain ticket (not an epic) that an epic depends on */
export interface Gate {
  number: number;
  title: string;
  url: string;
  done: boolean;
}

/** one sub-issue in an epic's own ticket tree */
export interface EpicTicket {
  number: number;
  title: string;
  url: string;
  /** done = closed; active = being built or in review; ready = nothing it waits on is open; locked = waits on an open sibling */
  state: "done" | "active" | "ready" | "locked";
  /** sibling sub-issues it waits on */
  deps: number[];
  /** issues outside this epic it waits on */
  external: number[];
  assignee: string | null;
  priority: Priority | null;
}

export interface EpicDetail {
  number: number;
  title: string;
  url: string;
  tickets: EpicTicket[];
}

/** a release tag the hive can pin: v2.0.0, v2.0.0-rc.1 (the hub checks it again when it writes hive.json) */
export const RELEASE_RE = /^v\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/;
