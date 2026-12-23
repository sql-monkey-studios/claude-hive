// A hub on 127.0.0.1 with the real call routes, for checking a game's recorder end to end without a call (#640). Not a test:
//   npm --prefix hub ci && (cd hub && npx tsx test/local-call-hub.ts <out folder> [minutes=5] [port=8787])
// It opens one call, prints its code, takes state and screen segments like the real hub, and after `minutes` (or Ctrl-C)
// joins them to the call's clock and prints where each landed. Only members' sign-in is faked. Nothing leaves this computer.
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { CallGame } from "../src/server/call-game.js";
import { CallScreen } from "../src/server/call-screen.js";
import { CallNotes } from "../src/server/calls.js";
import { createApp, type StoreView } from "../src/server/app.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { VoiceHub } from "../src/server/voice.js";

const [out, minutes = "5", port = "8787"] = process.argv.slice(2);
if (!out) throw new Error("usage: local-call-hub.ts <out folder> [minutes] [port]");
const dir = resolve(out);
mkdirSync(dir, { recursive: true });

const config: HubConfig = { hiveName: "local", studioName: "local", projects: [] };
const env: HubEnv = { port: Number(port), baseUrl: `http://127.0.0.1:${port}`, dbPath: ":memory:", githubToken: "x", githubClientId: "x", githubClientSecret: "x", sessionSecret: randomBytes(32).toString("hex"), devUser: null, settledFixture: null, production: false, voiceToken: null, discordToken: null, discordGuildId: null };
const db = new HubDb(":memory:").raw;
const log = (line: string) => console.log(`hub: ${line}`);
const game = new CallGame({ db, projects: () => [{ id: "match3" }], log });
const screen = new CallScreen({ db, dir, game, log });
game.attachScreen(screen);
const notes = new CallNotes({ repo: "local/notes", tab: "studio", verify: async () => "local", isMember: async () => ({ ok: true, value: true }), projects: () => [], github: {} as never, summarize: async () => "", db, game, log });
const app = createApp({
  config,
  env,
  store: { allowedHandles: () => new Set(["local"]) } as unknown as StoreView,
  voice: new VoiceHub({ chat: new HubDb(":memory:").chat, token: null, weekly: () => new Map(), context: () => { throw new Error("none"); } }),
  calls: notes,
  callGame: game,
  callScreen: screen,
});

const base = Date.now();
const opened = await app.request("/calls/live", { method: "POST", body: JSON.stringify({ id: "local-call", clientNow: base }), headers: { "Content-Type": "application/json", Authorization: "GitHub local" } });
const { code } = (await opened.json()) as { code: string };
const server = serve({ fetch: app.fetch, port: Number(port), hostname: "127.0.0.1" });
console.log(`CODE ${code} on http://127.0.0.1:${port}`);

function finish(): void {
  server.close();
  console.log("events:", JSON.stringify(screen.join("local-call", base, Date.now() - base)));
  console.log(`call began ${new Date(base).toISOString()} (${base})`);
  for (const r of db.prepare("SELECT id, seq, call_at, dur, bytes, type FROM call_screen WHERE state = 'stored' ORDER BY call_at").all()) console.log("segment", JSON.stringify(r));
  process.exit(0);
}
process.on("SIGINT", finish);
setTimeout(finish, Number(minutes) * 60_000);
