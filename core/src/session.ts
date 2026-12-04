// The session runner (spec section 9, module 12, #329): one child per account per hive, running headless `claude -p`
// passes back to back. Lessons carried over from hive-at-headless.sh, hive-keepalive.sh and hive-pass.sh:
//  - a pass ends at PASS_MAX_MS (2 h), or when its prompt changes (config or rules moved on), so it never runs on stale rules
//    (#124); the whole process group is killed, so no child of claude survives the pass (2026-11-17: four loops at once);
//  - a pass that ends by itself in under SHORT_PASS_MS without the session saying it worked (`hive pass-done`) is a short
//    pass: claude exiting at once (CLI broke, 401, API down). A healthy idle pass also ends fast, so the done marker, not
//    the duration alone, decides (2026-12-02: three healthy idle passes dropped a working TM). SHORT_PASS_MAX in a row is
//    a crash loop: check A04 FAILs and the runner backs off instead of spinning;
//  - inherited CLAUDE* variables are dropped, so a runner started from inside a Claude session never inherits its config;
//  - the account's own gh login is the session's GitHub identity (no secret passing);
//  - a paused account runs no passes, and nothing runs without the hub's live state (machines never decide on their own).
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { HiveConfig } from "./config/schema.js";
import type { GhAs } from "./io/ghas.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { slugDir } from "./paths.js";
import type { Launcher, Live } from "./resolve.js";

export const PASS_MAX_MS = 2 * 3600_000;
export const CHECK_MS = 60_000;
export const SHORT_PASS_MS = 60_000;
export const SHORT_PASS_MAX = 3;
export const BETWEEN_PASSES_MS = 30_000;
export const BACKOFF_MAX_MS = 15 * 60_000;

export const sessionId = (hive: string, login: string) => `session:${hive}:${login}`;

export interface SessionState {
  passStartedAt: number | null;
  /** consecutive short passes */
  short: number;
  crashLoop: boolean;
  backoffMs: number;
  last: { endedAt: number; code: number | null; why: string | null; seconds: number } | null;
  /** why no pass is running right now, when none is */
  idleWhy: string | null;
}

export interface SessionFiles {
  state: string;
  done: string;
  prompt: string;
  log: string;
}

export function sessionFiles(p: Paths, hive: string, login: string): SessionFiles {
  const base = join(p.cache, `session.${slugDir(hive)}.${login}`);
  return { state: `${base}.json`, done: `${base}.done`, prompt: `${base}.prompt.md`, log: join(p.logs, `session.${slugDir(hive)}.${login}.log`) };
}

export function readSession(io: Io, f: SessionFiles): SessionState {
  const r = readJson<SessionState>(io, f.state);
  return r.ok && r.value ? r.value : { passStartedAt: null, short: 0, crashLoop: false, backoffMs: 0, last: null, idleWhy: null };
}

export interface PromptInput {
  login: string;
  hive: HiveConfig;
  live: Live | null;
  doneCmd: string;
}

/** the appended system prompt for one pass. The hive's standing rules come from the plugin (#330); this is the pass context. */
export function buildPrompt(i: PromptInput): string {
  const role = i.live?.tm?.login === i.login ? "triagemaster" : "developer";
  const projects = i.hive.projects
    .map((p, n) => `${n + 1}. ${p.repo}${p.paused ? " (paused: no work)" : ""}${Object.keys(p.rules).length ? `\n   project rules: ${Object.entries(p.rules).map(([k, v]) => `${k}: ${v}`).join("; ")}` : ""}`)
    .join("\n");
  return [
    `You are the Claude Hive session for account ${i.login} in the hive "${i.hive.settings.name}" (${i.hive.id}). Your role this pass: ${role}.`,
    `You run headless and unattended: nobody can answer a question menu, so never use AskUserQuestion. Ask in a GitHub comment or on the hub instead, and keep working on other things meanwhile.`,
    `Projects, in priority order (work the highest-priority ready ticket first; a higher priority anywhere beats rank):\n${projects}`,
    `Each project's main checkout is under ./projects/ and is never worked in: make a git worktree under ./work/${i.login}/ for every ticket.`,
    `End every pass, including one with nothing to do, by running \`${i.doneCmd}\`. It tells the runner the pass worked, so a short idle pass is never counted as a crash.`,
  ].join("\n\n");
}

export const fingerprint = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

export interface LoopOptions {
  hive: string;
  login: string;
  /** where the session runs: the hive's folder (projects/ and work/ under it) */
  cwd: string;
  claudeConfigDir: string;
  pluginDir: string;
  /** the `hive` command line, for `hive pass-done` */
  cliCmd: string[];
  gh: GhAs;
  /** reads the current config and live state before every pass and every check; null config = do not run */
  current: () => { hive: HiveConfig | null; live: Live | null; why: string | null };
  log: (s: string) => void;
  /** tests: stop after this many passes */
  maxPasses?: number;
}

const expandHome = (io: Io, d: string) => (d.startsWith("~") ? join(io.home, d.slice(1)) : d);

export async function runSessionLoop(io: Io, p: Paths, o: LoopOptions): Promise<void> {
  const f = sessionFiles(p, o.hive, o.login);
  let passes = 0;
  for (;;) {
    if (o.maxPasses !== undefined && passes >= o.maxPasses) return;
    const st = readSession(io, f);
    const cur = o.current();
    if (!cur.hive || cur.why) {
      st.idleWhy = cur.why ?? "config unreadable";
      writeJson(io, f.state, st);
      await io.sleep(CHECK_MS);
      continue;
    }
    if (st.backoffMs > 0) {
      st.idleWhy = `backing off ${Math.round(st.backoffMs / 1000)} s after ${st.short} short pass(es)`;
      writeJson(io, f.state, st);
      await io.sleep(st.backoffMs);
    }
    const doneCmd = [...o.cliCmd, "pass-done", o.hive, o.login].map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(" ");
    const prompt = buildPrompt({ login: o.login, hive: cur.hive, live: cur.live, doneCmd });
    const fp0 = fingerprint(prompt);
    const wrote = io.writeFile(f.prompt, prompt);
    if (!wrote.ok) {
      st.idleWhy = `cannot write the prompt: ${wrote.error}`;
      writeJson(io, f.state, st);
      await io.sleep(CHECK_MS);
      continue;
    }
    const ghEnv = await o.gh.envFor(o.login);
    if (!ghEnv.ok) {
      st.idleWhy = `no GitHub login for ${o.login} on this machine: ${ghEnv.error}`;
      writeJson(io, f.state, st);
      await io.sleep(CHECK_MS);
      continue;
    }
    const startedAt = io.now();
    st.passStartedAt = startedAt;
    st.idleWhy = null;
    writeJson(io, f.state, st);
    const run = io.start(
      "claude",
      ["-p", "Start your pass now.", "--append-system-prompt-file", f.prompt, "--plugin-dir", o.pluginDir, "--dangerously-skip-permissions"],
      {
        cwd: o.cwd,
        logFile: f.log,
        dropEnvPrefix: "CLAUDE",
        env: { ...ghEnv.value, CLAUDE_CONFIG_DIR: expandHome(io, o.claudeConfigDir), HIVE_SESSION: sessionId(o.hive, o.login) },
      },
    );
    passes++;
    let code: number | null = null;
    let why: string | null = null;
    if (!run.ok) {
      code = -1;
      o.log(`session ${o.login}: could not start claude: ${run.error}`);
    } else {
      let ended = false;
      run.value.exited.then((c) => {
        ended = true;
        code = c;
      });
      // let an exit that already happened register before the first check (claude that dies on start)
      await Promise.resolve();
      while (!ended) {
        await Promise.race([run.value.exited, io.sleep(CHECK_MS)]);
        if (ended) break;
        if (io.now() - startedAt >= PASS_MAX_MS) why = `pass reached the ${PASS_MAX_MS / 3600_000} h cap`;
        else {
          const now = o.current();
          if (now.why) why = `stopping: ${now.why}`;
          else if (now.hive && fingerprint(buildPrompt({ login: o.login, hive: now.hive, live: now.live, doneCmd })) !== fp0) why = "the hive's config or role changed";
        }
        if (why) {
          o.log(`session ${o.login}: ending pass: ${why}`);
          io.kill(run.value.pid);
          code = await run.value.exited;
          break;
        }
      }
    }
    const endedAt = io.now();
    const seconds = Math.round((endedAt - startedAt) / 1000);
    const doneAt = readJson<number>(io, f.done);
    const worked = doneAt.ok && typeof doneAt.value === "number" && doneAt.value >= startedAt;
    const s = readSession(io, f);
    if (endedAt - startedAt < SHORT_PASS_MS && !why && !worked) {
      s.short += 1;
      s.backoffMs = Math.min(BACKOFF_MAX_MS, BETWEEN_PASSES_MS * 2 ** s.short);
      o.log(`session ${o.login}: short pass #${s.short} (${seconds} s, exit ${code}): claude is exiting at once`);
    } else {
      s.short = 0;
      s.backoffMs = 0;
    }
    s.crashLoop = s.short >= SHORT_PASS_MAX;
    s.passStartedAt = null;
    s.last = { endedAt, code, why, seconds };
    s.idleWhy = "between passes";
    writeJson(io, f.state, s);
    await io.sleep(BETWEEN_PASSES_MS);
  }
}

/** `hive pass-done <hive> <login>`: the session says this pass worked */
export function markDone(io: Io, p: Paths, hive: string, login: string) {
  return writeJson(io, sessionFiles(p, hive, login).done, io.now());
}

/** one session runner per account serving the hive, unless paused; none without the hub's live state */
export function sessionLauncher(node: string, cli: string): Launcher {
  return (ctx) => {
    if (!ctx.live) return [];
    return ctx.accounts
      .filter((a) => !ctx.hive.accounts[a]?.paused)
      .map((a) => ({ id: sessionId(ctx.hive.id, a), kind: "session", hive: ctx.hive.id, account: a, cmd: node, args: [cli, "session", ctx.hive.id, a] }));
  };
}
