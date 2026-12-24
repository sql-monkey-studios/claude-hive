// The Discord side: log the studio bot in with the token the hub handed out (kept in memory), find the member's voice channel,
// join it, and hand every utterance to the recording. This file is the thin part that needs a real Discord to run; everything it
// feeds is tested offline. It never writes to Discord (notices.mjs does, for the allowed notices).
import { createRequire } from "node:module";
import { MAX_UTTERANCE_MS, toMono16k } from "./audio.mjs";
import { OPTOUT_EMOJI, privateAnswer } from "./notices.mjs";
import { makeDecoders } from "./opus.mjs";
import { makePlayer } from "./play.mjs";
import { gatherSpeech, openUtterances } from "./utterances.mjs";

const require = createRequire(import.meta.url);
/** an utterance ends after this much silence */
const SILENCE_MS = 800;
const BYTES_PER_MS = 48 * 4; // 48 kHz stereo s16le

/** the bot has 1000 logins a day for everyone's recorder and the hub: a helper, which can wait, leaves these */
const SPARE_LOGINS = 300;
const READY_MS = 60_000;

/** `spareLogins`: do not log in when few are left today. `down` resolves with the reason when the connection is over for good */
export async function connectDiscord({ token, guildId, log, spareLogins = false }) {
  const { Client, Events, GatewayIntentBits, Routes } = require("discord.js");
  // no privileged intents: voice states and reactions only
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessageReactions] });
  // unheard, an error event would end the process
  client.on(Events.Error, (e) => log(`Discord connection error: ${e instanceof Error ? e.message : e}`));
  const down = new Promise((r) => {
    client.once(Events.ShardDisconnect, (e) => r(`Discord closed it (${e?.code ?? "no code"})`));
  });
  let guild;
  let me;
  let timer;
  try {
    if (spareLogins) {
      const { session_start_limit: left } = await client.rest.setToken(token).get(Routes.gatewayBot());
      if (left.remaining < SPARE_LOGINS) throw new Error(`the bot has only ${left.remaining} logins left today`);
    }
    const ready = new Promise((r) => client.once(Events.ClientReady, r));
    const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("Discord did not answer in time")), READY_MS)));
    await Promise.race([client.login(token).then(() => ready), late]);
    guild = await client.guilds.fetch(guildId);
    me = await guild.members.fetchMe();
  } catch (e) {
    void client.destroy();
    throw e;
  } finally {
    clearTimeout(timer);
  }
  const nameOf = (m, id) => m?.displayName ?? m?.user?.username ?? `speaker ${String(id).slice(-4)}`;

  return {
    client,
    down,
    me,
    guild,
    /** the voice channel `userId` is in right now, or null */
    channelOf: (userId) => guild.voiceStates.cache.get(userId)?.channel ?? null,
    /** the channel the bot is already in on this server (another recorder), or null: a bot is in only one per server */
    botChannel: () => guild.voiceStates.cache.get(client.user.id)?.channel ?? null,
    humans: (channel) => [...channel.members.values()].filter((m) => !m.user.bot).map((m) => ({ id: m.id, name: nameOf(m, m.id) })),
    /** the user ids of the people in the channel who are sharing their screen */
    streaming: (channel) => [...channel.members.values()].filter((m) => !m.user.bot && m.voice?.streaming).map((m) => m.id),
    /** whether the bot may be heard in `channel` (the Speak permission) */
    canSpeak: (channel) => Boolean(channel.permissionsFor(me)?.has("Speak")),

    /** people arriving at and leaving the channel: cb({joined|left, id, name}); returns a function that stops watching */
    watchPresence(channel, cb) {
      const onState = (before, after) => {
        const m = after.member ?? before.member;
        if (!m || m.user.bot) return;
        const was = before.channelId === channel.id;
        const is = after.channelId === channel.id;
        if (is && !was) cb({ joined: true, id: m.id, name: nameOf(m, m.id) });
        else if (was && !is) cb({ left: true, id: m.id, name: nameOf(m, m.id) });
      };
      client.on(Events.VoiceStateUpdate, onState);
      return () => client.off(Events.VoiceStateUpdate, onState);
    },

    /** every use of one of the bot's commands or buttons, by anyone: cb({name, id, userId, channelId, answer}) (commands.mjs) */
    onCommand(cb) {
      client.on(Events.InteractionCreate, (i) => {
        const name = i.isChatInputCommand() ? i.commandName : i.isButton() ? i.customId : null;
        if (!name || i.guildId !== guildId) return;
        cb({ name, id: i.id, userId: i.user.id, channelId: guild.voiceStates.cache.get(i.user.id)?.channelId ?? null, answer: privateAnswer(i, log) });
      });
    },

    /** a 🚫 on the notice (never the bot's own): cb(userId); returns a function that stops watching */
    watchOptOut(messageId, cb) {
      const onReact = (reaction, user) => {
        if (user.bot || reaction.message.id !== messageId || reaction.emoji.name !== OPTOUT_EMOJI) return;
        cb(user.id);
      };
      client.on(Events.MessageReactionAdd, onReact);
      return () => client.off(Events.MessageReactionAdd, onReact);
    },

    /**
     * join the channel and call onUtterance({userId, name, startAt, endAt, samples}) for each stretch of speech (800 ms of
     * silence ends one; a very long one is flushed every 30 s). `allowed(userId)` is asked before any audio is decoded.
     * Throws before joining when the voice decoder cannot be loaded. `signal` aborting while this runs means the start failed:
     * the bot never joins, or leaves at once. `speak` joins unmuted, to answer out loud (#635). Returns { flush(), leave(),
     * free(), onLost(cb), player }: player is play.mjs's {play, stop}, or null (not speaking, or it could not be made).
     */
    async join(channel, { allowed, onUtterance, signal, speak = false }) {
      const { joinVoiceChannel, entersState, VoiceConnectionStatus, EndBehaviorType } = require("@discordjs/voice");
      const decoders = makeDecoders({ log });
      await decoders.check();
      await decoders.warm([...channel.members.values()].filter((m) => !m.user.bot && allowed(m.id)).map((m) => m.id));
      signal?.throwIfAborted();
      const connection = joinVoiceChannel({ channelId: channel.id, guildId, adapterCreator: guild.voiceAdapterCreator, selfDeaf: false, selfMute: !speak });
      signal?.addEventListener("abort", () => connection.destroy(), { once: true });
      await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
      signal?.throwIfAborted();
      const active = new Set();
      const speaking = openUtterances();

      const onSpeak = (userId) => {
        if (active.has(userId) || userId === client.user.id || !allowed(userId)) return;
        const member = channel.members.get(userId) ?? guild.members.cache.get(userId);
        if (member?.user?.bot) return;
        active.add(userId);
        const name = nameOf(member, userId);
        const stream = connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: SILENCE_MS } });
        const heard = gatherSpeech({
          maxBytes: MAX_UTTERANCE_MS * BYTES_PER_MS,
          onStretch: ({ pcm, startAt, endAt }) => onUtterance({ userId, name, startAt, endAt, samples: toMono16k(pcm) }),
        });
        const speech = decoders.open(userId, (pcm) => heard.add(pcm));
        stream.on("data", (packet) => {
          if (!allowed(userId)) return; // they reacted 🚫 mid-speech: nothing more is kept
          heard.packet();
          speech.push(packet);
        });
        let over = false;
        const done = () => {
          if (over) return;
          over = true;
          active.delete(userId);
          speech.close(() => {
            heard.flush();
            finished();
          });
        };
        const finished = speaking.add(() => {
          stream.destroy();
          done();
        });
        stream.once("end", done);
        stream.once("error", (e) => {
          log(`voice stream for ${name} failed: ${e instanceof Error ? e.message : e}`);
          done();
        });
      };
      connection.receiver.speaking.on("start", onSpeak);

      let player = null;
      if (speak) {
        // a failed send is an event here: unheard, it would end the recording
        connection.on("error", (e) => log(`voice connection error: ${e instanceof Error ? e.message : e}`));
        try {
          player = makePlayer({ connection });
        } catch (e) {
          log(`the bot cannot play in the call: ${e instanceof Error ? e.message : e}`);
        }
      }

      let lost = () => {};
      connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
          // moved to another channel or reconnecting by itself: wait a moment before calling it lost
          await Promise.race([entersState(connection, VoiceConnectionStatus.Signalling, 5_000), entersState(connection, VoiceConnectionStatus.Connecting, 5_000)]);
        } catch {
          lost();
        }
      });
      return {
        player,
        onLost: (cb) => (lost = cb),
        /** the stop: hear nothing new, end what is being said and wait for its audio to reach onUtterance */
        flush: () => {
          connection.receiver.speaking.off("start", onSpeak);
          return speaking.end();
        },
        /** out of the voice channel; the login, the reactions and the decoders stay */
        leave: () => {
          try {
            connection.destroy();
          } catch {
            /* already gone */
          }
        },
        /** apart from leave(): flush() gives up waiting after 5 s, so an utterance may still be decoding when the bot leaves */
        free: () => decoders.free(),
      };
    },

    close: () => client.destroy(),
  };
}
