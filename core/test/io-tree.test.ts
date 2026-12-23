// #636, on real processes: the fake Io cannot show that process groups, reparenting and `ps` behave as the fix assumes.
// Every process here names a temp folder of its own on its command line and ends by itself after a minute.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realIo } from "../src/io/real.js";
import { isPassOf } from "../src/session.js";

const io = realIo();
const stay = "setTimeout(() => {}, 60000)";

let dir: string;
let pids: number[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hive-tree-"));
  pids = [];
});
afterEach(async () => {
  // only a process that still names this test's folder is ours: a pid may have been reused
  const list = await io.processes();
  for (const p of list.ok ? list.value : []) {
    if (!pids.includes(p.pid) || !p.command.includes(dir)) continue;
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, 30_000);

async function until(done: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await io.sleep(20);
}

/** a child that starts a detached grandchild, which starts a detached great-grandchild: three process groups */
async function family(first = ""): Promise<number[]> {
  const names = ["child", "grandchild", "great-grandchild"];
  const script = (i: number): string => {
    const next = i + 1 < names.length ? `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(script(i + 1))}, ${JSON.stringify(dir)}], { detached: true, stdio: "ignore" });` : "";
    return `${first}; require("fs").writeFileSync(${JSON.stringify(join(dir, names[i]!))}, String(process.pid)); ${next} ${stay}`;
  };
  const root = io.start(process.execPath, ["-e", script(0), dir], { logFile: join(dir, "log") });
  if (!root.ok) throw new Error(root.error);
  pids.push(root.value.pid);
  const files = names.map((n) => join(dir, n));
  await until(() => files.every((f) => existsSync(f) && readFileSync(f, "utf8") !== ""));
  pids = files.map((f) => Number(readFileSync(f, "utf8")));
  return pids;
}

// Windows too: CI runs this file there (`taskkill /T`, and the PowerShell command lines)
describe("realIo.killTree", () => {
  const gone = async (all: number[]) => {
    await until(() => !all.some(io.alive));
    expect(all.map(io.alive)).toEqual([false, false, false]);
  };

  it("ends a child and what it started in groups of their own", async () => {
    const all = await family();
    expect(all.map(io.alive)).toEqual([true, true, true]);
    expect(io.killTree(all[0]!, [dir])).toEqual({ ok: true, value: undefined });
    await gone(all);
  }, 60_000);

  it("leaves a pid whose command line is not the expected child's: it was reused", async () => {
    const all = await family();
    expect(io.killTree(all[0]!, ["session", "acme/hive", "alice"])).toEqual({ ok: true, value: undefined });
    await io.sleep(300);
    expect(all.map(io.alive)).toEqual([true, true, true]);
    expect(io.killTree(all[0]!).ok).toBe(true);
    await gone(all);
  }, 60_000);

  it.skipIf(process.platform === "win32")("kills what ignores SIGTERM", async () => {
    const all = await family(`process.on("SIGTERM", () => {})`);
    expect(io.killTree(all[0]!).ok).toBe(true);
    await gone(all);
  }, 60_000);

  it.skipIf(process.platform === "win32")("signals nothing when asked to end this process, one above it, or pid 1 and below", () => {
    // no signal is really sent: a mistake here would end the test run, or more
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      for (const pid of [process.pid, process.ppid, 1, 0, -1]) expect(io.killTree(pid).ok).toBe(false);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});

describe("realIo.processes", () => {
  // a pass's start message holds newlines and comes before the flag; under launchd there is no locale; a home folder may
  // hold spaces and letters outside ASCII
  it("lists a long command line with newlines as one process, whole", async () => {
    const prompt = join(dir, "Jos\u00e9 B", "session.acme__hive.alice.prompt.md");
    const locale = ["LANG", "LC_ALL", "LC_CTYPE"].map((k) => [k, process.env[k]] as const);
    for (const [k] of locale) delete process.env[k];
    const child = spawn(process.execPath, ["-e", stay, `Start your pass now.\n\nfrom bob:\r\n\u2028\u2029${"x".repeat(6000)}`, "--append-system-prompt-file", prompt, "--verbose"], { stdio: "ignore" });
    try {
      await new Promise((res, rej) => child.once("spawn", res).once("error", rej));
      const list = await io.processes();
      if (!list.ok) throw new Error(list.error);
      const mine = list.value.find((x) => x.pid === child.pid);
      expect(mine?.command.length).toBeGreaterThan(6000);
      expect(isPassOf(mine!.command, prompt)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      for (const [k, v] of locale) if (v !== undefined) process.env[k] = v;
    }
  }, 30_000);
});
