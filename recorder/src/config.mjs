// The member's own settings: a small JSON file, never a secret. hubUrl is the hive hub; discordUserId finds the member's voice
// channel; whisperModel is the whisper.cpp model file. The bot token is NOT here: it comes from the hub at each start.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const dataDir = (env = process.env) => env.HIVE_RECORDER_DIR || join(homedir(), ".claude-hive", "recorder");
export const configPath = (env = process.env) => env.HIVE_RECORDER_CONFIG || join(dataDir(env), "config.json");

const SNOWFLAKE = /^\d{5,25}$/;

/** the checked config; throws a message that says what to add */
export function checkConfig(raw, env = process.env) {
  const c = { ...raw };
  if (env.HIVE_HUB_URL) c.hubUrl = env.HIVE_HUB_URL;
  if (env.HIVE_WHISPER_MODEL) c.whisperModel = env.HIVE_WHISPER_MODEL;
  const need = [];
  if (typeof c.hubUrl !== "string" || !/^https?:\/\//.test(c.hubUrl)) need.push('"hubUrl": "https://<your hub>.fly.dev"');
  if (typeof c.discordUserId !== "string" || !SNOWFLAKE.test(c.discordUserId)) need.push('"discordUserId": "<your Discord user id>" (Discord: Settings > Advanced > Developer Mode, then right-click yourself > Copy User ID)');
  if (typeof c.whisperModel !== "string" || !c.whisperModel) need.push('"whisperModel": "<path to a whisper.cpp model, for example ggml-base.en.bin>"');
  if (c.code !== undefined && !(Array.isArray(c.code) && c.code.every((d) => typeof d === "string" && d))) need.push('"code": ["<path to a checkout of a game>"], or leave it out');
  if (need.length) throw new Error(`add to ${configPath(env)}:\n  ${need.join("\n  ")}`);
  // the bot answers out loud after the wake phrase (#635) unless the member says `"answers": false`; any other value
  // that is not true is off too, so that a mistyped "false" never sends the call's text
  // pictures of the game's window go with that member's own questions unless they say `"screen": false` (screen.mjs)
  return { whisperBin: "whisper-cli", ...c, answers: c.answers === undefined || c.answers === true, screen: c.screen === undefined || c.screen === true };
}

export async function loadConfig(env = process.env) {
  let raw = {};
  try {
    raw = JSON.parse(await readFile(configPath(env), "utf8"));
  } catch (e) {
    if (e?.code !== "ENOENT") throw new Error(`${configPath(env)} is not valid JSON: ${e.message}`);
  }
  return checkConfig(raw, env);
}
