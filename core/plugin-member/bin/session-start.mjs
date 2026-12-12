// The member plugin's session-start hook. All the logic is in the installed release (core/src/memberhook.ts), so the hook
// always matches the release the machine runs; this launcher only finds it. It prints nothing, and exits 0, whenever
// Claude Hive is not installed here: a hook must never get in the way of a session.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const cli = join(homedir(), ".claude-hive", "current", "core", "dist", "cli.js");
if (existsSync(cli)) {
  // stdout is passed on only when the command succeeded: an installed release that has no member-hook prints its usage text
  const r = spawnSync(process.execPath, [cli, "member-hook"], { stdio: ["inherit", "pipe", "ignore"], timeout: 25_000, encoding: "utf8" });
  if (!r.error && r.status === 0 && r.stdout) process.stdout.write(r.stdout);
}
process.exit(0);
