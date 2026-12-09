// `hive token` (#426): make a long-lived Claude sign-in for an account so its sign-in never expires on a schedule.
// `claude setup-token` signs in through the browser and prints a token that lasts a year. This runs it with the
// account's CLAUDE_CONFIG_DIR, takes the token out of its output without ever showing it, proves it with one real call,
// and stores it on this machine only (io/tokenstore.ts). Sessions and chat asks then run with it as
// CLAUDE_CODE_OAUTH_TOKEN (sessionTokenEnv). The token is never printed, logged, sent to the hub or put in a command line.
import { configDirEnv } from "./configdir.js";
import { getToken, LOGIN_RE, putToken, tokenCommand, tokenMeta, TOKEN_RE } from "./io/tokenstore.js";
import type { Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { err, ok, type Result } from "./result.js";
import type { MachineAccount } from "./shared/config.js";


// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const PIECE = /sk-ant-[A-Za-z0-9_-]+/;
const CONTINUATION = /^[A-Za-z0-9_-]+$/;
const looksLikeToken = /sk-ant-/;

/** replace anything that looks like a Claude token (and `known`, when given) with [token] */
export function scrub(text: string, known?: string | null): string {
  let t = text;
  if (known) t = t.split(known).join("[token]");
  return t.replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "[token]");
}

/**
 * Splits what `claude setup-token` writes into the lines safe to show the person and the token pieces. Output arrives
 * in arbitrary chunks and a long token may wrap, so only complete lines are shown, except a trailing prompt; a line
 * holding the token, and the lines of token characters right after it, are held back, never shown.
 */
export class SetupOutput {
  private buf = "";
  private inToken = false;
  /** the first piece of the token and any wrapped continuation lines, in order */
  readonly pieces: string[] = [];
  constructor(private readonly show: (line: string) => void) {}

  private line(raw: string): void {
    const l = raw.replace(ANSI, "").replace(/\r/g, "").trim();
    if (looksLikeToken.test(l)) {
      const m = PIECE.exec(l);
      if (m && this.pieces.length === 0) this.pieces.push(m[0]);
      this.inToken = true;
      return;
    }
    if (this.inToken && this.pieces.length > 0 && CONTINUATION.test(l)) {
      this.pieces.push(l);
      return;
    }
    this.inToken = false;
    if (l) this.show(l);
  }

  feed(chunk: string): void {
    // carriage returns go first: a "\r\n" split across two chunks must not read as a blank line between a wrapped token's lines
    this.buf += chunk.replace(/\r/g, "");
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const raw = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      this.line(raw);
    }
    // a prompt with no newline yet ("Paste code here: ") must reach the person; a half-seen token must not
    const tail = this.buf.replace(ANSI, "");
    if (/[:?>] $/.test(tail) && !looksLikeToken.test(tail)) {
      this.show(tail.trim());
      this.buf = "";
    }
  }

  end(): void {
    if (this.buf) this.line(this.buf);
    this.buf = "";
  }

  /** the token candidates, shortest first: the first piece alone, then with each following line added */
  candidates(): string[] {
    const out: string[] = [];
    let acc = "";
    for (const piece of this.pieces) {
      acc += piece;
      if (TOKEN_RE.test(acc)) out.push(acc);
    }
    return out;
  }
}

/** one real call with the token, the way a session makes it: proves the token authenticates (a cut-off one does not) */
async function works(io: Io, a: MachineAccount, token: string): Promise<boolean> {
  const r = await io.run("claude", ["-p", "Reply with the single word OK.", "--tools", "", "--max-turns", "1", "--permission-mode", "default", "--setting-sources", "user"], {
    env: { ...configDirEnv(io, a.claudeConfigDir), CLAUDE_CODE_OAUTH_TOKEN: token, ANTHROPIC_API_KEY: "" },
    timeoutMs: 120_000,
  });
  return r.ok && r.value.code === 0;
}

export interface SetupTokenOptions {
  say: (line: string) => void;
}

/** sign in, take the token, prove it, store it; the result is the estimated end date */
export async function setupToken(io: Io, p: Paths, a: MachineAccount, o: SetupTokenOptions): Promise<Result<number>> {
  if (!LOGIN_RE.test(a.login)) return err(`${a.login} is not a GitHub login`);
  o.say(`Signing ${a.login} in for a year. Your browser opens: sign in as the Claude account ${a.login} uses, and allow it. The token is kept on this machine only and never shown.`);
  const out = new SetupOutput(o.say);
  const run = await io.capture("claude", ["setup-token"], {
    env: configDirEnv(io, a.claudeConfigDir),
    dropEnvPrefix: "CLAUDE",
    onOut: (c) => out.feed(c),
  });
  out.end();
  if (!run.ok) return err(`could not run claude setup-token: ${run.error}`);
  const candidates = out.candidates();
  if (run.value !== 0 || candidates.length === 0) return err(`claude setup-token ${run.value === 0 ? "gave no token" : `exited ${run.value}`}: nothing was stored. Run \`${tokenCommand(a.login)}\` again.`);
  let good: string | null = null;
  for (const c of candidates)
    if (await works(io, a, c)) {
      good = c;
      break;
    }
  if (good === null) return err(`the token claude setup-token gave did not sign in, so it was not stored. Run \`${tokenCommand(a.login)}\` again.`);
  const stored = await putToken(io, p, a.login, good);
  if (!stored.ok) return err(`${stored.error}: nothing was recorded`);
  return ok(stored.value.endsAt);
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The login `hive token` works on: the one named (`hive token sam`, or `--account sam`), else the machine's active gh
 * login. Two different logins named is an error: the hive never guesses which account to sign in.
 */
export async function tokenLogin(args: string[], activeGh: () => Promise<Result<string>>): Promise<Result<string>> {
  const named: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--account") {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) return err("--account needs a login");
      named.push(v);
    } else if (!a.startsWith("--")) named.push(a);
  }
  if (new Set(named.map((n) => n.toLowerCase())).size > 1) return err(`one login at a time, not ${named.join(" and ")}`);
  return named.length > 0 ? ok(named[0]!) : activeGh();
}

/** the answer to "Save a long-lived Claude sign-in for <login>? [Y/n]": Enter, y or yes; anything else is no */
export const saysYes = (answer: string) => ["", "y", "yes"].includes(answer.trim().toLowerCase());

/** `hive token` for one account: what to print */
export async function tokenCommandRun(io: Io, p: Paths, a: MachineAccount, say: (l: string) => void): Promise<Result<void>> {
  const r = await setupToken(io, p, a, { say });
  if (!r.ok) return err(r.error);
  say(`${a.login}: long-lived sign-in stored on this machine, ends about ${day(r.value)}. Sessions and chat use it from their next run. (Re-running replaces it; the old one stays valid at Anthropic until revoked in Claude settings.)`);
  return ok(undefined);
}

/**
 * The environment a Claude run for `a` gets for its long-lived token: CLAUDE_CODE_OAUTH_TOKEN when one is stored, and
 * nothing when none is (the run uses the account's normal login). `problem` says, without the token, why a stored one
 * could not be used; the run then falls back to the normal login.
 */
export async function sessionTokenEnv(io: Io, p: Paths, login: string): Promise<{ env: Record<string, string>; token: string | null; problem: string | null }> {
  const t = await getToken(io, p, login);
  if (!t.ok) return { env: {}, token: null, problem: t.error };
  if (t.value === null) return { env: {}, token: null, problem: null };
  return { env: { CLAUDE_CODE_OAUTH_TOKEN: t.value }, token: t.value, problem: null };
}

/** whether the account has a long-lived token recorded (not its secret) */
export const hasToken = (io: Io, p: Paths, login: string) => {
  const m = tokenMeta(io, p, login);
  return m.ok && m.value !== null;
};
