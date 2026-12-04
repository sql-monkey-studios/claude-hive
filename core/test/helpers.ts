import { join } from "node:path";
import { fakeIo, out, type FakeIo } from "../src/io/fake.js";
import { paths } from "../src/paths.js";

export const HOME = "/home/me";
export const P = paths(HOME);
export const HIVE = "acme/acme-hive";
export const PROJ = "acme/game";

export function machineJson(hives = [HIVE]) {
  return JSON.stringify({ version: 1, machineId: "m-1", accounts: [{ login: "alice", claudeConfigDir: "~/.claude", hives }] });
}

export function hiveFiles(over: Record<string, string> = {}): Record<string, string> {
  const dir = P.config(HIVE);
  return {
    [join(dir, ".git", "HEAD")]: "ref: refs/heads/main",
    [join(dir, "hive.json")]: JSON.stringify({ name: "Acme", hubUrl: "https://hub.example", release: "v2.0.0", autoUpgrade: false }),
    [join(dir, "projects.json")]: JSON.stringify([{ repo: PROJ }]),
    [join(dir, "accounts", "alice.json")]: JSON.stringify({ succession: 1 }),
    ...over,
  };
}

/** a machine with no old system and a healthy git/gh world; tests override single answers with longer prefixes */
export function world(files: Record<string, string> = {}): FakeIo {
  const io = fakeIo({ home: HOME, files: { [P.machineFile]: machineJson(), ...files } });
  io.on("screen -ls", out("No Sockets found", 1))
    .on("crontab -l", out("", 1, "crontab: no crontab for me"))
    .on("launchctl list", out("PID\tStatus\tLabel\n-\t0\tdev.claude-hive.daemon\n"))
    .on("gh auth status", out("github.com\n  ✓ Logged in to github.com account alice (keyring)\n"))
    .on("gh auth token --user alice", out("tok-alice\n"))
    .on("gh api repos/acme/acme-hive", out("{}"))
    .on("gh api repos/tkneeland/claude-hive/git/ref/tags/", out("{}"))
    .on(`gh api repos/${PROJ} --jq .permissions.push`, out("true\n"))
    .on(`gh api repos/${PROJ}/labels`, out("review-passed\nreview-blocked\nconflict-risk\nbug\n"))
    .on("git -C", (args) => {
      const cmd = args.slice(2).join(" ");
      if (cmd.startsWith("symbolic-ref")) return out("origin/main\n");
      if (cmd.startsWith("branch --show-current")) return out("main\n");
      if (cmd.startsWith("status")) return out("");
      if (cmd.startsWith("rev-parse")) return out("abc1234def\n");
      return out("");
    })
    .on("gh repo clone", (args) => {
      io.mkdirp(join(args[3]!, ".git"));
      return out("");
    });
  return io;
}
