import { execFile, spawn as nodeSpawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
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
        // an existing file keeps its mode, and a linked one stays linked: the write goes to what the link points to (a
        // person's settings.json may be 0600, or a link into their dotfiles, #579)
        let target = p;
        let mode: number | undefined;
        if (existsSync(p)) {
          target = realpathSync(p);
          mode = statSync(target).mode & 0o777;
        } else {
          // a link whose target is not there yet stays a link too
          try {
            target = resolve(dirname(p), readlinkSync(p));
          } catch {
            /* not a link: a new file */
          }
        }
        // write then rename, so a reader never sees half a file
        const tmp = `${target}.tmp-${process.pid}`;
        try {
          writeFileSync(tmp, data, mode === undefined ? undefined : { mode });
          if (mode !== undefined) chmodSync(tmp, mode);
          renameSync(tmp, target);
        } catch (e) {
          // a temp file left behind would keep its mode and could block the next write
          rmSync(tmp, { force: true });
          throw e;
        }
      }, `write ${p}`),
    writeSecret: (p, data) =>
      attempt(() => {
        const dir = dirname(p);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (process.platform !== "win32") chmodSync(dir, 0o700);
        // created 0600 (a tmp name per process), so the secret is never readable by others, not even briefly
        const tmp = `${p}.tmp-${process.pid}`;
        writeFileSync(tmp, data, { mode: 0o600 });
        if (process.platform !== "win32") chmodSync(tmp, 0o600);
        renameSync(tmp, p);
      }, `write secret ${p}`),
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

    capture: (cmd, args, opts) =>
      new Promise((resolve) => {
        const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !opts.dropEnvPrefix || !k.startsWith(opts.dropEnvPrefix)));
        let child;
        try {
          child = nodeSpawn(cmd, args, { cwd: opts.cwd, env: { ...inherited, ...opts.env }, stdio: ["inherit", "pipe", "pipe"], windowsHide: true });
        } catch (e) {
          resolve(err(`capture ${cmd}: ${errorText(e)}`));
          return;
        }
        const timer = setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs ?? 600_000);
        child.stdout?.setEncoding("utf8").on("data", opts.onOut);
        child.stderr?.setEncoding("utf8").on("data", opts.onOut);
        child.on("error", (e) => {
          clearTimeout(timer);
          resolve(err(`${cmd}: ${e.message}`));
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve(ok(code));
        });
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
        return ok({ status: res.status, body: await res.text(), headers: Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v])) });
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
