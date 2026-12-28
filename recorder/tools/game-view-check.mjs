#!/usr/bin/env node
// Seeing the game (src/screen.mjs), for real but without Discord (#635): opens a small dummy game window for a few seconds, takes
// real pictures of it and asks the real `claude -p` about them. macOS and Windows, with Godot 4 (GODOT, else the one on the PATH).
// CI does not run it.
//   node tools/game-view-check.mjs        exit 0 pass, 1 fail
import { execFileSync, spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLocalAnswers } from "../src/local.mjs";

const FILES = {
  // the window is named like a studio game: that is what the bot looks for
  "project.godot": 'config_version=5\n[application]\nconfig/name="Match 3"\nrun/main_scene="res://main.tscn"\n[display]\nwindow/size/viewport_width=900\nwindow/size/viewport_height=600\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
  "main.tscn": '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Main" type="Node2D"]\nscript = ExtResource("1")\n',
  "main.gd": 'extends Node2D\nfunc _process(_d: float) -> void:\n\tqueue_redraw()\nfunc _draw() -> void:\n\tdraw_rect(Rect2(60, 120, 300, 300), Color.RED if FileAccess.file_exists("res://red") else Color.BLUE)\n\tdraw_string(ThemeDB.fallback_font, Vector2(420, 280), "GOLD 4731", HORIZONTAL_ALIGNMENT_LEFT, -1, 64)\n',
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** on Windows the exe is named after its version and `godot` alone is not run; the _console one only if there is no other */
function findGodot() {
  if (process.env.GODOT || process.platform !== "win32") return process.env.GODOT ?? "godot";
  const found = (process.env.PATH ?? "").split(delimiter).flatMap((d) => {
    try {
      return readdirSync(d).filter((f) => /^godot.*\.exe$/i.test(f)).map((f) => join(d, f));
    } catch {
      return []; // a folder on the PATH that is not there
    }
  });
  return found.find((f) => !/console/i.test(f)) ?? found[0] ?? "godot";
}
const dir = await mkdtemp(join(tmpdir(), "hive-dummy-game-"));
for (const [name, text] of Object.entries(FILES)) await writeFile(join(dir, name), text);
const game = spawn(findGodot(), ["--path", dir], { stdio: "ignore" });
game.on("error", (e) => console.log(`could not open the dummy game: ${e.message}`));
/** Windows' _console.exe starts the game as a child of its own, which would stay open */
function closeGame() {
  if (process.platform !== "win32") return void game.kill();
  try {
    execFileSync("taskkill", ["/T", "/F", "/PID", String(game.pid)], { stdio: "ignore" });
  } catch {
    /* it has ended */
  }
}
const local = await openLocalAnswers({ hub: { gameNow: async () => ({ players: [], recent: [] }) }, callId: "check", viewer: { who: "Tester" }, log: (m) => console.log(`  [log] ${m}`) });
if (!local) {
  console.log("FAIL this computer cannot answer, so there is nothing to check: the log above says why");
  closeGame();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exit(1);
}
local.watch();
await wait(9_000);

let failed = 0;
/** `during` happens after they began to speak and before the bot reads the question */
async function check(question, want, { userId = "1", during } = {}) {
  const startAt = Date.now();
  await wait(1_500);
  await during?.();
  await wait(1_500);
  const asked = Date.now();
  const say = await local.ask({ speaker: "Tester", question, lines: [] }, { userId, startAt }).then((r) => r.say, (e) => `(${e.message})`);
  const ok = want.test(say);
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${Date.now() - asked} ms\n  Q ${question}\n  A ${say}`);
}
try {
  await check("How much gold do I have on my screen?", /4,?731/);
  await check("What colour was the square when I started talking, and what colour is it now?", /blue[\s\S]*red/i, { during: () => writeFile(join(dir, "red"), "") });
  // anyone in the call may ask
  await check("What does it say next to the square?", /4,?731/, { userId: "2" });
  await check("What colour is the square right now?", /can.?t see|cannot see|unable to see|not able to see/i, { during: async () => { closeGame(); await wait(12_000); } });
  local.close();
  await wait(4_000); // a picture being taken is finished and deleted
  // only macOS' tools write a picture to a file; on Windows it comes back from the helper and there is nothing to look for
  if (process.platform === "darwin") {
    const left = (await readdir(tmpdir())).filter((f) => f.startsWith("hive-look-"));
    if (left.length) failed++;
    console.log(`${left.length ? "FAIL" : "PASS"} no picture is left on disk`);
  }
} finally {
  local?.close();
  closeGame();
  // Windows gives the folder up a moment after the game has ended
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
process.exit(failed ? 1 : 0);
