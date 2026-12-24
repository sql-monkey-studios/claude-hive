#!/usr/bin/env node
// `npm run record` in recorder/: a member on a dev voice call brings the studio bot into their channel, transcribes everyone
// with Whisper on this machine, and sends the text to the hive when they press Ctrl+C or Stop on Discord (or when the call empties).
// The helper (helper.mjs) starts it too, for /record. See docs/hub/call-recorder.md.
import { access } from "node:fs/promises";
import { join } from "node:path";
import { dataDir, loadConfig } from "./config.mjs";
import { makeStopper } from "./commands.mjs";
import { connectDiscord } from "./discord.mjs";
import { ghToken, makeHub, retryable } from "./hub.mjs";
import { beginRecording, prepareAnswers, startInterrupt } from "./begin.mjs";
import { makeFinish } from "./finish.mjs";
import { makeNotices } from "./notices.mjs";
import { resendPending, savePending } from "./pending.mjs";
import { encodeOpus } from "./play.mjs";
import { callId, Recording, startProblem } from "./session.mjs";
import { makeKeptSpeaker, makeSpeaker } from "./speak.mjs";
import { openLocalAnswers } from "./local.mjs";
import { makeTranscriber } from "./whisper.mjs";

const log = (m) => console.log(`[recorder] ${m}`);
/** how the start went, to the helper when it started this; then neither needs the other */
const tell = (m) =>
  new Promise((done) => {
    if (!process.connected) return done();
    process.send(m, () => {
      if (process.connected) process.disconnect();
      done();
    });
  });
/** ends the process; never resolves, so that nothing after it runs */
const die = async (m) => {
  console.error(`[recorder] ${m}`);
  await Promise.race([tell({ failed: m }), new Promise((r) => setTimeout(r, 2_000))]);
  process.exit(1);
};
/** a stop asked for on Discord */
let onStop = () => void die("stopped before the recording started");
process.on("message", (m) => m?.stop && onStop());
/** the helper passes the voice channel /record was typed in */
const wanted = process.argv[2] === "--channel" ? process.argv[3] : null;

async function main() {
  const cfg = await loadConfig().catch((e) => die(e.message));
  const pendingDir = join(dataDir(), "pending");
  const hub = makeHub({ url: cfg.hubUrl, token: ghToken, log });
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
    return die(m);
  };

  const channel = discord.channelOf(cfg.discordUserId);
  const problem = startProblem({ channel, busy: discord.botChannel() });
  if (problem) await closeAndDie(problem);
  if (wanted && channel.id !== wanted) await closeAndDie("you changed the voice channel meanwhile: type /record again");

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

  // an error nobody caught, or Ctrl+C, must not leave the call "recording": while starting it fails the start (stop notice, code
  // closed); once recording it stops, and sends what was transcribed so far
  const startup = new AbortController();
  let onError = (e) => startup.abort(e);
  let onSignal = startInterrupt(startup, () => process.exit(1));
  let finishing = null;
  onStop = () => startup.abort(new Error("stopped before the recording started"));
  discord.onCommand(makeStopper({ callId: rec.o.id, channel, over: () => finishing !== null && discord.botChannel()?.id !== channel.id, stop: () => onStop(), log }));
  process.on("SIGINT", () => onSignal());
  process.on("SIGTERM", () => onSignal());
  process.on("uncaughtException", (e) => {
    log(`unexpected error: ${e instanceof Error ? (e.stack ?? e.message) : e}`);
    onError(e);
  });

  // answering out loud (#635): settled before the notice, which says so only when it can happen
  const voice = makeKeptSpeaker({ fallback: makeSpeaker(), log });
  const speak = voice.speak;
  const ready = await prepareAnswers({ enabled: cfg.answers, canSpeak: discord.canSpeak(channel), speak, encode: encodeOpus, log });
  // on this computer with the games' code, or, when it cannot, through the hub, which knows only ticket titles
  const local = ready && (await openLocalAnswers({ hub, callId: rec.o.id, extra: cfg.code, viewer: cfg.screen ? { who: starter, streaming: () => discord.streaming(channel), allowed: (id) => rec.allowed(id) } : null, log }));
  const answering = ready && { ...ready, speak, ask: local ? local.ask : (q) => hub.ask({ id: rec.o.id, ...q }), watching: local?.watching ?? false, files: Boolean(local) };

  // game state (#536): register the call only now, so a refused start opens no code. It never throws and answers within 5 s;
  // without a code the recording goes ahead and the notice just has no code line.
  const live = await hub.live(rec.o.id, Date.now());
  if (live) log(`call code ${live.code}`);

  const notices = makeNotices({ channel, me: discord.me, callId: rec.o.id, log });
  const begun = await beginRecording({ notices, discord, channel, rec, humans, starter, code: live?.code ?? null, answering, signal: startup.signal, log }).catch(async (e) => {
    if (live) await hub.closeLive(rec.o.id); // the call never started: free the code at once
    voice.close();
    local?.close();
    return closeAndDie(e.message);
  });
  const { link, stops, answerer } = begun;
  stops.push(() => voice.close(), () => local?.close());
  local?.watch();
  link.onLost(() => void finish("error"));
  log(`recording #${channel.name} as ${rec.o.id}. Press Ctrl+C, or Stop on Discord, to stop and send the notes.`);
  void tell({ recording: channel.name });

  const end = makeFinish({ rec, hub, registered: Boolean(live), link, answerer, notices, stops, log });
  function finish(reason) {
    finishing ??= end(reason)
      .then((outcome) => {
        discord.close();
        if (outcome.url) log(`call notes: ${outcome.url}`);
        else if (outcome.empty) log("nothing was transcribed, so nothing was sent");
        else if (outcome.saved) log(`the hub did not take it (${outcome.error}); saved at ${outcome.saved} and sent the next time you start the recorder`);
        else log(`the call notes were not filed: ${outcome.error}`);
        process.exit(outcome.error && !outcome.saved ? 1 : 0);
      })
      .catch((e) => die(`stopping failed: ${e instanceof Error ? e.message : e}`));
    return finishing;
  }
  onError = () => void finish("error");
  onSignal = () => void finish("command");
  onStop = onSignal;
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
