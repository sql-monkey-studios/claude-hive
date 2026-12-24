#!/usr/bin/env node
// The call recorder helper (#701): runs in the background from login on (service.mjs installs it; `npm run helper` runs it in a
// terminal) and does one thing: when its own member types /record on Discord, it starts main.mjs, the same recorder `npm run record`
// starts. It never records, reads no messages, and the bot's token is only in its memory.
import { spawn as nodeSpawn } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectTo, createServer } from "node:net";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RECORD, STOP, isStop } from "./commands.mjs";
import { dataDir, loadConfig } from "./config.mjs";
import { connectDiscord } from "./discord.mjs";
import { ghToken, makeHub } from "./hub.mjs";
import { ensureCommands } from "./notices.mjs";
import { screenAllowed } from "./screen.mjs";
import { stableNode } from "./service.mjs";
import { startProblem } from "./session.mjs";

const messageOf = (e) => (e instanceof Error ? e.message : String(e));
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** how long whoever should answer a command has, before a helper says that nobody did (Discord itself gives up after 3 s) */
const OTHERS_MS = 2_000;
/** a recording is announced within this of its /record, or it failed */
const STARTING_MS = 60_000;
const CHILD_MS = 120_000;

/**
 * @param o.discord  { channelOf(userId), botChannel() } (discord.mjs)
 * @param o.userId   the member's own Discord id: only their /record starts a recording on this computer
 * @param o.start    (channelId) => {outcome: Promise<{recording} | {failed}>, stop()} (startRecorder)
 * @param o.canLook  async () => false when macOS does not let this helper see the game
 */
export function makeHelper({ discord, userId, start, canLook = async () => null, now = Date.now, sleep = realSleep, log = () => {} }) {
  let starting = null; // {channelId, stop}
  let others = []; // other members' /record: {id, at}

  async function record({ id, userId: who, channelId, answer }) {
    if (who !== userId) {
      others = [...others.filter((o) => now() - o.at < STARTING_MS), ...(channelId ? [{ id, at: now() }] : [])];
      // theirs to answer; when their own helper is off, nobody would
      await sleep(OTHERS_MS);
      return answer.say("Your own computer did not answer, and it is the one that records. Its call recorder helper is not running: is the computer on? To set it up: `npm run helper:install` in the recorder folder.");
    }
    // Discord takes one answer: a member with helpers on two computers gets one recording
    if (!(await answer.hold())) return;
    if (starting) return answer.say("The recording is already starting.");
    const busy = discord.botChannel();
    // somebody else typed it a moment before: the bot can be in one call only
    if (!busy && others.some((o) => now() - o.at < STARTING_MS && BigInt(o.id) < BigInt(id))) return answer.say("Somebody else is just starting a recording. If it does not appear, try again in a minute.");
    const problem = startProblem({ channel: discord.channelOf(userId), busy });
    if (problem) return answer.say(`Not recording: ${problem}.`);
    const run = start(channelId);
    starting = { channelId, stop: run.stop };
    log("starting a recording");
    let result;
    try {
      result = await run.outcome;
    } finally {
      starting = null;
    }
    log(result.recording ? `recording #${result.recording}` : `not recording: ${result.failed}`);
    if (!result.recording) return answer.say(`Not recording: ${result.failed}`);
    const blind = (await canLook()) === false ? ' The bot cannot see your game yet: on your Mac, allow "node" in System Settings > Privacy & Security > Screen Recording.' : "";
    return answer.say(`Recording #${result.recording} on your computer. To stop, press Stop on the notice or type /stop.${blind}`);
  }

  async function stop({ name, channelId, answer }) {
    // a button is on the notice of a recording that has begun
    if (name === STOP && starting && starting.channelId === channelId) {
      starting.stop();
      return answer.say("Stopping it before it begins.");
    }
    // the recorder answers when there is one, and then nothing said here is shown
    await sleep(OTHERS_MS);
    if (!discord.botChannel()) return answer.say("Nothing is being recorded.");
    return answer.say(name === STOP ? "The recorder did not answer. The computer it runs on may be off." : "That recording is over. To stop the one that is going on, type /stop.");
  }

  return async (command) => {
    try {
      if (command.name === RECORD) await record(command);
      else if (isStop(command.name)) await stop(command);
    } catch (e) {
      log(`could not act on /${command.name}: ${messageOf(e)}`);
    }
  };
}

/**
 * main.mjs as a process of its own: it outlives this one, writes to `logFile`, and tells over IPC only how the start went
 */
export function startRecorder({ channelId, node, script, logFile, spawn = nodeSpawn, open = openSync, close = closeSync, timeoutMs = CHILD_MS }) {
  const out = open(logFile, "a");
  const child = spawn(node, [script, "--channel", channelId], { cwd: dirname(dirname(script)), detached: true, windowsHide: true, stdio: ["ignore", out, out, "ipc"] });
  close(out); // the child has its own
  child.unref();
  const stop = (then = () => {}) => void (child.connected ? child.send({ stop: true }, then) : then());
  let timer;
  const outcome = new Promise((resolve) => {
    child.on("message", (m) => (m?.recording || m?.failed) && resolve(m));
    child.on("error", (e) => resolve({ failed: `the recorder could not be started: ${messageOf(e)}` }));
    child.on("exit", (code) => resolve({ failed: `the recorder ended (${code}); its log is ${logFile}` }));
    // stopped first: it must not begin after the member was told that it does not
    timer = setTimeout(() => stop(() => resolve({ failed: `the recorder was not ready after ${timeoutMs / 1000} s and was stopped; its log is ${logFile}` })), timeoutMs);
  }).finally(() => {
    clearTimeout(timer);
    if (child.connected) child.disconnect();
  });
  return { outcome, stop: () => stop() };
}

const FIRST_PAUSE_MS = 30_000;
const LONGEST_PAUSE_MS = 10 * 60_000;
/** a connection that lasted this long was a good one */
const STEADY_MS = 10 * 60_000;
/** the wait after `fails` logins without a good connection */
export const pauseAfter = (fails) => (fails ? Math.min(FIRST_PAUSE_MS * 2 ** (fails - 1), LONGEST_PAUSE_MS) : 0);

/**
 * Stays connected, for ever. Every login is counted before it is made and the count is on disk: Discord allows the bot 1000 a day,
 * shared with everyone's recorder and the hub, so a helper that keeps crashing must slow down across its restarts too.
 *
 * @param o.connect  async () => a promise of the connection's end (wrapped: {down})
 * @param o.state    { read(): {fails, at}, write({fails, at}) }
 * @param o.rounds   tests only
 */
export async function keepConnected({ connect, state, now = Date.now, sleep = realSleep, log = () => {}, rounds = Infinity }) {
  for (let i = 0; i < rounds; i++) {
    const { fails, at } = state.read();
    const wait = Math.min(at + pauseAfter(fails) - now(), LONGEST_PAUSE_MS);
    if (wait > 0) {
      log(`waiting ${Math.ceil(wait / 1000)} s before the next login`);
      await sleep(wait);
    }
    state.write({ fails: fails + 1, at: now() });
    try {
      const { down } = await connect();
      log("ready: type /record on Discord");
      let up = true;
      void sleep(STEADY_MS).then(() => up && state.write({ fails: 0, at: now() }));
      const why = await down;
      up = false;
      log(`the connection to Discord ended: ${why}`);
    } catch (e) {
      log(`could not connect: ${messageOf(e)}`);
    }
  }
}

export function fileState(path) {
  return {
    read() {
      try {
        const s = JSON.parse(readFileSync(path, "utf8"));
        if (Number.isFinite(s.fails) && Number.isFinite(s.at)) return s;
      } catch {
        /* none yet */
      }
      return { fails: 0, at: 0 };
    },
    write: (s) => writeFileSync(path, JSON.stringify(s)),
  };
}

/** where this computer's one helper listens, only to be found by a second one */
export const lockPath = (dir = dataDir(), platform = process.platform) => (platform === "win32" ? `\\\\.\\pipe\\call-recorder-helper-${userInfo().username}` : join(dir, "helper.sock"));

/** the lock, held until this process ends; null when another helper has it. A socket file left by one that was killed is cleared */
export async function takeLock(path) {
  const listen = () =>
    new Promise((resolve, reject) => {
      const server = createServer((s) => s.destroy());
      server.once("error", reject);
      server.listen(path, () => resolve(server));
    });
  try {
    return await listen();
  } catch (e) {
    if (e.code !== "EADDRINUSE") throw e;
  }
  const alive = await new Promise((resolve) => {
    const s = connectTo(path, () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });
  if (alive) return null;
  rmSync(path, { force: true });
  return listen();
}

/** to a file: a service has no terminal, and on Windows its output goes nowhere */
function log(m) {
  const line = `${new Date().toLocaleString()} [helper] ${m}\n`;
  if (process.stdout.isTTY) process.stdout.write(line);
  mkdirSync(dataDir(), { recursive: true });
  appendFileSync(join(dataDir(), "helper.log"), line);
}

async function main() {
  const cfg = await loadConfig();
  const lock = await takeLock(lockPath());
  if (!lock) return log("another helper runs on this computer already, so this one ends");
  // a service manager starts it again, and the count on disk slows that down
  process.on("uncaughtException", (e) => (log(`unexpected error: ${e instanceof Error ? (e.stack ?? e.message) : e}`), process.exit(1)));

  const looks = process.platform === "darwin" && cfg.screen;
  // not waited for: /record works without it
  if (looks) void screenAllowed({ ask: true }).then((yes) => yes === false && log('macOS does not let this helper see the game: allow "node" in System Settings > Privacy & Security > Screen Recording'));
  const hub = makeHub({ url: cfg.hubUrl, token: ghToken, log });
  const script = fileURLToPath(new URL("./main.mjs", import.meta.url));

  await keepConnected({
    state: fileState(join(dataDir(), "helper-logins.json")),
    log,
    connect: async () => {
      const bot = await hub.bot();
      const discord = await connectDiscord({ token: bot.token, guildId: bot.guildId, log, spareLogins: true });
      // they are there already but for the first time
      await ensureCommands(discord.guild, log).catch((e) => log(`could not add the commands on Discord: ${messageOf(e)}`));
      discord.onCommand(
        makeHelper({
          discord,
          userId: cfg.discordUserId,
          start: (channelId) => startRecorder({ channelId, node: stableNode(), script, logFile: join(dataDir(), "recorder.log") }),
          canLook: async () => (looks ? screenAllowed() : null),
          log,
        }),
      );
      return { down: discord.down.finally(() => discord.close()) };
    },
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    log(`could not start: ${messageOf(e)}`);
    process.exit(1);
  });
}
