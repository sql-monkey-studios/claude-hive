// Where everything lives on a machine (spec section 3). The old system's ~/.claude/hive is never read or written
// here; it only appears in the remnant scan.
import { join } from "node:path";

/** "owner/name" -> "owner__name", the on-disk form of a repo slug */
export const slugDir = (repo: string) => repo.replace("/", "__");

export interface Paths {
  root: string;
  machineFile: string;
  releases: string;
  /** the link to the release this machine runs; the boot entry starts current/core/dist/cli.js */
  current: string;
  /** where a release tag is installed */
  release(tag: string): string;
  /** the upgrade in progress or last done (release.ts) */
  upgrade: string;
  cache: string;
  /** the long-lived token's store where the OS has no keychain (tokenstore.ts): Linux file, Windows DPAPI ciphertext */
  secrets: string;
  /** a login's long-lived token's dates (never the token itself) */
  tokenMeta(login: string): string;
  logs: string;
  daemonLog: string;
  daemonPid: string;
  children: string;
  status: string;
  /** the recovery drill's durable state (drill.ts) */
  drill: string;
  hive(hive: string): string;
  config(hive: string): string;
  configSync(hive: string): string;
  /** the hub's last `live` for a hive, as the daemon received it */
  live(hive: string): string;
  /** the agent channel (channel.ts, #383): what `hive msg send` wrote and the daemon has not sent yet, one file per message */
  channelOutbox: string;
  /** the hub's answer to each outbox message, for `hive msg send` to read */
  channelAcks: string;
  /** a hive's inbox on this machine: the channel messages the hub relayed, newest last */
  inbox(hive: string): string;
  /** the TM's last access sync for a hive (access.ts, check P08) */
  access(hive: string): string;
  project(hive: string, repo: string): string;
  work(hive: string, account: string, repo: string): string;
}

export function paths(home: string): Paths {
  const root = join(home, ".claude-hive");
  const hive = (h: string) => join(root, "hives", slugDir(h));
  return {
    root,
    machineFile: join(root, "machine.json"),
    releases: join(root, "releases"),
    current: join(root, "current"),
    release: (tag) => join(root, "releases", tag),
    upgrade: join(root, "cache", "upgrade.json"),
    cache: join(root, "cache"),
    secrets: join(root, "secrets"),
    tokenMeta: (login) => join(root, "cache", `token.${login.toLowerCase()}.json`),
    logs: join(root, "logs"),
    daemonLog: join(root, "logs", "daemon.log"),
    daemonPid: join(root, "daemon.pid"),
    children: join(root, "children.json"),
    status: join(root, "cache", "status.json"),
    drill: join(root, "cache", "drill.json"),
    hive,
    config: (h) => join(hive(h), "config"),
    configSync: (h) => join(root, "cache", `${slugDir(h)}.config-sync.json`),
    live: (h) => join(root, "cache", `${slugDir(h)}.live.json`),
    channelOutbox: join(root, "cache", "channel", "outbox"),
    channelAcks: join(root, "cache", "channel", "acks"),
    // hive names are case-insensitive (the hub matches them so), so the inbox file is keyed by the lower-cased name
    inbox: (h) => join(root, "cache", "channel", `${slugDir(h.toLowerCase())}.inbox.json`),
    access: (h) => join(root, "cache", `${slugDir(h)}.access.json`),
    project: (h, r) => join(hive(h), "projects", slugDir(r)),
    work: (h, a, r) => join(hive(h), "work", a, slugDir(r)),
  };
}
