import { join } from "node:path";
import { expandHome, type Io } from "./io/types.js";

/**
 * CLAUDE_CONFIG_DIR for an account, or nothing for the default ~/.claude: on macOS Claude Code keeps its login in a
 * keychain entry named after the config dir when the variable is set, so setting it to the default dir loses the
 * login the person made with a plain `claude` (2026-12-04: the first real session said "Not logged in").
 */
export function configDirEnv(io: Io, dir: string): Record<string, string> {
  const full = expandHome(io, dir).replace(/[\\/]+$/, "");
  return join(full) === join(io.home, ".claude") ? {} : { CLAUDE_CONFIG_DIR: full };
}
