// An in-memory Io for tests. Files live in a Map; commands are answered by handlers the test registers, matched on
// "cmd arg0 arg1 …" by prefix. An unanswered command is an error, so a test never passes by accident.
import { err, ok, type Result } from "../result.js";
import type { CaptureOptions, Io, Platform, ProcessInfo, RunOptions, RunOutput } from "./types.js";

export type Handler = (args: string[], opts: RunOptions) => RunOutput | Result<RunOutput>;

export interface FakeIo extends Io {
  files: Map<string, string>;
  dirs: Set<string>;
  calls: string[];
  /** what was fed to commands on stdin (RunOptions.input), so a test can see a secret went there and nowhere else */
  inputs: string[];
  /** files written with writeSecret */
  secrets: Set<string>;
  /** capture() hands a command's stdout to onOut in chunks of this many characters (default 7, so a token is always split) */
  captureChunk: number;
  procs: Map<number, ProcessInfo>;
  spawned: { pid: number; cmd: string; args: string[]; cwd?: string; env?: Record<string, string> }[];
  /** end a started child with an exit code */
  exits: Map<number, (code: number | null) => void>;
  /** called on every sleep, after the clock moved; tests use it to end a child mid-wait */
  onSleep?: (ms: number) => void | Promise<void>;
  /** the root of every kill and killTree, in order */
  killed: number[];
  /** every killTree call, with the words it was told to expect */
  trees: { pid: number; expect?: string[] }[];
  on(prefix: string, h: Handler | RunOutput): FakeIo;
  setNow(ms: number): void;
}

/** the fake filesystem keys paths with "/" only, so a path built with node:path's join (backslashes on Windows) finds the same file as one a test wrote with "/" */
export const slash = (p: string): string => p.replaceAll("\\", "/");

class SlashMap<V> extends Map<string, V> {
  override get(k: string) {
    return super.get(slash(k));
  }
  override set(k: string, v: V) {
    return super.set(slash(k), v);
  }
  override has(k: string) {
    return super.has(slash(k));
  }
  override delete(k: string) {
    return super.delete(slash(k));
  }
}

class SlashSet extends Set<string> {
  override add(k: string) {
    return super.add(slash(k));
  }
  override has(k: string) {
    return super.has(slash(k));
  }
  override delete(k: string) {
    return super.delete(slash(k));
  }
}

export const out = (stdout = "", code = 0, stderr = ""): RunOutput => ({ code, stdout, stderr });

export function fakeIo(init: { platform?: Platform; home?: string; now?: number; files?: Record<string, string> } = {}): FakeIo {
  let now = init.now ?? Date.UTC(2026, 11, 4, 12, 0, 0);
  let nextPid = 1000;
  const handlers: [string, Handler][] = [];
  const files = new SlashMap<string>();
  for (const [k, v] of Object.entries(init.files ?? {})) files.set(k, v);
  const dirs = new SlashSet();
  const links = new SlashMap<string>();
  const parentsOf = (p: string) => {
    const parts = slash(p).split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/") || "/");
  };
  for (const p of files.keys()) parentsOf(p);
  const io: FakeIo = {
    platform: init.platform ?? "darwin",
    home: init.home ?? "/home/me",
    pid: 1,
    files,
    dirs,
    calls: [],
    inputs: [],
    secrets: new SlashSet(),
    captureChunk: 7,
    procs: new Map(),
    spawned: [],
    exits: new Map(),
    killed: [],
    trees: [],
    now: () => now,
    setNow: (ms) => {
      now = ms;
    },
    on(prefix, h) {
      handlers.push([slash(prefix), typeof h === "function" ? h : () => h]);
      return io;
    },
    readFile: (p) => (files.has(p) ? ok(files.get(p)!) : err(`read ${p}: ENOENT`)),
    tail: (p, bytes) => (files.has(p) ? ok(Buffer.from(files.get(p)!, "utf8").subarray(Math.max(0, Buffer.byteLength(files.get(p)!) - bytes)).toString("utf8")) : err(`read the end of ${p}: ENOENT`)),
    writeFile: (p, data) => {
      files.set(p, data);
      parentsOf(p);
      return ok(undefined);
    },
    writeSecret: (p, data) => {
      io.secrets.add(p);
      return io.writeFile(p, data);
    },
    exists: (p) => files.has(p) || dirs.has(p) || links.has(p),
    mkdirp: (p) => {
      parentsOf(p + "/x");
      return ok(undefined);
    },
    remove: (path) => {
      const p = slash(path);
      links.delete(p);
      for (const k of [...files.keys()]) if (k === p || k.startsWith(p + "/")) files.delete(k);
      for (const d of [...dirs]) if (d === p || d.startsWith(p + "/")) dirs.delete(d);
      return ok(undefined);
    },
    rename: (fromPath, toPath) => {
      const from = slash(fromPath);
      const to = slash(toPath);
      if (links.has(from)) {
        links.set(to, links.get(from)!);
        links.delete(from);
        parentsOf(to);
        return ok(undefined);
      }
      if (!files.has(from) && !dirs.has(from)) return err(`rename ${from}: ENOENT`);
      for (const k of [...files.keys()])
        if (k === from || k.startsWith(from + "/")) {
          files.set(to + k.slice(from.length), files.get(k)!);
          files.delete(k);
        }
      for (const d of [...dirs])
        if (d === from || d.startsWith(from + "/")) {
          dirs.add(to + d.slice(from.length));
          dirs.delete(d);
        }
      parentsOf(to + "/x");
      return ok(undefined);
    },
    link: (target, path) => {
      if (links.has(path) || files.has(path) || dirs.has(path)) return err(`link ${path}: EEXIST`);
      links.set(path, target);
      parentsOf(path);
      return ok(undefined);
    },
    readLink: (p) => (links.has(p) ? ok(links.get(p)!) : err(`read link ${p}: ENOENT`)),
    list: (dir) => {
      const d = slash(dir);
      if (!dirs.has(d)) return err(`list ${d}: ENOENT`);
      const names = new Set<string>();
      for (const k of [...files.keys(), ...dirs]) {
        if (k.startsWith(d + "/")) names.add(k.slice(d.length + 1).split("/")[0]!);
      }
      return ok([...names].sort());
    },
    run: async (cmd, args, opts = {}) => {
      const line = slash([cmd, ...args].join(" "));
      io.calls.push(line);
      if (opts.input !== undefined) io.inputs.push(opts.input);
      // the longest matching prefix wins (the latest on a tie), so a test can override any handler
      let best: [string, Handler] | undefined;
      for (const h of handlers) if (line.startsWith(h[0]) && (!best || h[0].length >= best[0].length)) best = h;
      if (!best) return err(`fake: no handler for "${line}"`);
      const r = best[1](args, opts);
      return "ok" in r ? r : ok(r);
    },
    capture: async (cmd, args, opts: CaptureOptions) => {
      const r = await io.run(cmd, args, { env: opts.env });
      if (!r.ok) return r;
      for (let i = 0; i < r.value.stdout.length; i += io.captureChunk) opts.onOut(r.value.stdout.slice(i, i + io.captureChunk));
      return ok(r.value.code);
    },
    spawn: (cmd, args, opts) => {
      const pid = nextPid++;
      io.spawned.push({ pid, cmd, args, cwd: opts.cwd });
      io.procs.set(pid, { pid, ppid: 1, command: [cmd, ...args].join(" ") });
      return ok({ pid });
    },
    start: (cmd, args, opts) => {
      const pid = nextPid++;
      io.spawned.push({ pid, cmd, args, cwd: opts.cwd, env: opts.env });
      io.procs.set(pid, { pid, ppid: 1, command: [cmd, ...args].join(" ") });
      let done!: (code: number | null) => void;
      const exited = new Promise<number | null>((res) => (done = res));
      io.exits.set(pid, (code) => {
        io.procs.delete(pid);
        done(code);
      });
      return ok({ pid, exited });
    },
    sleep: async (ms) => {
      now += ms;
      await io.onSleep?.(ms);
    },
    alive: (pid) => io.procs.has(pid),
    kill: (pid) => {
      io.killed.push(pid);
      io.procs.delete(pid);
      io.exits.get(pid)?.(null);
      return ok(undefined);
    },
    killTree: (pid, expect) => {
      io.trees.push({ pid, expect });
      const root = io.procs.get(pid);
      if (root && !(expect ?? []).every((w) => root.command.includes(w))) return ok(undefined);
      io.killed.push(pid);
      // the whole list is walked before anything ends, as the real one does
      const tree = new Set([pid]);
      for (const parent of tree) for (const p of io.procs.values()) if (p.ppid === parent && p.pid !== io.pid) tree.add(p.pid);
      for (const p of tree) {
        io.procs.delete(p);
        io.exits.get(p)?.(null);
      }
      return ok(undefined);
    },
    processes: async () => ok([...io.procs.values()]),
    // answered by handlers registered as "HTTP <METHOD> <url>"; the handler gets [body] and returns stdout as the body
    // and code as the status
    http: async (url, req) => {
      const r = await io.run("HTTP", [req.method, url], { input: req.body, env: req.headers });
      if (!r.ok) return r;
      // a handler may put the response headers, as JSON, in stderr
      let headers: Record<string, string> = {};
      try {
        headers = r.value.stderr ? (JSON.parse(r.value.stderr) as Record<string, string>) : {};
      } catch {
        // not headers
      }
      return ok({ status: r.value.code === 0 ? 200 : r.value.code, body: r.value.stdout, headers });
    },
  };
  return io;
}
