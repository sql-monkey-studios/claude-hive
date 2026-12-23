import { execFile, execFileSync, spawn as nodeSpawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { err, errorText, ok, type Result } from "../result.js";
import { stripBom, type Io, type Platform, type ProcessInfo, type RunOptions, type RunOutput, type SpawnOptions } from "./types.js";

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
    killTree: (pid, expect) =>
      attempt(() => {
        // a word the OS may have quoted or re-wrapped cannot be looked for in a command line
        const words = (expect ?? []).filter((w) => !/[\s"']/.test(w));
        if (platform === "win32") killWindowsTree(pid, words);
        else killUnixTree(pid, words);
      }, `kill the process tree of ${pid}`),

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
          // one line per process (#636): a pass's start message holds newlines and comes before the flag that names it
          "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CommandLine -replace '[\\r\\n]+', ' ')\" }",
        ]);
        if (!r.ok) return r;
        if (r.value.code !== 0) return err(`process list failed: ${r.value.stderr.trim()}`);
        return ok(parseTabbed(stripBom(r.value.stdout)));
      }
      // whole lines and whole paths (#636): see psEnv
      const r = await io.run("ps", ["-axwwo", "pid=,ppid=,command="], { env: psEnv() });
      if (!r.ok) return r;
      if (r.value.code !== 0) return err(`ps failed: ${r.value.stderr.trim()}`);
      const list: ProcessInfo[] = [];
      for (const line of r.value.stdout.split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/s.exec(line);
        if (m) list.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] ?? "" });
      }
      return ok(list);
    },
  };
  return io;
}

/** what is left after SIGTERM is killed; short, since a stopping daemon waits this long for each child (launchd gives it 20 s) */
const KILL_GRACE_MS = 3000;
const KILL_CHECK_MS = 100;

/** -ww: never cut a command line. A UTF-8 locale: under launchd there is none, and ps then writes non-ASCII paths as escapes */
const psEnv = () => ({ LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" });

interface Row {
  pid: number;
  ppid: number;
  pgid: number;
  dead: boolean;
  command: string;
}

/** the process list, synchronously (stopAll runs from a signal handler); null when it cannot be read */
function psRows(): Row[] | null {
  try {
    const text = execFileSync("ps", ["-axwwo", "pid=,ppid=,pgid=,stat=,command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...psEnv() } });
    return text.split("\n").flatMap((line) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/s.exec(line);
      return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), dead: m[4]!.startsWith("Z"), command: m[5]! }] : [];
    });
  } catch {
    return null;
  }
}

/**
 * End `root`, every descendant and the group of each that leads one (#636): claude and each of its tool shells lead their
 * own. The list is read before anything is signalled: a child is reparented the moment its parent dies. SIGTERM first,
 * SIGKILL for what outlives the grace. A `root` whose command line lacks one of `words` is a stranger on a reused pid and
 * is left alone. With no process list, only the root and its group are ended.
 */
function killUnixTree(root: number, words: string[]): void {
  const rows = psRows() ?? [];
  const parents = new Map(rows.map((r) => [r.pid, r.ppid]));
  // this process and everything above it
  const mine = new Set([process.pid, process.ppid]);
  for (let p = parents.get(process.ppid); p !== undefined && p > 1 && !mine.has(p); p = parents.get(p)) mine.add(p);
  if (root <= 1 || mine.has(root)) throw new Error("that is this process or one above it");
  const at = rows.find((r) => r.pid === root);
  if (at && !words.every((w) => at.command.includes(w))) return;
  const myGroup = rows.find((r) => r.pid === process.pid)?.pgid;
  const tree = new Set([root]);
  // a Set also visits what is added while it is iterated: the children, then theirs
  for (const parent of tree) for (const r of rows) if (r.ppid === parent && r.pid > 1 && !mine.has(r.pid)) tree.add(r.pid);
  let failed: unknown;
  const signal = (pids: Iterable<number>, name: NodeJS.Signals) => {
    for (const pid of pids) {
      for (const target of pid === myGroup ? [pid] : [-pid, pid]) {
        try {
          process.kill(target, name);
        } catch (e) {
          // no such group (it leads none) or already gone; only a root that cannot be signalled is a failure
          if (target === root && (e as NodeJS.ErrnoException).code !== "ESRCH") failed = e;
        }
      }
    }
  };
  signal(tree, "SIGTERM");
  let left = [...tree];
  const clock = new Int32Array(new SharedArrayBuffer(4));
  for (let waited = 0; left.length && waited < KILL_GRACE_MS; waited += KILL_CHECK_MS) {
    Atomics.wait(clock, 0, 0, KILL_CHECK_MS);
    const now = psRows();
    if (!now) break;
    // the tree and whatever is still in a group it led, also once the leader is gone. A zombie has ended: its parent is
    // this process, waiting right here
    left = now.filter((r) => !r.dead && !mine.has(r.pid) && (tree.has(r.pid) || (tree.has(r.pgid) && r.pgid !== myGroup))).map((r) => r.pid);
  }
  signal(left, "SIGKILL");
  if (failed) throw failed;
}

/** Windows: `taskkill /T /F` ends the tree at once; `words` guard a reused pid as on unix, where the command line can be read */
function killWindowsTree(root: number, words: string[]): void {
  if (root <= 1 || root === process.pid || root === process.ppid) throw new Error("that is this process or its parent");
  if (words.length) {
    let command = "";
    try {
      command = execFileSync("powershell", ["-NoProfile", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId=${Math.trunc(root)}').CommandLine`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, windowsHide: true }).trim();
    } catch {
      // cannot tell: end it
    }
    if (command && !words.every((w) => command.includes(w))) return;
  }
  try {
    execFileSync("taskkill", ["/PID", String(root), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 30_000 });
  } catch (e) {
    // 128: no such process. A member that ends mid-kill also makes it fail, which is no failure once the root is gone
    if ((e as { status?: number }).status === 128) return;
    try {
      process.kill(root, 0);
    } catch {
      return;
    }
    throw e;
  }
}

function parseTabbed(text: string): ProcessInfo[] {
  const list: ProcessInfo[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [pid, ppid, ...rest] = line.split("\t");
    if (pid && /^\d+$/.test(pid)) list.push({ pid: Number(pid), ppid: Number(ppid), command: rest.join("\t") });
  }
  return list;
}
