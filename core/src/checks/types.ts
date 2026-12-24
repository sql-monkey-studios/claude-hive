// The health contract (spec section 8). A check is a pure function over the tick's facts. UNKNOWN means a fact it
// needs could not be read; it counts as FAIL everywhere (spec section 1.1).
import type { BootEntry, BootTarget } from "../boot.js";
import type { ConfigSync } from "../config/load.js";
import type { HiveConfig, MachineConfig } from "../shared/config.js";
import type { CheckoutState } from "../io/git.js";
import type { Result } from "../result.js";
import type { ChildRecord } from "../supervise.js";
import type { Live } from "../resolve.js";
import type { ProjectSnapshot } from "../tracker.js";
import type { SessionState } from "../session.js";
import type { UsageRead } from "../pace.js";
import type { SignIn } from "../usage.js";
import type { AccessFile } from "../access.js";
import type { UpgradeState } from "../release.js";

export type Status = "PASS" | "FAIL" | "UNKNOWN";

export interface CheckResult {
  id: string;
  /** "machine", "hive:<id>", "account:<login>", "project:<hive>:<repo>" */
  scope: string;
  status: Status;
  detail: string;
}

export const failing = (r: CheckResult) => r.status !== "PASS";

export interface ProjectFacts {
  repo: string;
  checkout: Result<CheckoutState>;
  labels: Result<string[]>;
  /** per serving account: can it push */
  push: Record<string, Result<boolean>>;
  /** open issues and PRs from the hive's tracker snapshot */
  tracker: Result<ProjectSnapshot>;
  /** why this machine's merger last skipped each open PR (PR number -> reason), from its state file; empty when it has not run here (P07, #560) */
  mergerSkips?: Record<string, string>;
  /** the default branch's tracked files, from the checkout's last fetch (P05) */
  files: Result<string[]>;
  /** the text of `.atlas/manifest.json` on the default branch; null when the branch has none (P04) */
  atlas: Result<string | null>;
}

export interface HiveFacts {
  id: string;
  accounts: string[];
  sync: ConfigSync | null;
  config: Result<HiveConfig>;
  /** per serving account: can it read the config repo (= is a member) */
  member: Record<string, Result<boolean>>;
  /** does the pinned release exist as a tag; null when the config could not be read */
  releaseTag: Result<boolean> | null;
  projects: ProjectFacts[];
  /** the hub's last word on this hive (current TM); null until the hub protocol (#326) delivers one */
  live: Live | null;
  /** per serving account: its session runner's last state */
  sessions: Record<string, SessionState>;
  /** the last access sync this machine wrote for the hive (only the TM's machine writes one; check P08) */
  access: Result<AccessFile>;
}

export interface Facts {
  now: number;
  machine: Result<MachineConfig>;
  /** the release this daemon runs, e.g. "v2.0.0", or "dev@<sha>" when run from a working checkout */
  release: string;
  bootTarget: BootTarget;
  boot: Result<BootEntry[]>;
  /** pids of running `cli.js daemon` processes */
  daemons: Result<number[]>;
  /** the pid in daemon.pid, if any */
  daemonPid: number | null;
  remnants: Result<string[]>;
  /** gh logins this machine is signed in to */
  ghLogins: Result<string[]>;
  /** per gh login (lower-cased): has its token the `workflow` scope; null when gh lists no scopes (#689, M04) */
  workflowScope: Record<string, boolean | null>;
  children: ChildRecord[];
  /** ids of recorded children whose process is alive right now */
  aliveChildren: string[];
  machineId: string | null;
  hives: HiveFacts[];
  /** how sleep is prevented, or why it is not (check M08, #375) */
  awake: Result<{ prevented: boolean; detail: string }>;
  /** per account on this machine: its usage snapshot (check A03) */
  usage: Record<string, UsageRead>;
  /** per account on this machine: when its Claude sign-in ends (check A07), and whether that is its long-lived token; endsAt null when the login records no end */
  signIn: Record<string, Result<SignIn>>;
  /** per account on this machine: the folder of its loadable Atlas plugin, null when there is none (check A08, #397) */
  atlas: Record<string, Result<string | null>>;
  /** per account on this machine: the version of the member plugin installed in its Claude Code, null when none (check A09, #527) */
  memberPlugin: Record<string, Result<string | null>>;
  /** the upgrade in progress or last tried here (cache/upgrade.json), null when none: M05 says why a machine is behind the pin (#531) */
  upgrade: UpgradeState | null;
  /** why the machine is throttled now (null when fine), or why that is not known (M07) */
  throttle: Result<string | null>;
}
