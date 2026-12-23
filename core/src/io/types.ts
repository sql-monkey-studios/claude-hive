// The injected I/O layer (spec module 1). Every module touches the outside world only through an `Io`, so every
// module is tested with the fake in ./fake.ts. Nothing here throws: failures come back as Result errors.
import { join } from "node:path";
import type { Result } from "../result.js";

export type Platform = "darwin" | "linux" | "win32";

export interface RunOutput {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** default 60 s; a command that runs longer is killed and reported as an error */
  timeoutMs?: number;
  input?: string;
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** stdout and stderr are appended here */
  logFile: string;
  /** inherited variables starting with this are not passed on (a session must not inherit CLAUDE* from its parent) */
  dropEnvPrefix?: string;
}

export interface CaptureOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** inherited variables starting with this are not passed on */
  dropEnvPrefix?: string;
  onOut: (chunk: string) => void;
  /** default 10 minutes (a browser sign-in) */
  timeoutMs?: number;
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  command: string;
}

export interface Io {
  platform: Platform;
  home: string;
  now(): number;
  /** this process's pid */
  pid: number;

  readFile(path: string): Result<string>;
  /** the last `bytes` bytes of a file as text (its first line may be cut): a bounded read for logs that grow */
  tail(path: string, bytes: number): Result<string>;
  writeFile(path: string, data: string): Result<void>;
  /** write a secret: its folder 0700 and the file 0600 from the moment it exists (Windows: the user's own folder); replaces the file */
  writeSecret(path: string, data: string): Result<void>;
  exists(path: string): boolean;
  mkdirp(path: string): Result<void>;
  remove(path: string): Result<void>;
  list(dir: string): Result<string[]>;
  /** move a file or folder; replaces a link at `to` */
  rename(from: string, to: string): Result<void>;
  /** make `path` a link to the folder `target` (a symlink; a junction on Windows, which needs no admin rights) */
  link(target: string, path: string): Result<void>;
  /** the folder a link points to */
  readLink(path: string): Result<string>;

  /** run to completion. A non-zero exit is NOT an error here (see RunOutput.code); not being able to run it is. */
  run(cmd: string, args: string[], opts?: RunOptions): Promise<Result<RunOutput>>;
  /**
   * run a child that needs the person at the terminal (stdin is theirs) and hand its stdout and stderr, as they arrive
   * in chunks, to `onOut` instead of the screen. Resolves with the exit code (null when killed by a signal).
   */
  capture(cmd: string, args: string[], opts: CaptureOptions): Promise<Result<number | null>>;
  /** start a detached long-running child */
  spawn(cmd: string, args: string[], opts: SpawnOptions): Result<{ pid: number }>;
  /** start a child and get its exit code (null when killed by a signal) when it ends; kill(pid) ends its whole group */
  start(cmd: string, args: string[], opts: SpawnOptions): Result<{ pid: number; exited: Promise<number | null> }>;
  /** wait; the only sleep the core uses, so tests can skip time */
  sleep(ms: number): Promise<void>;
  alive(pid: number): boolean;
  kill(pid: number): Result<void>;
  /**
   * end a process and everything under it, whatever process groups they lead (#636): SIGTERM, then SIGKILL for what is
   * left (Windows: forced at once). Never this process or one above it (Windows checks this one and its parent). With `expect`, a `pid` whose command line lacks
   * one of those words is left alone: a recorded pid may have been reused. Synchronous: stopAll runs from a signal handler.
   */
  killTree(pid: number, expect?: string[]): Result<void>;
  processes(): Promise<Result<ProcessInfo[]>>;
  /** an HTTP request; any status comes back as a value, only not reaching the server is an error */
  http(url: string, req: HttpRequest): Promise<Result<{ status: number; body: string; /** lower-cased names */ headers: Record<string, string> }>>;
}

export interface HttpRequest {
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  /** default 15 s */
  timeoutMs?: number;
}

/** run and require exit 0; the error carries stderr */
export async function runOk(io: Io, cmd: string, args: string[], opts?: RunOptions): Promise<Result<string>> {
  const r = await io.run(cmd, args, opts);
  if (!r.ok) return r;
  if (r.value.code !== 0) {
    const why = (r.value.stderr || r.value.stdout).trim().split("\n").slice(-3).join(" | ");
    return { ok: false, error: `${cmd} ${args.slice(0, 3).join(" ")} exited ${r.value.code}${why ? `: ${why}` : ""}` };
  }
  return { ok: true, value: r.value.stdout };
}

/** a leading byte-order mark, which Windows PowerShell writes and JSON.parse rejects (it stopped the whole hive, 2026-12-07) */
export const stripBom = (s: string) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);

/** a config dir as written in machine.json: `~`, `~/x` and `~\\x` mean the home dir */
export const expandHome = (io: Io, d: string) => (d === "~" || d.startsWith("~/") || d.startsWith("~\\") ? join(io.home, d.slice(1)) : d);

export function readJson<T = unknown>(io: Io, path: string): Result<T> {
  const r = io.readFile(path);
  if (!r.ok) return r;
  try {
    return { ok: true, value: JSON.parse(stripBom(r.value)) as T };
  } catch (e) {
    return { ok: false, error: `${path}: not valid JSON (${e instanceof Error ? e.message : String(e)})` };
  }
}

export function writeJson(io: Io, path: string, value: unknown): Result<void> {
  return io.writeFile(path, JSON.stringify(value, null, 2) + "\n");
}
