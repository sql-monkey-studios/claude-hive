// The member plugin's confirmation hook for `hive decide` (#564), a PreToolUse hook on Bash and PowerShell. All the logic is in the installed
// release (core/src/decideconfirm.ts, run as `hive decide-confirm`), so it always matches the release the machine runs; this
// launcher only finds it. It runs before every Bash call of every session, so a call that is nothing like `hive decide` (the word
// `decide` with `hive` or `cli.js`) ends here, with no output, before any other process starts. When the call does look like one and
// the release cannot be reached or fails, the answer is a refusal to run it unconfirmed (never a silent pass).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

let raw = "";
try {
  raw = readFileSync(0, "utf8");
} catch {
  // no stdin: nothing to judge
}
let cmd = raw;
let mode = "default";
try {
  const call = JSON.parse(raw);
  cmd = typeof call?.tool_input?.command === "string" ? call.tool_input.command : "";
  if (typeof call?.permission_mode === "string") mode = call.permission_mode;
} catch {
  // not JSON: the text itself is tested, so a decide-looking call is never passed unseen
}
// read as bash reads it (quotes and backslashes dropped: `hive de\cide`, `hive "dec"ide`); core/src/decideconfirm.ts mayDecide is the twin
const text = cmd.replace(/\\\r?\n/g, "").replace(/[\\'"]/g, "");
if (!(/\bdecide\b/i.test(text) && /hive|cli\.js/i.test(text))) process.exit(0);

const cli = join(homedir(), ".claude-hive", "current", "core", "dist", "cli.js");
if (existsSync(cli)) {
  const r = spawnSync(process.execPath, [cli, "decide-confirm"], { input: raw, stdio: ["pipe", "pipe", "ignore"], timeout: 8_000, encoding: "utf8" });
  if (!r.error && r.status === 0) {
    if (r.stdout) process.stdout.write(r.stdout);
    process.exit(0);
  }
}
// The call looks like `hive decide` and nobody could judge it: ask, or deny where an ask would not stop for the member
const decision = ["default", "acceptEdits", "plan"].includes(mode) ? "ask" : "deny";
process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
      permissionDecisionReason: "This command looks like `hive decide` and the installed Claude Hive release could not check it (run `hive upgrade`). Allow it only if you chose this answer yourself.",
    },
  }) + "\n",
);
process.exit(0);
