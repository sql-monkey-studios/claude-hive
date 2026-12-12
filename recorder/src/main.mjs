#!/usr/bin/env node
// `npm run record` in recorder/: a member on a dev voice call brings the studio bot into their channel, transcribes everyone
// with Whisper on this machine, and sends the text to the hive when they press Ctrl+C (or when the call empties). See
// docs/hub/call-recorder.md.
import { access } from "node:fs/promises";
import { join } from "node:path";
import { dataDir, loadConfig } from "./config.mjs";
import { connectDiscord } from "./discord.mjs";
import { ghToken, makeHub, retryable } from "./hub.mjs";
import { makeNotices } from "./notices.mjs";
import { resendPending, savePending } from "./pending.mjs";
import { callId, Recording, startProblem } from "./session.mjs";
import { makeTranscriber } from "./whisper.mjs";

const log = (m) => console.log(`[recorder] ${m}`);
const die = (m) => {
  console.error(`[recorder] ${m}`);
  process.exit(1);
};

async function main() {
  const cfg = await loadConfig().catch((e) => die(e.message));
  const pendingDir = join(dataDir(), "pending");
  const hub = makeHub({ url: cfg.hubUrl, token: ghToken });
  // a missing model found after an hour of call is too late
  await access(cfg.whisperModel).catch(() => die(`the Whisper model file ${cfg.whisperModel} does not exist`));
  const transcribe = makeTranscriber({ bin: cfg.whisperBin, model: cfg.whisperModel });

  const sent = await resendPending(pendingDir, hub, retryable, log).catch(() => []);
  if (sent.length) log(`sent ${sent.length} call(s) saved from earlier`);

  const bot = await hub.bot().catch((e) => die(`could not get the bot from the hub: ${e.message}`));
  const optouts = await hub.optouts().catch((e) => die(`could not read the opt-out list: ${e.message}`));
  log("logging in...");
  const discord = await connectDiscord({ token: bot.token, guildId: bot.guildId, log }).catch((e) => die(`Discord login failed: ${e.message}`));
  const closeAndDie = (m) => {
    discord.close();
    die(m);
  };

  const channel = discord.channelOf(cfg.discordUserId);
  const problem = startProblem({ channel, busy: discord.botChannel() });
  if (problem) closeAndDie(problem);

  const humans = discord.humans(channel);
  const starter = humans.find((h) => h.id === cfg.discordUserId)?.name ?? "A member";
  const rec = new Recording({
    id: callId(),
    channel: channel.name,
    startedBy: starter,
    transcribe,
    hub,
    optouts,
    save: (payload) => savePending(pendingDir, payload),
    retryable,
    log,
    onAutoStop: (reason) => void finish(reason),
  });

  const notices = makeNotices({ channel, me: discord.me, log });
  const noticeId = await notices.start(starter);
  rec.start(humans);
  const stops = [];
  if (noticeId) stops.push(discord.watchOptOut(noticeId, (id) => void rec.optOut(id).then(() => log("someone opted out; what was recorded from them is dropped"))));
  stops.push(discord.watchPresence(channel, (e) => (e.joined ? rec.present(e.id, e.name) : rec.left(e.id))));

  const link = await discord.join(channel, { allowed: (id) => rec.allowed(id), onUtterance: (u) => rec.utterance(u) }).catch((e) => closeAndDie(`could not join the voice channel: ${e.message}`));
  link.onLost(() => void finish("error"));
  log(`recording #${channel.name} as ${rec.o.id}. Press Ctrl+C to stop and send the notes.`);

  let finishing = null;
  function finish(reason) {
    finishing ??= (async () => {
      log(`stopping (${reason}); reading what is left...`);
      for (const s of stops) s();
      const outcome = await rec.stop(reason);
      link.leave();
      await notices.stop(reason, outcome);
      discord.close();
      if (outcome.url) log(`call notes: ${outcome.url}`);
      else if (outcome.empty) log("nothing was transcribed, so nothing was sent");
      else if (outcome.saved) log(`the hub did not take it (${outcome.error}); saved at ${outcome.saved} and sent the next time you start the recorder`);
      else log(`the hub refused the call: ${outcome.error}`);
      process.exit(outcome.error && !outcome.saved ? 1 : 0);
    })();
    return finishing;
  }
  process.on("SIGINT", () => void finish("command"));
  process.on("SIGTERM", () => void finish("command"));
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
