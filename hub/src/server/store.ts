// Keeps each project's sources fresh (GitHub polled, the channel streamed into SQLite) and tells listeners when to re-read.
import { EventEmitter } from "node:events";
import type { ProjectState, SourceStatus } from "../shared/types.js";
import { followChannel } from "./channel.js";
import type { HubConfig, ProjectConfig } from "./config.js";
import type { HubDb } from "./db.js";
import type { Account, GhIssue, GitHub } from "./github.js";
import { deriveState } from "./state.js";

const ISSUES_EVERY_MS = 60_000;
const ROSTER_EVERY_MS = 10 * 60_000;

interface ProjectData {
  cfg: ProjectConfig;
  accounts: Account[];
  issues: GhIssue[];
  github: SourceStatus;
  channel: SourceStatus;
  rosterAt: number;
}

const nowS = () => Math.floor(Date.now() / 1000);
const down = (): SourceStatus => ({ ok: false, at: null, error: "not read yet" });

export interface StoreDeps {
  config: HubConfig;
  db: HubDb;
  github: GitHub;
  /** project id -> ntfy topic; a project without one shows the channel as not configured */
  topics: Record<string, string | undefined>;
  /** for tests: the fetch the channel stream uses */
  fetchImpl?: typeof fetch;
}

export class HubStore {
  private data = new Map<string, ProjectData>();
  private events = new EventEmitter();
  private abort = new AbortController();
  private timers: NodeJS.Timeout[] = [];

  constructor(private deps: StoreDeps) {
    this.events.setMaxListeners(0);
    for (const cfg of deps.config.projects)
      this.data.set(cfg.id, { cfg, accounts: [], issues: [], github: down(), channel: down(), rosterAt: 0 });
  }

  projects() {
    return this.deps.config.projects.map(({ id, name, repo }) => ({ id, name, repo }));
  }

  /** every handle with an account conf in any project: who may log in */
  allowedHandles(): Set<string> {
    const s = new Set<string>();
    for (const d of this.data.values()) for (const a of d.accounts) s.add(a.handle.toLowerCase());
    return s;
  }

  state(id: string): ProjectState | null {
    const d = this.data.get(id);
    if (!d) return null;
    const now = nowS();
    return deriveState({
      id,
      name: d.cfg.name,
      repo: d.cfg.repo,
      now,
      accounts: d.accounts,
      issues: d.issues,
      recent: this.deps.db.messagesSince(id, now - 24 * 3600),
      latest: this.deps.db.latestPerSenderType(id),
      sources: { github: d.github, channel: d.channel },
    });
  }

  onChange(id: string, fn: () => void): () => void {
    this.events.on(id, fn);
    return () => this.events.off(id, fn);
  }

  private changed(id: string) {
    this.events.emit(id);
  }

  async refreshGitHub(id: string, force = false): Promise<void> {
    const d = this.data.get(id)!;
    try {
      if (force || Date.now() - d.rosterAt >= ROSTER_EVERY_MS) {
        d.accounts = await this.deps.github.roster(d.cfg.repo);
        d.rosterAt = Date.now();
      }
      d.issues = await this.deps.github.openIssues(d.cfg.repo);
      d.github = { ok: true, at: nowS(), error: null };
    } catch (e) {
      d.github = { ...d.github, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    this.changed(id);
  }

  /** first GitHub read for every project (so login works at once), then the pollers and channel streams */
  async start(): Promise<void> {
    await Promise.all([...this.data.keys()].map((id) => this.refreshGitHub(id, true)));
    for (const [id, d] of this.data) {
      this.timers.push(setInterval(() => void this.refreshGitHub(id), ISSUES_EVERY_MS));
      const topic = this.deps.topics[id];
      if (!topic) {
        d.channel = { ok: false, at: null, error: `${d.cfg.topicEnv} is not set` };
        continue;
      }
      void followChannel(
        d.cfg.ntfyServer ?? "https://ntfy.sh",
        topic,
        {
          since: () => this.deps.db.lastId(id) ?? "12h",
          onMessage: (m) => {
            d.channel = { ok: true, at: nowS(), error: null };
            if (this.deps.db.addMessage(id, m)) this.changed(id);
          },
          onStatus: (ok, error) => {
            d.channel = { ok, at: ok ? nowS() : d.channel.at, error };
            this.changed(id);
          },
        },
        this.abort.signal,
        this.deps.fetchImpl,
      );
    }
  }

  stop() {
    this.abort.abort();
    for (const t of this.timers) clearInterval(t);
  }
}
