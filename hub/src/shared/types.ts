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
  pace: "AHEAD" | "ON_PACE" | "BEHIND" | null;
  /** last closed 5h window: final 5h % and idle minutes with ready work */
  lastWindow: { used: number; idleMinutes: number } | null;
  ticketMaker: "on" | "off" | null;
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
}

export type TicketState = "queued" | "working" | "in review" | "review passed" | "review blocked";

export interface Ticket {
  number: number;
  title: string;
  url: string;
  priority: "p1" | "p2" | "p3" | null;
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
  sources: { github: SourceStatus; channel: SourceStatus };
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
}

export interface Me {
  login: string;
  hiveName: string;
  studioName: string;
}

/** the studio hive's shared config, from the studio repo */
export interface StudioState {
  /** owner/name of the studio repo, null when the hub config names none */
  repo: string | null;
  /** where the roster came from: the studio repo, or the union of the game repos' rosters until it exists */
  rosterFrom: "studio" | "projects";
  accounts: { handle: string; displayName: string; active: boolean }[];
  /** project priority stack, top first */
  stack: { repo: string; projectId: string | null; name: string }[];
  /** hub actions (toggles, reorders), newest last */
  activity: ChannelMessage[];
  source: SourceStatus;
}
