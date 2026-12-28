// Entry point: load config and secrets, start the store, serve the API and the built web app.
import { serve } from "@hono/node-server";
import type { Server } from "node:http";
import { serveStatic } from "@hono/node-server/serve-static";
import { existsSync, readFileSync } from "node:fs";
import { createApp } from "./app.js";
import { WhatsNew, anthropicSummarizer, voiceSummarizer } from "./whatsnew.js";
import { loadConfig, loadEnv, siteHive } from "./config.js";
import { HubDb } from "./db.js";
import { GitHub } from "./github.js";
import { DiscordIntake, IntakeLedger, discordRest } from "./discord.js";
import { Feedback } from "./feedback.js";
import { askContext } from "./chat.js";
import { HubStore, isHiveRepo } from "./store.js";
import { decisionNote, Relay } from "./relay.js";
import { VoiceHub, type VoiceOptions } from "./voice.js";
import { isoToEpoch } from "./parse.js";
import { Followups } from "./followups.js";
import { STUDIO_SETTINGS_SPEC, isStudioOwner, type Attachment } from "../shared/types.js";
import { CallNotes } from "./calls.js";
import { CallGame } from "./call-game.js";
import { CallAsk } from "./call-ask.js";
import { CallScreen } from "./call-screen.js";
import { CallerAuth } from "./hives/caller.js";
import { attachmentLink } from "./attachments.js";
import { TmStore } from "./tmstate.js";
import { FixVerifier } from "./verify.js";
import { ClosureWatcher } from "./verifying.js";
import { QuietClock } from "./quietclock.js";
import { HiveGitHub, Membership } from "./hives/github.js";
import { Decisions, readDecisions } from "./hives/decisions.js";
import { LiveStore } from "./hives/live-store.js";
import { studioActivity } from "./hives/activity.js";
import { HiveProtocol, ntfyDeliver, STALE_MS } from "./hives/protocol.js";
import { CHAT_MACHINES_MAX, chatMachines } from "./hives/machine-activity.js";
import { ConfigWriter } from "./hives/writes.js";
import { FLUSH_EVERY_MS, Recorder } from "./settled.js";
import { SettledSite } from "./settled-site.js";
import { TeamMemory } from "./memory.js";
import { AUTO_UPGRADE_MS, RELEASE_REPO, autoUpgradeTick } from "./hives/autoupgrade.js";
import { SiteHive, siteAccounts, siteProjects } from "./sitehive.js";
import { DailyDigest } from "./digest.js";
import { entryOf } from "../shared/build.js";
import { ttlMemo } from "./memo.js";

const config = loadConfig();
const env = loadEnv();
const db = new HubDb(env.dbPath);
const topics = Object.fromEntries(config.projects.map((p) => [p.id, process.env[p.topicEnv]]));
const github = new GitHub(env.githubToken);
let relay: Relay | null = null;
/** the member-only link a ticket or relay carries for a chat attachment (issue #249): the hub's address plus the login-gated route */
const attachmentUrl = (a: Attachment) => attachmentLink(env.baseUrl, a.id);
const tmStore = new TmStore(db.raw);
// the multi-hive routes and machine protocol (issue #326): only for the hives hub.config.json lists
const hiveGitHub = new HiveGitHub(env.githubToken);
const hiveMembership = new Membership(hiveGitHub);
const hiveDecisions = new Decisions((h) => readDecisions(hiveGitHub, h));
// the new hive's live state (machine reports, checks): read by the machine protocol and by fix verification (verify.ts)
const liveStore = new LiveStore(db.raw);
const hiveProtocol: HiveProtocol | null = config.hives?.length
  ? new HiveProtocol({
      hives: config.hives,
      store: liveStore,
      membership: hiveMembership,
      decisions: hiveDecisions,
      deliver: ntfyDeliver(),
      // a new TM also takes the chat's tabs at once (#376)
      changed: () => {
        void voice.pushLive();
        voice.rerank();
      },
      log: (line) => console.log(`hub: ${line}`),
      activity: studioActivity(db),
      // the agent channel's messages (#383) show in the site's activity feed
      channelEvent: (h, e) => site?.note(h, e.kind, e.from, e.text, e.at),
      // what the machines are doing (#423) reaches the site's account rows at once
      activityChanged: () => store.siteChanged(),
    })
  : null;
// writes to a hive's config repo (#327), committed as the signed-in member; a failed write is a FIRE
// the hive the site at / shows: its projects.json gives the tabs, its machines the live account data
const siteName = hiveProtocol ? siteHive(config) : null;
const site = hiveProtocol && siteName ? new SiteHive({ hive: siteName, view: (h) => hiveProtocol.view(h), recentFires: (h, since) => liveStore.recentFires(h, since), decisions: hiveDecisions, db: db.raw }) : null;
// store and voice reference each other; the explicit types break the inference cycle
// the Discord bug-channel intake (issue #377): off without DISCORD_BOT_TOKEN and DISCORD_GUILD_ID, and the site says so
const discord = new DiscordIntake({
  api: env.discordToken ? discordRest(env.discordToken) : null,
  guildId: env.discordGuildId,
  projects: config.projects,
  ledger: new IntakeLedger(db.raw),
  github,
  log: (line) => console.log(`hub: ${line}`),
});
// tester feedback (match3#204): the same bot, server and ledger; the projects are the site's tabs, read when a report arrives
const feedback = new Feedback({
  api: env.discordToken ? discordRest(env.discordToken) : null,
  guildId: env.discordGuildId,
  projects: () => store.projects(),
  ledger: new IntakeLedger(db.raw),
  github,
  log: (line) => console.log(`hub: ${line}`),
});
feedback.resume(); // reports posted before a restart whose issues are still to be filed
// the settled decisions log as the site reads it (#565 TD10): built below with the recorder, read by the Decisions panel's prior-decision guard
let settledSite: SettledSite | undefined;
const store: HubStore = new HubStore({
  config, db, github, topics, intake: discord, hubLogin: () => hiveGitHub.login(), machineActivity: (hive) => liveStore.activityRows(hive),
  ...(site ? { site, siteWriter: () => hiveWriter, siteRefresh: () => readSite() } : {}),
  settled: () => settledSite?.peek() ?? [],
});
setInterval(() => void discord.tick(), 60_000).unref();
void discord.tick();
/** read the site's hive again: the tabs follow its projects.json, and every dashboard re-reads */
const readSite = async () => {
  if (!site) return;
  const s = await site.refresh();
  store.syncProjects(siteProjects(config, s.decisions));
  store.siteChanged();
};
const readSiteLogged = () => readSite().catch((e: unknown) => console.log(`hub: site: reading ${siteName} failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
const hiveWriter: ConfigWriter | null = hiveProtocol
  ? new ConfigWriter({
      gh: hiveGitHub,
      membership: hiveMembership,
      failed: (h, path, login, error) => hiveProtocol.writeFailed(h, path, login, error),
      succeeded: (h, path) => hiveProtocol.writeSucceeded(h, path),
      written: (h) => {
        hiveDecisions.invalidate(h);
        hiveProtocol
          .tick()
          .then(() => voice.pushLive())
          .then(readSite)
          .catch((e: unknown) => console.log(`hub: hives: after a write to ${h}: ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
      },
    })
  : null;
// the voice host re-picks every tab's speaker on each machine report: these reads are memoized so a pick never recomputes the
// whole studio state or the usage table (that kept the hub's one CPU busy until Fly's health check failed)
const PICK_MEMO_MS = 10_000;
const pickTriagemasters = ttlMemo(() => store.studioState().triagemasters, PICK_MEMO_MS);
const pickUsage = ttlMemo(() => store.latestUsage(), PICK_MEMO_MS);
const voice: VoiceHub = new VoiceHub({
  ...(hiveProtocol
    ? {
        machines: {
          admit: (l: string) => hiveProtocol.admit(l),
          handle: (l, m, id) => hiveProtocol.handle(l, m, id),
          live: (l, id) => hiveProtocol.liveFor(l, id),
          channel: (l, m) => hiveProtocol.channel(l, m),
          memberOf: (h, l) => hiveProtocol.memberOf(h, l),
        } satisfies NonNullable<VoiceOptions["machines"]>,
      }
    : {}),
  chat: db.chat,
  token: env.voiceToken,
  verifyGitHub: (t) => GitHub.loginOf(t),
  members: () => store.allowedHandles(),
  onTopics: (handle, topics) => {
    for (const [repo, topic] of Object.entries(topics))
      if (store.offerTopic(repo, topic, handle)) console.log(`hub: ${repo} channel connected (topic from ${handle}'s machine)`);
  },
  // the triagemaster's state record (issues #149, #250): kept from any studio member that reports as itself, per game and
  // account. It used to be dropped, silently, unless the hub's own reading of the role named the reporter at that instant
  // (a reading that can differ from the machine's, or be unset after a restart), which left context.tm null for good.
  // context.tm serves the report of whoever the hub calls the TM; a mismatch is logged, never silent.
  onTmState: (handle, msg) => {
    const p = store.projectConfigs().find((x) => x.repo.toLowerCase() === msg.repo.toLowerCase());
    if (!p) return console.log(`hub: tm-state from ${handle} for ${msg.repo}: no such project, dropped`);
    if (!store.allowedHandles().has(handle.toLowerCase())) return console.log(`hub: tm-state from ${handle} for ${p.id}: not a member, dropped`);
    const holder = (msg.state as { holder?: unknown } | null)?.holder;
    if (typeof holder !== "string" || holder.toLowerCase() !== handle.toLowerCase()) return console.log(`hub: tm-state from ${handle} for ${p.id}: holder ${String(holder)} is not the sender, dropped`);
    const tm = store.triagemaster(p.id);
    if (tm?.toLowerCase() !== handle.toLowerCase()) console.log(`hub: tm-state from ${handle} for ${p.id} kept, but the hub's triagemaster is ${tm ?? "nobody"}`);
    if (tmStore.put(p.id, msg.state)) store.touch(p.id);
  },
  // the TM liveness tick (issue #185): stored with the hub's clock; the presence frame relays all of them and the verdicts
  onTick: (handle) => {
    if (store.allowedHandles().has(handle.toLowerCase())) store.tick(handle);
  },
  // the machine channel (issue #135)
  onMachine: (handle, msg) => {
    const r = store.machineMessage(handle, msg.repo, msg.id, msg.mtype, msg.text);
    if (!r.ok) return r;
    return { ok: true, legacy: r.legacy, deliver: r.msg ? { id: r.msg.id, repo: msg.repo, from: r.msg.from, mtype: r.msg.type, text: r.msg.text, at: r.msg.time } : null };
  },
  onCapable: (handle, repos) => store.capable(handle, repos),
  replay: (handle) => store.recentMachine(handle).map((m) => ({ type: "msg" as const, ...m })),
  ticks: () => store.ticks(),
  verdicts: () => store.verdicts(),
  weekly: () => new Map([...pickUsage()].map(([handle, u]) => [handle, u.weekly])),
  tabs: () => ["studio", ...store.projects().map((p) => p.id)],
  preferred: (tab) => {
    // a game's tab: its triagemaster. The studio: the triagemasters, the one holding the most games first (ties: the first game's)
    const tms = pickTriagemasters();
    if (tab !== "studio") {
      const h = tms.find((t) => t.projectId === tab)?.handle;
      return h ? [h.toLowerCase()] : [];
    }
    const count = new Map<string, number>();
    for (const t of tms) if (t.handle) count.set(t.handle.toLowerCase(), (count.get(t.handle.toLowerCase()) ?? 0) + 1);
    return [...count].sort((a, b) => b[1] - a[1]).map(([h]) => h);
  },
  spent: () => {
    const now = Math.floor(Date.now() / 1000);
    const out = (pct: number | null, reset: string | null) => pct !== null && pct >= 100 && (isoToEpoch(reset ?? undefined) ?? Infinity) > now;
    return new Set([...pickUsage()].filter(([, u]) => out(u.fiveHour, u.fiveHourReset) || out(u.weekly, u.weeklyReset)).map(([h]) => h));
  },
  context: (tab, replyId) => chatContext(tab, replyId),
  // the chat is answered on the site hive's TM machine (#376), which gets everything the hub knows
  ...(hiveProtocol && siteName
    ? {
        chatTm: () => {
          const tm = hiveProtocol.tm(siteName);
          return tm ? { hive: siteName, login: tm.login, machineId: tm.machineId } : null;
        },
        machineContext: (tab: string, replyId: string) => machineContext(tab, replyId),
      }
    : {}),
  attachmentUrl,
  log: (line) => console.log(`hub: ${line}`),
  onDone: (reply, asker) => {
    // `@follow` lines first (followups.ts: the speaker starting a follow-up from a plain-language ask), then `@relay` lines
    const who = (reply.replyTo && db.chat.get(reply.replyTo)?.author) || null;
    const f = followups.fromReply(reply, who);
    f.done.catch((e: unknown) => console.log(`hub: follow-up from the voice failed: ${e instanceof Error ? e.message : String(e)}`));
    return relay?.handleReply({ ...reply, text: f.text }, asker) ?? f.text;
  },
});
/** what a chat ask carries (chat.ts askContext): the open tab's state, the studio, the tab's history */
const chatContext = (tab: string, replyId: string) =>
    askContext(
      config,
      {
        state: (id) => store.state(id),
        studioState: () => store.studioState(),
        projectIds: () => store.projects().map((p) => p.id),
        tm: (id) => tmStore.context(id, store.state(id)?.accounts ?? [], store.triagemaster(id)),
        runnerConnected: (handle) => voice.connected(handle),
        health: () => {
          const h = store.healthFor("studio");
          return h ? { level: h.level, reasons: h.reasons } : null;
        },
        relays: () => relay?.open() ?? [],
        handovers: () => store.handovers(undefined, 5),
        fixes: () => verifier.recent().map(({ issue, pr, title, status, liveKey, mergedAt, deployedAt, doneAt }) => ({ issue, pr, title, status, liveKey, mergedAt, deployedAt, doneAt })),
      },
      db.chat,
      tab,
      replyId,
      attachmentUrl,
    );
/** the hive's activity feed a chat ask to the TM's machine carries: its last day, newest kept */
const ACTIVITY_S = 24 * 3600;
const ACTIVITY_MAX = 200;
/**
 * what a chat ask to the TM's machine carries (#376): the chat context plus the hub's live view of the site's hive
 * (machines, accounts and their usage, the TM, failing checks, FIREs), its config as the hub read it (without the ntfy
 * topic, a secret) and the activity feed. The machine reads the checkouts, config clone and GitHub itself.
 */
const machineContext = (tab: string, replyId: string): Record<string, unknown> => {
  const snap = site?.snapshot() ?? null;
  const d = snap?.decisions ?? null;
  const nowS = Math.floor(Date.now() / 1000);
  return {
    ...(chatContext(tab, replyId) as unknown as Record<string, unknown>),
    hive: snap
      ? {
          id: snap.hive,
          readAt: new Date(snap.at).toISOString(),
          view: snap.view,
          config: d ? { name: d.name, release: d.release, autoUpgrade: d.autoUpgrade, projects: d.projects, accounts: d.accounts } : null,
          configError: snap.error,
        }
      : null,
    activity: site ? site.events(nowS - ACTIVITY_S).slice(-ACTIVITY_MAX) : [],
    // every machine of the site's hive: its live sessions (what each pass is on and its latest steps), log tails and inbox (#423)
    machines: snap ? chatMachines(snap.hive, snap.view.machines, snap.view.accounts, liveStore.activityRows(snap.hive), CHAT_MACHINES_MAX, (id) => liveStore.machineHives(id)) : [],
  };
};
relay = new Relay({
  db: db.raw,
  projects: () => store.projects().map((p) => ({ id: p.id, name: p.name })),
  triagemaster: (id) => store.triagemaster(id),
  handles: () => new Set(store.roster().accounts.map((a) => a.handle)),
  // the new hive's machines read their agent channel (`hive msg`), never the old ntfy channel this relay posts to
  noChannel: (id) => (site ? "the hive's machines take messages with `hive msg`, not the old relay" : store.noChannel(id)),
  isMember: (login) => isStudioOwner(login, store.members()),
  trigger: (id) => {
    const m = db.chat.get(id);
    return m ? { author: m.author, text: m.text, ...(m.attachment ? { attachment: m.attachment } : {}) } : null;
  },
  attachmentUrl,
  publish: (id, text) => store.publish(id, text),
  post: (m) => void voice.post(m),
});
store.onChannelMessage((id, m) => relay?.onChannel(id, m));
let settledRecorder: Recorder | undefined;
// the hub's own FIRE for a config-repo file it could not write, and its clearing: one object for the recorder and the Settled view
const configWriteFire = hiveProtocol
  ? { raise: (h: string, path: string, login: string, error: string) => hiveProtocol.writeFailed(h, path, login, error), clear: (h: string, path: string) => hiveProtocol.writeSucceeded(h, path) }
  : { raise: async () => {}, clear: () => {} };
// the Settled view's reader and corrections (#565 TD10); with the dev fixture it also runs without a hive (screenshots), read-only
if ((siteName && hiveProtocol) || env.settledFixture) {
  settledSite = new SettledSite({
    gh: hiveGitHub,
    hive: siteName ?? "fixture/hive",
    membership: hiveMembership,
    fire: configWriteFire,
    committed: (path) => settledRecorder?.settledCommitted(path),
    fixture: env.settledFixture ?? null,
    changed: () => store.siteChanged(),
    projects: () => store.projects().map((p) => p.repo),
  });
}
if (hiveProtocol && siteName && site && hiveWriter) {
  const recorder = new Recorder({
    db: db.raw,
    hive: siteName,
    gh: hiveGitHub,
    membership: hiveMembership,
    github,
    hubLogin: () => hiveGitHub.login(),
    repoOf: (project) => store.projects().find((p) => p.id === project)?.repo ?? null,
    members: () => new Set((site.snapshot() ? siteAccounts(site.snapshot()!) : []).map((a) => a.handle.toLowerCase())),
    fire: configWriteFire,
    written: () => settledSite?.invalidate(),
  });
  settledRecorder = recorder;
  // every answer through store.decide is recorded in the site hive's config repo, as the member who gave it. Subscribed before the chat
  // note's listener, which is unguarded: the recorder never throws, and a throw there must not skip it.
  store.onDecision((d) => recorder.onDecision(d));
  setInterval(() => void recorder.flush(), FLUSH_EVERY_MS).unref();
  // rows a recorder bug marked dead are tried again at every start, so a fixed deploy lands them
  void recorder.retryDead();
}
// unanswered relays are asked again, then reported in their chat thread (issue #272)
setInterval(() => void relay?.check(), 60_000).unref();
store.onDecision((d) => {
  const projectName = store.projects().find((p) => p.id === d.project)?.name ?? d.project;
  const note = decisionNote({ ...d, projectName });
  const msg = voice.post({ author: d.login, text: note.chat, tab: d.project, status: "done", replyTo: null, host: null, redacted: false });
  // the new hive reads the answer from GitHub (the comment and the relabel) on the TM's next pass: no relay over the old
  // hive's channel, which its machines do not read
  if (site) return;
  const sent = relay?.send({ project: d.project, to: "tm", text: note.ask }, msg, d.login);
  if (sent && !sent.startsWith("→")) voice.post({ author: "hive", text: sent, tab: d.project, status: "done", replyTo: msg.id, host: null, redacted: false });
});
const followups = new Followups({
  db: db.raw,
  projects: () => store.projects().map((p) => ({ id: p.id, name: p.name, repo: p.repo })),
  github,
  setting: (key) => {
    const k = key as keyof typeof STUDIO_SETTINGS_SPEC;
    return k in STUDIO_SETTINGS_SPEC ? String(store.settings()[k]) : null;
  },
  relay: relay!,
  post: (m) => void voice.post(m),
});
store.onChannelMessage((id, m) => followups.onChannel(id, m));
// a project's GitHub refresh runs every minute; check the follow-ups at most every 20 s
let followedAt = 0;
store.onRefresh(() => {
  if (Date.now() - followedAt < 20_000) return;
  followedAt = Date.now();
  void followups.check();
});
// fix verification (verify.ts): a merged hive fix is tracked until every machine runs a release containing it and its live check stays quiet
/** the hive's own repo among the tabs (claude-hive), looked up each time: the tabs follow the hive's projects.json */
const hiveProject = () => store.projects().find((p) => isHiveRepo(p.repo)) ?? null;
const verifier = new FixVerifier({
  db: db.raw,
  hiveRepo: () => hiveProject()?.repo ?? null,
  github,
  machines: () => liveStore.latestMachines().map((m) => ({ ...m, reportedAt: Math.floor(m.reportedAt / 1000) })),
  checks: () => liveStore.allChecks(),
  post: (m) => void voice.post(m),
  tab: hiveProject()?.id ?? "studio",
});
store.extraReasons = () => verifier.reasons();
// closing what nothing else closes (#457): in the hive's repo, `verifying` tickets once they are seen working live and epics once
// every sub-issue is closed; in every other project (#661), and in the hive's when it cannot judge one, `verifying` tickets go to
// the triagemaster (#710)
const closer = new ClosureWatcher({
  db: db.raw,
  hiveRepo: () => hiveProject()?.repo ?? null,
  repos: () => store.projects().map((p) => p.repo),
  github,
  machines: () => liveStore.latestMachines().map((m) => ({ ...m, reportedAt: Math.floor(m.reportedAt / 1000) })),
  checks: () => liveStore.allChecks(),
});
// the quiet clock of human claims (#494): a Decision after 24 quiet hours, the claim released after 48
const quietClock = new QuietClock({ db: db.raw, repos: () => store.projects().map((p) => p.repo), github });
let verifiedAt = 0;
store.onRefresh(() => {
  if (Date.now() - verifiedAt < 60_000) return;
  verifiedAt = Date.now();
  void verifier.check();
  void closer.check();
  void quietClock.check();
});
const whatsnew = new WhatsNew({
  github,
  projects: () => store.projects(),
  voice: voiceSummarizer(voice),
  summarize: process.env.ANTHROPIC_API_KEY ? anthropicSummarizer(process.env.ANTHROPIC_API_KEY, process.env.WHATSNEW_MODEL || undefined) : null,
});
store.stallsFor = (id) => tmStore.stalls(id, store.triagemaster(id));
store.onHealthRed((h, since) => {
  const mins = Math.floor((Date.now() / 1000 - since) / 60);
  const who = store.healthMembers().map((m) => `@${m}`).join(" ");
  voice.post({ author: "hive", text: `${who ? `${who}: ` : ""}the hive has been red for ${mins} minutes and the triagemaster hasn't cleared it: ${h.line}`, tab: "studio", status: "done", replyTo: null, host: null, redacted: false });
});
setInterval(() => store.checkHealthPing(), 60_000).unref();
// the daily digest (issue #384): once a day at 9:00 ET, what is waiting on people, into the site's chat
const digest = new DailyDigest({
  input: (now) => store.digestInput(now),
  has: (id) => db.chat.get(id) !== null,
  post: (m) => void voice.post({ ...m, author: "hive", tab: "studio", status: "done", replyTo: null, host: null, redacted: false }),
});
setInterval(() => {
  // a failed read or post is retried by the next minute's check (nothing was marked posted)
  try {
    digest.check();
  } catch (e) {
    console.log(`hub: daily digest failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}, 60_000).unref();
// each tick: the hub's own FIREs and elections for every hive, then every reporting machine gets its live frame
if (hiveProtocol)
  setInterval(() => {
    hiveProtocol
      .tick()
      .then(() => voice.pushLive())
      .then(readSite)
      .catch((e: unknown) => console.log(`hub: hives: tick failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
  }, 60_000).unref();
// automatic releases (#521, #593): with the site hive's setting on, green main becomes a release, one machine tries it, then the pin moves
if (hiveWriter && siteName && hiveProtocol) {
  const w = hiveWriter;
  const proto = hiveProtocol;
  const autoUpgrade = () =>
    void autoUpgradeTick({
      hive: siteName,
      settingsText: () => hiveGitHub.file(siteName, "hive.json"),
      tags: () => hiveGitHub.tags(RELEASE_REPO),
      releases: hiveGitHub,
      live: () => proto.rolloutView(siteName),
      fire: (what, text) => proto.releaseFire(siteName, what, text),
      now: Date.now,
      hubLogin: () => hiveGitHub.login(),
      write: async (login, change, read) => {
        const r = await w.updateSettings(siteName, login, change, read);
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      },
      log: (line) => console.log(`hub: ${line}`),
    }).catch((e: unknown) => console.log(`hub: auto-upgrade failed: ${e instanceof Error ? e.message : String(e)}`));
  setInterval(autoUpgrade, AUTO_UPGRADE_MS).unref();
  // not before every machine has had time to report to this hub again
  setTimeout(autoUpgrade, STALE_MS + 30_000).unref();
}
// recorded Discord calls (#483): the recorder POSTs a finished call, the hub files its notes in a private repo, the
// triagemaster's machine reads them with no tools, and the hub files what it proposes as needs-triage issues
// game state beside a call (#536): the recorder's call code, and the state a tester's game sends to it; joined into the notes at POST /calls
const callGame = new CallGame({ db: db.raw, projects: () => store.projects(), log: (line) => console.log(`hub: ${line}`) });
// ...and the video of the tester's game screen (#536 part II), kept on the volume for 30 days and watched by members only
const callScreen = db.screenDir ? new CallScreen({ db: db.raw, dir: db.screenDir, game: callGame, log: (line) => console.log(`hub: ${line}`) }) : null;
if (callScreen) callGame.attachScreen(callScreen);
const calls = new CallNotes({
  repo: config.calls?.repo ?? null,
  // a recorder signs in as a member of the site's hive, with the member's own GitHub token (like a hive machine)
  verify: (t) => GitHub.loginOf(t),
  isMember: hiveProtocol && siteName ? (login) => hiveMembership.isMember(siteName, login) : null,
  tab: config.calls?.tab ?? "studio",
  projects: () => store.projects(),
  github,
  summarize: (tab, prompt, timeoutMs) => voice.summarize(tab, prompt, timeoutMs),
  db: db.raw,
  bot: { token: env.discordToken, guildId: env.discordGuildId },
  game: callGame,
  log: (line) => console.log(`hub: ${line}`),
});
if (calls.enabled) setInterval(() => void calls.tick().catch((e: unknown) => console.log(`hub: calls: tick failed: ${e instanceof Error ? e.message : String(e)}`)), 60_000).unref();
// a question asked out loud in a recorded call (#635): answered by the same no-tools ask, with the public repos' open tickets
const callAsk = new CallAsk({
  tab: config.calls?.tab ?? "studio",
  summarize: (tab, prompt, timeoutMs) => voice.summarize(tab, prompt, timeoutMs),
  issues: () => store.openIssues(),
  isPrivate: (repo) => calls.isPrivate(repo),
  log: (line) => console.log(`hub: ${line}`),
});
// the `hive` CLI's board and available routes (#493): the same caller check as the recorder's, a member's own GitHub token
const hiveCaller = hiveProtocol && siteName ? new CallerAuth({ verify: (t) => GitHub.loginOf(t), isMember: (login) => hiveMembership.isMember(siteName, login) }) : undefined;
// team memory (#596): the lines sessions add with `hive memory`, each one announced in the studio (Overview) chat
const teamMemory = hiveWriter && siteName
  ? new TeamMemory({
      hive: siteName,
      writer: hiveWriter,
      membership: hiveMembership,
      notify: (text) => void voice.post({ author: "hive", text, tab: "studio", status: "done", replyTo: null, host: null, redacted: false }),
      log: (line) => console.log(`hub: ${line}`),
    })
  : null;
const app = createApp({
  config, env, store, voice, feedback, followups, calls, callAsk, callGame, ...(callScreen ? { callScreen } : {}), hiveCaller, ...(settledRecorder ? { settled: settledRecorder } : {}), ...(settledSite ? { settledSite } : {}), ...(teamMemory ? { memory: teamMemory } : {}), transcript: db.chat.transcriptPath, whatsnew,
  attachments: db.attachmentsDir ? { dir: db.attachmentsDir, find: (id) => db.chat.attachment(id) } : undefined,
  ...(hiveProtocol ? { hives: { membership: hiveMembership, log: (line: string) => console.log(`hub: ${line}`) }, siteHive: siteName } : {}),
});

const web = "dist/web";
if (existsSync(web)) {
  const index = readFileSync(`${web}/index.html`, "utf8");
  // the build this hub serves (stale tabs): an open tab on another build reloads itself
  const build = entryOf(index) ?? "";
  app.get("/hub-build", (c) => c.text(build, 200, { "Cache-Control": "no-store" }));
  app.use("/*", serveStatic({ root: web }));
  app.get("*", (c) => c.html(index));
}

if (env.devUser) console.log(`hub: dev mode, logged in as ${env.devUser} without GitHub`);
// the site's hive first, so the first GitHub reads are of its projects
if (site) {
  await readSiteLogged();
  setInterval(() => void readSiteLogged(), 30_000).unref();
}
await store.start();
const server = serve({ fetch: app.fetch, port: env.port }, () => console.log(`hub: listening on :${env.port}`));
voice.attach(server as Server);

const shutdown = () => {
  store.stop();
  voice.stop();
  server.close();
  db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
