import { execFile, spawn as nodeSpawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { err, errorText, ok, type Result } from "../result.js";
import type { Io, Platform, ProcessInfo, RunOptions, RunOutput, SpawnOptions } from "./types.js";

function attempt<T>(f: () => T, what: string): Result<T> {
  try {
    return ok(f());
  } catch (e) {
    return err(`${what}: ${errorText(e)}`);
  }
}

export function realIo(): Io {
  const platform = process.platform as Platform;
  const io: Io = {
    platform,
    home: homedir(),
    pid: process.pid,
    now: () => Date.now(),

    readFile: (p) => attempt(() => readFileSync(p, "utf8"), `read ${p}`),
    tail: (p, bytes) =>
      attempt(() => {
        // the last `bytes` bytes of a file (its first line may be cut): a log that grows for days is never read whole
        const fd = openSync(p, "r");
        try {
          const size = fstatSync(fd).size;
          const from = Math.max(0, size - bytes);
          const buf = Buffer.alloc(size - from);
          let got = 0;
          while (got < buf.length) {
            const n = readSync(fd, buf, got, buf.length - got, from + got);
            if (n === 0) break;
            got += n;
          }
          return buf.subarray(0, got).toString("utf8");
        } finally {
          closeSync(fd);
        }
      }, `read the end of ${p}`),
    writeFile: (p, data) =>
      attempt(() => {
        mkdirSync(dirname(p), { recursive: true });
        // write then rename, so a reader never sees half a file
        const tmp = `${p}.tmp-${process.pid}`;
        writeFileSync(tmp, data);
        renameSync(tmp, p);
      }, `write ${p}`),
    exists: (p) => existsSync(p),
    mkdirp: (p) => attempt(() => void mkdirSync(p, { recursive: true }), `mkdir ${p}`),
    // Windows keeps a file locked for a moment after the process holding it is stopped (EBUSY/EPERM), so retry
    remove: (p) => attempt(() => rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }), `remove ${p}`),
    list: (d) => attempt(() => readdirSync(d), `list ${d}`),
    rename: (from, to) =>
      attempt(() => {
        // Windows cannot rename over an existing junction; elsewhere the rename replaces the link in one step
        if (process.platform === "win32" && existsSync(to)) rmSync(to, { recursive: false, force: true });
        renameSync(from, to);
      }, `rename ${from} to ${to}`),
    link: (target, path) => attempt(() => symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir"), `link ${path} to ${target}`),
    readLink: (path) => attempt(() => readlinkSync(path), `read link ${path}`),

    run: (cmd, args, opts: RunOptions = {}) =>
      new Promise((resolve) => {
        const child = execFile(
          cmd,
          args,
          {
            cwd: opts.cwd,
            env: { ...process.env, ...opts.env },
            timeout: opts.timeoutMs ?? 60_000,
            maxBuffer: 64 * 1024 * 1024,
            windowsHide: true,
          },
          (e, stdout, stderr) => {
            if (e && typeof e.code !== "number") {
              const why = e.killed ? `timed out after ${(opts.timeoutMs ?? 60_000) / 1000}s` : e.message;
              resolve(err(`${cmd}: ${why}`));
              return;
            }
            const out: RunOutput = { code: e ? Number(e.code) : 0, stdout: String(stdout), stderr: String(stderr) };
            resolve(ok(out));
          },
        );
        if (opts.input !== undefined) child.stdin?.end(opts.input);
      }),

    spawn: (cmd, args, opts: SpawnOptions) =>
      attempt(() => {
        mkdirSync(dirname(opts.logFile), { recursive: true });
        const fd = openSync(opts.logFile, "a");
        const child = nodeSpawn(cmd, args, {
          cwd: opts.cwd,
          env: { ...process.env, ...opts.env },
          stdio: ["ignore", fd, fd],
          detached: platform !== "win32",
          windowsHide: true,
        });
        closeSync(fd);
        if (child.pid === undefined) throw new Error(`could not start ${cmd}`);
        child.unref();
        return { pid: child.pid };
      }, `spawn ${cmd}`),

    start: (cmd, args, opts: SpawnOptions) =>
      attempt(() => {
        mkdirSync(dirname(opts.logFile), { recursive: true });
        const fd = openSync(opts.logFile, "a");
        const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !opts.dropEnvPrefix || !k.startsWith(opts.dropEnvPrefix)));
        const child = nodeSpawn(cmd, args, {
          cwd: opts.cwd,
          env: { ...inherited, ...opts.env },
          stdio: ["ignore", fd, fd],
          detached: platform !== "win32",
          windowsHide: true,
        });
        closeSync(fd);
        if (child.pid === undefined) throw new Error(`could not start ${cmd}`);
        const exited = new Promise<number | null>((res) => {
          child.on("exit", (code) => res(code));
          child.on("error", () => res(null));
        });
        return { pid: child.pid, exited };
      }, `start ${cmd}`),
    sleep: (ms) => new Promise((res) => setTimeout(res, ms)),

    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        // EPERM: it exists but belongs to someone else
        return (e as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    kill: (pid) =>
      attempt(() => {
        try {
          // the whole process group where we made one (spawn is detached on unix)
          process.kill(platform === "win32" ? pid : -pid, "SIGTERM");
        } catch {
          process.kill(pid, "SIGTERM");
        }
      }, `kill ${pid}`),

    http: async (url, req) => {
      try {
        const res = await fetch(url, { method: req.method, headers: req.headers, body: req.body, signal: AbortSignal.timeout(req.timeoutMs ?? 15_000) });
        return ok({ status: res.status, body: await res.text() });
      } catch (e) {
        return err(`${req.method} ${new URL(url).host}: ${errorText(e)}`);
      }
    },

    processes: async () => {
      if (platform === "win32") {
        const r = await io.run("powershell", [
          "-NoProfile",
          "-Command",
          "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CommandLine)\" }",
        ]);
        if (!r.ok) return r;
        if (r.value.code !== 0) return err(`process list failed: ${r.value.stderr.trim()}`);
        return ok(parseTabbed(r.value.stdout));
      }
      const r = await io.run("ps", ["-axo", "pid=,ppid=,command="]);
      if (!r.ok) return r;
      if (r.value.code !== 0) return err(`ps failed: ${r.value.stderr.trim()}`);
      const list: ProcessInfo[] = [];
      for (const line of r.value.stdout.split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (m) list.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] ?? "" });
      }
      return ok(list);
    },
  };
  return io;
}

function parseTabbed(text: string): ProcessInfo[] {
  const list: ProcessInfo[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [pid, ppid, ...rest] = line.split("\t");
    if (pid && /^\d+$/.test(pid)) list.push({ pid: Number(pid), ppid: Number(ppid), command: rest.join("\t") });
  }
  return list;
}
