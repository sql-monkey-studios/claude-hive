// The weekly recovery drill (#337): who runs it, what it may break, how it decides heal-or-FIRE, and what a failure does.
// Faults are faked (kill, move aside, block); time moves with io.setNow.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DRILL_TICK_MS, WEEK_MS, asideOf, checkoutUnsafe, drillStep, electedHive, kindOrder, readDrill, type DrillDeps, type DrillInput, type DrillState } from "../src/drill.js";
import { TICK_MS, tick } from "../src/daemon.js";
import { HubLink } from "../src/hublink.js";
import { out, type FakeIo } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { writeJson } from "../src/io/types.js";
import type { FireState } from "../src/notify.js";
import type { HiveConfig, MachineConfig } from "../src/shared/config.js";
import { parseHiveSettings } from "../src/shared/config.js";
import { ok } from "../src/result.js";
import type { ChildRecord } from "../src/supervise.js";
import { HIVE, P, PROJ, world } from "./helpers.js";

const HOUR = 3600_000;
const DIR = P.project(HIVE, PROJ);
const ASIDE = asideOf(P, HIVE, PROJ);
const machine: MachineConfig = { version: 1, machineId: "m-1", accounts: [{ login: "alice", claudeConfigDir: "~/.claude", hives: [HIVE] }] };
const cfg = (drill?: boolean): HiveConfig => ({
  id: HIVE,
  settings: { name: "Acme", hubUrl: "https://hub.example", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null, ...(drill === undefined ? {} : { drill }) },
  projects: [{ repo: PROJ, paused: false, ticketMaker: "suggestions", mergeMethod: "merge", rules: {} }],
  accounts: {},
});

/** week number w starts a week whose first fault is: w%3==0 child, 1 checkout, 2 hub */
const atWeek = (w: number) => w * WEEK_MS + 12 * HOUR;

interface Rig {
  io: FakeIo;
  deps: DrillDeps & { calls: string[]; busy: boolean; hubHealthy: boolean };
  inp: DrillInput;
  step(): ReturnType<typeof drillStep>;
  /** a fresh status file, as the previous tick wrote it */
  tick(secondsLater?: number, results?: { id: string; scope: string; status: "PASS" | "FAIL"; detail: string }[]): void;
  state(): DrillState;
}

function rig(week: number, o: { drill?: boolean; tmMachine?: string; lastRunDaysAgo?: number | null; tmSinceHoursAgo?: number; ghIssues?: string } = {}): Rig {
  const io = world();
  io.setNow(atWeek(week));
  const now = io.now();
  const calls: string[] = [];
  io.on("gh issue list", out(o.ghIssues ?? "[]"))
    .on("gh label list", out("bug\nhigh\np1\n"))
    .on("gh issue create", (a) => (calls.push(`create ${a[a.indexOf("--title") + 1]} ${a.includes("--label") ? a[a.indexOf("--label") + 1] : ""}`), out("https://github.com/tkneeland/claude-hive/issues/900\n")))
    .on("gh issue comment", (a) => (calls.push(`comment ${a[2]}`), out("")))
    .on("gh repo view", out("{}"));
  const hub = { blocked: 0, unblocked: 0 };
  const deps = {
    gh: new GhAs(io),
    calls,
    busy: false,
    hubHealthy: true,
    passesRunning() {
      return this.busy;
    },
    hub: {
      block: () => void hub.blocked++,
      unblock: () => void hub.unblocked++,
      healthy: () => deps.hubHealthy,
    },
    issueRepo: "tkneeland/claude-hive",
  } as Rig["deps"];
  (deps as any).hubCounts = hub;
  const inp: DrillInput = {
    machine,
    configs: new Map([[HIVE, ok(cfg(o.drill))]]),
    live: new Map([[HIVE, { tm: { login: "alice", machineId: o.tmMachine ?? "m-1", since: now - (o.tmSinceHoursAgo ?? 24) * HOUR }, receivedAt: now }]]),
  };
  const st: DrillState = { version: 1, firstSeenAt: now - 30 * 86_400_000, lastRunAt: o.lastRunDaysAgo === null ? null : now - (o.lastRunDaysAgo ?? 8) * 86_400_000, last: null, active: null, pendingIssue: null, retryAt: null, skipWhy: null };
  writeJson(io, P.drill, st);
  const r: Rig = {
    io,
    deps,
    inp,
    step: () => drillStep(io, P, deps, { ...inp, live: new Map([[HIVE, { ...inp.live.get(HIVE)!, receivedAt: io.now() }]]) }, "v2.0.0"),
    tick(s = 0, results = []) {
      writeJson(io, P.status, { at: io.now() - s * 1000, release: "v2.0.0", actions: [], results, undelivered: [] });
    },
    state: () => readDrill(io, P)!,
  };
  r.tick(30);
  return r;
}

function addChild(io: FakeIo, id: string, pid: number, over: Partial<ChildRecord> = {}, cmdMatches = true) {
  const args = ["/rel/cli.js", "merger", HIVE, PROJ, "alice"];
  const rec: ChildRecord = { id, kind: "merger", pid, starts: [io.now() - 3600_000], crashLoop: false, lastError: null, spec: { id, kind: "merger", hive: HIVE, cmd: "node", args }, ...over };
  const cur = io.files.has(P.children) ? (JSON.parse(io.files.get(P.children)!) as ChildRecord[]) : [];
  io.files.set(P.children, JSON.stringify([...cur.filter((c) => c.id !== id), rec]));
  io.procs.set(pid, { pid, ppid: 1, command: cmdMatches ? `node ${args.join(" ")}` : "vim notes.txt" });
}

/** a project checkout with nothing in it that the core could not get back */
function addCheckout(io: FakeIo) {
  io.mkdirp(join(DIR, ".git"));
  io.writeFile(join(DIR, ".git", "HEAD"), "ref: refs/heads/main");
  io.on(`git -C ${DIR} worktree list`, out(`worktree ${DIR}\nHEAD abc\n`));
  io.on(`git -C ${DIR} remote get-url origin`, out(`https://github.com/${PROJ}.git\n`));
}

/** a machine where only the checkout fault is possible */
function checkoutRig(over: Parameters<typeof rig>[1] = {}) {
  const r = rig(1, over);
  (r.deps as any).hub = undefined;
  addCheckout(r.io);
  return r;
}

describe("who drills", () => {
  it("only the machine the hub elected TM, on fresh live state, for at least 6 h", () => {
    const r = rig(0);
    expect(electedHive(r.io, r.inp)).toMatchObject({ hive: HIVE, login: "alice" });
    expect(electedHive(rig(0, { tmMachine: "m-2" }).io, rig(0, { tmMachine: "m-2" }).inp)).toBeNull();
    const young = rig(0, { tmSinceHoursAgo: 1 });
    expect(electedHive(young.io, young.inp)).toBeNull();
    r.io.setNow(r.io.now() + 10 * 60_000);
    expect(electedHive(r.io, r.inp)).toBeNull(); // live state 10 min old
    const off = rig(0, { drill: false });
    expect(electedHive(off.io, off.inp)).toBeNull();
  });

  it("a machine that is not the TM machine never breaks anything and says nothing", async () => {
    const r = rig(0, { tmMachine: "m-2" });
    addChild(r.io, "merger:x", 2000);
    const rep = await r.step();
    expect(rep).toEqual({ actions: [], results: [] });
    expect(r.io.killed).toEqual([]);
  });

  it("is off when hive.json says drill false, and on when it says nothing", async () => {
    expect(parseHiveSettings({ name: "A", hubUrl: "https://h", release: "v2.0.0" })).toMatchObject({ ok: true, value: expect.not.objectContaining({ drill: expect.anything() }) });
    expect(parseHiveSettings({ name: "A", hubUrl: "https://h", release: "v2.0.0", drill: false })).toMatchObject({ ok: true, value: { drill: false } });
    expect(parseHiveSettings({ name: "A", hubUrl: "https://h", release: "v2.0.0", drill: "no" }).ok).toBe(false);
    const r = rig(0, { drill: false });
    addChild(r.io, "merger:x", 2000);
    await r.step();
    expect(r.io.killed).toEqual([]);
    expect(r.state().active).toBeNull();
  });

  it("is due a week after the last drill, and a week after first install", async () => {
    const r = rig(0, { lastRunDaysAgo: 6 });
    addChild(r.io, "merger:x", 2000);
    await r.step();
    expect(r.io.killed).toEqual([]);
    const fresh = rig(0, { lastRunDaysAgo: null });
    const st = fresh.state();
    st.firstSeenAt = fresh.io.now() - 2 * 86_400_000;
    writeJson(fresh.io, P.drill, st);
    addChild(fresh.io, "merger:x", 2000);
    await fresh.step();
    expect(fresh.io.killed).toEqual([]);
  });

  it("a machine seen for the first time, or with an unreadable state file, never drills at once", async () => {
    const r = rig(0);
    addChild(r.io, "merger:x", 2000);
    r.io.files.set(P.drill, "{not json");
    const rep = await r.step();
    expect(rep.actions.join()).toMatch(/unreadable/);
    expect(r.io.killed).toEqual([]);
    expect(r.state().lastRunAt).toBeNull();
    r.io.files.delete(P.drill);
    await r.step();
    expect(r.io.killed).toEqual([]);
  });

  it("keeps the daemon tick and the drill's tick the same", () => {
    expect(DRILL_TICK_MS).toBe(TICK_MS);
  });
});

describe("when it will not start", () => {
  it("not while a session pass is running (somebody is mid-ticket)", async () => {
    const r = rig(0);
    addChild(r.io, "merger:x", 2000);
    r.deps.busy = true;
    await r.step();
    expect(r.io.killed).toEqual([]);
    expect(r.state()).toMatchObject({ active: null, skipWhy: "a session pass is running" });
    r.deps.busy = false;
    r.io.setNow(r.io.now() + DRILL_TICK_MS);
    r.tick(30);
    await r.step();
    expect(r.io.killed).toEqual([2000]);
  });

  it("not when the last tick was not healthy, was long ago, or a FIRE is open", async () => {
    const sick = rig(0);
    addChild(sick.io, "merger:x", 2000);
    sick.tick(30, [{ id: "H02", scope: "machine", status: "FAIL", detail: "hub down" }]);
    await sick.step();
    expect(sick.state().skipWhy).toMatch(/not healthy: H02/);
    // an unrelated FAIL does not stop it
    sick.io.setNow(sick.io.now() + DRILL_TICK_MS);
    sick.tick(30, [{ id: "M04", scope: "machine", status: "FAIL", detail: "no gh login" }]);
    await sick.step();
    expect(sick.io.killed).toEqual([2000]);

    const old = rig(0);
    addChild(old.io, "merger:x", 2000);
    old.tick(600);
    await old.step();
    expect(old.state().skipWhy).toMatch(/old/);

    const fire = rig(0);
    addChild(fire.io, "merger:x", 2000);
    const fires: FireState = { hubDownSince: null, open: { "M06|machine": { key: "M06|machine", scope: "machine", text: "x", since: 1, raisedAt: 2, deliveredVia: "hub", lastError: null } } };
    writeJson(fire.io, join(P.cache, "fires.json"), fires);
    await fire.step();
    expect(fire.state().skipWhy).toMatch(/FIRE is open/);
    expect(fire.io.killed).toEqual([]);
  });

  it("when no fault is safe it says why, looks again in 15 minutes, and a week without a drill is a FAIL", async () => {
    const r = rig(0);
    (r.deps as any).hub = undefined;
    const rep = await r.step();
    expect(r.state().skipWhy).toMatch(/no child is safe/);
    expect(rep.results).toEqual([expect.objectContaining({ id: "D07", status: "PASS" })]);
    const st = r.state();
    expect(st.retryAt).toBe(r.io.now() + 15 * 60_000);
    st.lastRunAt = r.io.now() - 15 * 86_400_000;
    st.retryAt = null;
    writeJson(r.io, P.drill, st);
    const rep2 = await r.step();
    expect(rep2.results[0]).toMatchObject({ id: "D07", status: "FAIL", detail: expect.stringMatching(/no recovery drill has run for 15 days: .*no child is safe/) });
  });
});

describe("kill a child", () => {
  it("kills the child, writes the drill down first, and passes when the supervisor restarts it in time", async () => {
    const r = rig(0);
    addChild(r.io, "merger:acme/game", 2000);
    r.io.procs.set(2100, { pid: 2100, ppid: 2000, command: "gh pr list" });
    const rep = await r.step();
    expect(r.io.killed).toEqual([2000]);
    expect(r.io.procs.has(2100)).toBe(false);
    expect(rep.actions[0]).toMatch(/killed child merger:acme\/game \(pid 2000\)/);
    expect(r.state()).toMatchObject({ lastRunAt: r.io.now(), active: { kind: "child", target: "merger:acme/game", oldPid: 2000 } });
    // the supervisor starts it again on the next tick
    r.io.setNow(r.io.now() + DRILL_TICK_MS);
    r.tick(30);
    addChild(r.io, "merger:acme/game", 2001);
    const rep2 = await r.step();
    expect(r.state()).toMatchObject({ active: null, last: { result: "pass", kind: "child" } });
    expect(rep2.actions[0]).toBe("drill pass: kill a child process merger:acme/game");
    expect(r.deps.calls).toEqual([]);
    expect(r.io.files.get(join(P.logs, "drill.log"))).toMatch(/START killed child.*\n.*PASS/);
  });

  it("a child that never comes back fails the drill after the heal window and the FIRE wait, and files one issue", async () => {
    const r = rig(0);
    addChild(r.io, "merger:acme/game", 2000);
    await r.step();
    for (let i = 1; i <= 4; i++) {
      r.io.setNow(r.io.now() + DRILL_TICK_MS);
      r.tick(30);
      await r.step();
    }
    expect(r.state().active).not.toBeNull(); // past the heal window, still waiting for a FIRE
    r.io.setNow(r.io.now() + 8 * DRILL_TICK_MS);
    r.tick(30);
    const rep = await r.step();
    expect(r.state()).toMatchObject({ active: null, pendingIssue: null, last: { result: "fail", issue: "https://github.com/tkneeland/claude-hive/issues/900" } });
    expect(r.deps.calls).toEqual(["create Recovery drill failed: kill a child process high"]);
    expect(rep.actions).toContain("drill fail: kill a child process merger:acme/game");
  });

  it("a FIRE the machine raised for the child counts as the other accepted outcome", async () => {
    const r = rig(0);
    addChild(r.io, "merger:acme/game", 2000);
    await r.step();
    r.io.setNow(r.io.now() + 5 * DRILL_TICK_MS);
    r.tick(30);
    const fires: FireState = { hubDownSince: null, open: { "M06|machine": { key: "M06|machine", scope: "machine", text: "M06 crash loop: merger:acme/game", since: 1, raisedAt: 2, deliveredVia: "hub", lastError: null } } };
    writeJson(r.io, join(P.cache, "fires.json"), fires);
    await r.step();
    expect(r.state().last).toMatchObject({ result: "pass", detail: expect.stringMatching(/FIRE was raised/) });
    expect(r.deps.calls).toEqual([]);
  });

  it("healing too slowly, with no FIRE, is a failure", async () => {
    const r = rig(0);
    addChild(r.io, "merger:acme/game", 2000);
    await r.step();
    r.io.setNow(r.io.now() + 6 * DRILL_TICK_MS);
    r.tick(30);
    addChild(r.io, "merger:acme/game", 2001);
    await r.step();
    expect(r.state().last).toMatchObject({ result: "fail", detail: expect.stringMatching(/healed too slowly/) });
  });

  it("never kills a pid that is not that child (a stale pid file), a child near its crash loop, or one in a crash loop", async () => {
    const r = rig(0);
    (r.deps as any).hub = undefined;
    addChild(r.io, "merger:a", 2000, {}, false);
    addChild(r.io, "merger:b", 2001, { starts: [1, 2, 3].map((n) => r.io.now() - n * 60_000) });
    addChild(r.io, "merger:c", 2002, { crashLoop: true });
    addChild(r.io, "merger:d", 2003, { pid: 9999 }); // recorded pid is not alive
    await r.step();
    expect(r.io.killed).toEqual([]);
    expect(r.state().active).toBeNull();
  });

  it("prefers an idle session runner to a merger, and only ever kills children of the drilled hive", async () => {
    const r = rig(0);
    addChild(r.io, "merger:acme/game", 2000);
    addChild(r.io, "session:acme/acme-hive:alice", 2001, { kind: "session" });
    addChild(r.io, "merger:other", 2002, { spec: { id: "merger:other", kind: "merger", hive: "x/other", cmd: "node", args: ["/rel/cli.js", "merger", "x/other"] } });
    r.io.procs.set(2001, { pid: 2001, ppid: 1, command: "node /rel/cli.js merger acme/acme-hive acme/game alice" });
    await r.step();
    expect(r.io.killed).toEqual([2001]);
  });
});

describe("delete a project checkout", () => {
  it("moves the checkout aside (not deletes it), and when the core clones it again removes the aside", async () => {
    const r = checkoutRig();
    const rep = await r.step();
    expect(rep.actions[0]).toMatch(/moved the checkout of acme\/game aside/);
    expect(r.io.exists(DIR)).toBe(false);
    expect(r.io.exists(join(ASIDE, ".git", "HEAD"))).toBe(true);
    expect(r.state().active).toMatchObject({ kind: "checkout", target: PROJ });
    // reconcile clones it on the next tick
    r.io.setNow(r.io.now() + DRILL_TICK_MS);
    r.tick(30);
    addCheckout(r.io);
    await r.step();
    expect(r.state().last).toMatchObject({ result: "pass", kind: "checkout" });
    expect(r.io.exists(ASIDE)).toBe(false);
    expect(r.io.exists(join(DIR, ".git", "HEAD"))).toBe(true);
  });

  it("a checkout the core does not re-clone fails the drill, and the old checkout is put back", async () => {
    const r = checkoutRig();
    await r.step();
    r.io.setNow(r.io.now() + 20 * DRILL_TICK_MS);
    r.tick(30);
    await r.step();
    expect(r.state().last).toMatchObject({ result: "fail", detail: expect.stringMatching(/the checkout was put back/) });
    expect(r.io.exists(join(DIR, ".git", "HEAD"))).toBe(true);
    expect(r.io.exists(ASIDE)).toBe(false);
    expect(r.deps.calls[0]).toMatch(/^create Recovery drill failed: delete a project checkout/);
  });

  const unsafe: [string, (r: Rig) => void, RegExp][] = [
    ["uncommitted, untracked or ignored files", (r) => r.io.on(`git -C ${DIR} status --porcelain --ignored`, out("!! .env\n")), /uncommitted, untracked or ignored/],
    ["a stash", (r) => r.io.on(`git -C ${DIR} stash list`, out("stash@{0}: WIP\n")), /stash/],
    ["unpushed commits", (r) => r.io.on(`git -C ${DIR} log`, out("abc1234 local work\n")), /no remote/],
    ["behind the remote", (r) => r.io.on(`git -C ${DIR} rev-parse origin/main`, out("fff0000\n")), /remote head/],
    ["a linked worktree", (r) => r.io.on(`git -C ${DIR} worktree list`, out(`worktree ${DIR}\n\nworktree /x/work/alice/game\n`)), /linked worktree/],
    ["another branch checked out", (r) => r.io.on(`git -C ${DIR} branch --show-current`, out("feature\n")), /not main/],
    ["a worktree under work/", (r) => r.io.mkdirp(P.work(HIVE, "alice", PROJ)), /worktree for it under work/],
    ["a different origin", (r) => r.io.on(`git -C ${DIR} remote get-url origin`, out("https://github.com/someone/else.git\n")), /origin is/],
    ["gh unable to reach the repo", (r) => r.io.on("gh repo view", out("", 1, "not found")), /cannot reach/],
    ["a link", (r) => (r.io.remove(DIR), r.io.link("/elsewhere", DIR), 0), /is a link/],
    ["not a git checkout", (r) => r.io.remove(join(DIR, ".git")), /not a plain git/],
  ];
  for (const [name, arrange, why] of unsafe) {
    it(`is never done to a checkout with ${name}`, async () => {
      const r = checkoutRig();
      arrange(r);
      const reason = await checkoutUnsafe(r.io, P, HIVE, PROJ);
      expect(reason).toMatch(why);
      const before = new Set(r.io.files.keys());
      await r.step();
      expect(r.state().active).toBeNull();
      expect(r.state().skipWhy).toMatch(why);
      for (const f of before) if (f.startsWith(DIR + "/")) expect(r.io.files.has(f)).toBe(true);
    });
  }

  it("is never done while an aside from an earlier drill is there", async () => {
    const r = checkoutRig();
    r.io.mkdirp(ASIDE);
    expect(await checkoutUnsafe(r.io, P, HIVE, PROJ)).toMatch(/left over/);
  });

  it("a repo name that is not owner/name is refused before any path is built", async () => {
    expect(await checkoutUnsafe(world(), P, HIVE, "../../etc")).toMatch(/not owner\/name/);
  });

  it("removes only the aside it derived from the hive and repo, and picks up a left-over aside when the state file is lost", async () => {
    const r = checkoutRig();
    r.deps.busy = true; // no new drill in this test
    r.io.mkdirp(join(ASIDE, ".git"));
    r.io.writeFile(join(ASIDE, "keep"), "x");
    r.io.mkdirp(join(P.hive(HIVE), "projects", "other__repo.drill-aside"));
    const rep = await r.step();
    expect(rep.actions.join()).toMatch(/cleaned up/);
    expect(r.io.exists(ASIDE)).toBe(false); // the healthy checkout makes it redundant
    expect(r.io.exists(join(P.hive(HIVE), "projects", "other__repo.drill-aside"))).toBe(true); // not a project of the hive: untouched
    expect(r.io.exists(join(DIR, ".git", "HEAD"))).toBe(true);
    // and with the checkout missing it is put back
    r.io.remove(DIR);
    r.io.mkdirp(join(ASIDE, ".git"));
    r.io.writeFile(join(ASIDE, ".git", "HEAD"), "ref");
    await r.step();
    expect(r.io.exists(join(DIR, ".git", "HEAD"))).toBe(true);
  });
});

describe("block the hub", () => {
  it("blocks the connection, passes when it is healthy again, and lifts the block", async () => {
    const r = rig(2);
    const counts = (r.deps as any).hubCounts;
    await r.step();
    expect(counts.blocked).toBe(1);
    expect(r.state().active).toMatchObject({ kind: "hub" });
    r.deps.hubHealthy = false;
    r.io.setNow(r.io.now() + DRILL_TICK_MS);
    r.tick(30);
    await r.step();
    expect(r.state().active).not.toBeNull();
    r.deps.hubHealthy = true;
    r.io.setNow(r.io.now() + DRILL_TICK_MS);
    r.tick(30);
    await r.step();
    expect(r.state().last).toMatchObject({ result: "pass", kind: "hub" });
    expect(counts.unblocked).toBe(1);
  });

  it("a hub that never reconnects fails the drill and unblocks anyway", async () => {
    const r = rig(2);
    await r.step();
    r.deps.hubHealthy = false;
    r.io.setNow(r.io.now() + 20 * DRILL_TICK_MS);
    r.tick(30);
    await r.step();
    expect(r.state().last).toMatchObject({ result: "fail", kind: "hub" });
    expect((r.deps as any).hubCounts.unblocked).toBe(1);
    expect(r.deps.calls[0]).toMatch(/^create Recovery drill failed: block the hub connection high/);
  });

  it("is not drilled while the hub link is already unhealthy", async () => {
    const r = rig(2);
    r.deps.hubHealthy = false;
    await r.step();
    expect(r.state().active).toBeNull();
    expect(r.state().skipWhy).toMatch(/hub link is not healthy/);
  });
});

/** the hub's live state says these are paused now */
function setPaused(r: Rig, pausedNow: { projects: string[]; accounts: string[] }) {
  r.inp.live.set(HIVE, { ...r.inp.live.get(HIVE)!, pausedNow });
}

describe("paused hives and projects, and passes that start mid-drill", () => {
  it("does nothing while every account this machine runs for the hive is paused, hub or config", async () => {
    const r = rig(0);
    addChild(r.io, "merger:x", 2000);
    setPaused(r, { projects: [], accounts: ["alice"] });
    expect(await r.step()).toEqual({ actions: [], results: [] });
    expect(r.io.killed).toEqual([]);
    expect(r.state().active).toBeNull();
    // the config's own account pause counts the same way
    setPaused(r, { projects: [], accounts: [] });
    r.inp.configs.set(HIVE, ok({ ...cfg(), accounts: { alice: { succession: null, paused: true, maxWorkers: null, limits: {} } } }));
    await r.step();
    expect(r.io.killed).toEqual([]);
    // a second account on this machine that is not paused keeps the hive drillable
    r.inp.configs.set(HIVE, ok(cfg()));
    r.inp.machine = { ...machine, accounts: [...machine.accounts, { login: "bob", claudeConfigDir: "~/.claude-bob", hives: [HIVE] }] };
    setPaused(r, { projects: [], accounts: ["alice"] });
    await r.step();
    expect(r.io.killed).toEqual([2000]);
  });

  it("never chooses a paused project's checkout, whether the hub or the config paused it", async () => {
    const hub = checkoutRig();
    setPaused(hub, { projects: [PROJ], accounts: [] });
    await hub.step();
    expect(hub.io.exists(ASIDE)).toBe(false);
    expect(hub.io.exists(join(DIR, ".git", "HEAD"))).toBe(true);
    expect(hub.state()).toMatchObject({ active: null, skipWhy: expect.stringContaining(`${PROJ}: paused`) });

    const byConfig = checkoutRig();
    byConfig.inp.configs.set(HIVE, ok({ ...cfg(), projects: [{ repo: PROJ, paused: true, ticketMaker: "suggestions", mergeMethod: "merge", rules: {} }] }));
    await byConfig.step();
    expect(byConfig.io.exists(ASIDE)).toBe(false);
    expect(byConfig.state().active).toBeNull();
  });

  it("a session pass that starts during a checkout drill calls it off: the checkout goes back, and it is neither a pass nor a fail", async () => {
    const r = checkoutRig();
    await r.step();
    expect(r.io.exists(ASIDE)).toBe(true);
    r.io.setNow(r.io.now() + DRILL_TICK_MS);
    r.deps.busy = true;
    r.tick(30);
    const rep = await r.step();
    expect(r.io.exists(ASIDE)).toBe(false);
    expect(r.io.exists(join(DIR, ".git", "HEAD"))).toBe(true);
    expect(r.state()).toMatchObject({ active: null, pendingIssue: null, last: { result: "interrupted", kind: "checkout", detail: expect.stringContaining("session pass started during the drill") } });
    expect(r.deps.calls).toEqual([]);
    expect(rep.results).toEqual([expect.objectContaining({ id: "D07", status: "PASS" })]);
  });
});

describe("rotation and one at a time", () => {
  it("rotates the first fault with the week and falls through to the next safe one", async () => {
    expect([0, 1, 2, 3].map((w) => kindOrder(atWeek(w))[0])).toEqual(["child", "checkout", "hub", "child"]);
    const r = rig(1); // checkout first, but there is no safe checkout: the next is hub
    await r.step();
    expect(r.state().active).toMatchObject({ kind: "hub" });
  });

  it("never starts a second drill while one is running, even after a restart, and not again for a week after", async () => {
    const r = rig(0);
    addChild(r.io, "merger:acme/game", 2000);
    addChild(r.io, "merger:acme/other", 2005);
    await r.step();
    const killed = [...r.io.killed];
    for (let i = 0; i < 3; i++) {
      r.io.setNow(r.io.now() + DRILL_TICK_MS);
      r.tick(30);
      await r.step(); // a new process reads the same file
    }
    expect(r.io.killed).toEqual(killed);
    addChild(r.io, killed[0] === 2000 ? "merger:acme/game" : "merger:acme/other", 3000);
    r.io.setNow(r.io.now() + DRILL_TICK_MS);
    r.tick(30);
    await r.step();
    expect(r.state().last?.result).toBe("pass");
    for (let d = 1; d <= 6; d++) {
      r.io.setNow(r.io.now() + 86_400_000);
      r.tick(30);
      await r.step();
    }
    expect(r.io.killed).toEqual(killed);
    r.io.setNow(r.io.now() + 2 * 86_400_000);
    r.tick(30);
    await r.step();
    // a week later, one more: the week changed, so the rotation moved on to the next fault (hub)
    expect(r.state().active).toMatchObject({ kind: "hub" });
  });

  it("a daemon that was not ticking calls the drill off (no failure, no issue), puts the checkout back, and retries in a day", async () => {
    const r = checkoutRig();
    await r.step();
    expect(r.io.exists(DIR)).toBe(false);
    r.io.setNow(r.io.now() + 3 * HOUR); // machine slept; the first tick after the restart
    r.tick(3 * 3600);
    await r.step();
    expect(r.state().last).toMatchObject({ result: "interrupted" });
    expect(r.io.exists(join(DIR, ".git", "HEAD"))).toBe(true);
    expect(r.deps.calls).toEqual([]);
    expect(r.state().lastRunAt).toBe(r.io.now() - (WEEK_MS - 86_400_000));
  });

  it("turning the drill off mid-drill calls it off and puts everything back", async () => {
    const r = rig(2);
    await r.step();
    r.inp.configs.set(HIVE, ok(cfg(false)));
    r.io.setNow(r.io.now() + DRILL_TICK_MS);
    r.tick(30);
    await r.step();
    expect(r.state().last).toMatchObject({ result: "interrupted", detail: expect.stringMatching(/turned off/) });
    expect((r.deps as any).hubCounts.unblocked).toBe(1);
  });

  it("a state file it cannot write means nothing is broken", async () => {
    const r = rig(0);
    addChild(r.io, "merger:acme/game", 2000);
    const w = r.io.writeFile;
    r.io.writeFile = (p, d) => (p === P.drill ? { ok: false, error: "disk full" } : w(p, d));
    const rep = await r.step();
    expect(r.io.killed).toEqual([]);
    expect(rep.results.find((x) => x.id === "D07")).toMatchObject({ status: "FAIL", detail: expect.stringMatching(/did not start.*disk full/) });
  });

  it("a fault that cannot be applied is reported, nothing is left broken, and it retries tomorrow", async () => {
    const r = checkoutRig();
    r.io.rename = () => ({ ok: false, error: "EPERM" });
    const rep = await r.step();
    expect(rep.results.find((x) => x.id === "D07")).toMatchObject({ status: "FAIL", detail: expect.stringMatching(/could not break it: EPERM/) });
    expect(r.state().active).toBeNull();
    expect(r.io.exists(join(DIR, ".git", "HEAD"))).toBe(true);
  });
});

describe("the issue a failed drill files", () => {
  async function failedChildDrill(over: Parameters<typeof rig>[1] = {}) {
    const r = rig(0, over);
    addChild(r.io, "merger:acme/game", 2000);
    await r.step();
    r.io.setNow(r.io.now() + 20 * DRILL_TICK_MS);
    r.tick(30);
    return r;
  }

  it("is high priority in claude-hive and carries no secret", async () => {
    const r = await failedChildDrill();
    await r.step();
    const create = r.io.calls.find((c) => c.startsWith("gh issue create"))!;
    expect(create).toContain("-R tkneeland/claude-hive");
    expect(create).toContain("--label high");
    expect(create).toContain("kill a child process");
    expect(create).not.toContain("tok-alice");
    expect(r.io.files.get(P.drill)).not.toContain("tok-alice");
  });

  it("comments on the open issue of the same kind instead of filing a second", async () => {
    const r = await failedChildDrill({ ghIssues: JSON.stringify([{ number: 77, title: "Recovery drill failed: kill a child process", url: "https://github.com/tkneeland/claude-hive/issues/77" }]) });
    await r.step();
    expect(r.deps.calls).toEqual(["comment 77"]);
    expect(r.state().last?.issue).toBe("https://github.com/tkneeland/claude-hive/issues/77");
  });

  it("an issue that cannot be filed stays pending, shows as a D07 FAIL, and is retried every 10 minutes without duplicates", async () => {
    const r = await failedChildDrill();
    r.io.on("gh issue create", out("", 1, "HTTP 502"));
    let rep = await r.step();
    expect(r.state().pendingIssue).toMatchObject({ attempts: 1, lastError: expect.stringMatching(/502/) });
    expect(rep.results.find((x) => x.id === "D07")).toMatchObject({ status: "FAIL" });
    r.io.setNow(r.io.now() + 5 * 60_000);
    r.tick(30);
    await r.step();
    expect(r.state().pendingIssue!.attempts).toBe(1); // not yet
    r.io.on("gh issue create", (a) => (r.deps.calls.push(`create ${a[a.indexOf("--title") + 1]}`), out("https://github.com/tkneeland/claude-hive/issues/901\n")));
    r.io.setNow(r.io.now() + 6 * 60_000);
    r.tick(30);
    rep = await r.step();
    expect(r.state()).toMatchObject({ pendingIssue: null, last: { issue: "https://github.com/tkneeland/claude-hive/issues/901" } });
    expect(r.deps.calls).toEqual(["create Recovery drill failed: kill a child process"]);
    expect(rep.results.find((x) => x.id === "D07")?.status).toBe("PASS");
    // nothing more is filed on later ticks
    r.io.setNow(r.io.now() + HOUR);
    r.tick(30);
    await r.step();
    expect(r.deps.calls.length).toBe(1);
  });
});

describe("the hub link's drill hooks", () => {
  it("block closes the connections, makes the report an error, and the next sync after it reconnects", async () => {
    const socks: { closed: boolean; open(): void }[] = [];
    const io = world();
    io.on("gh auth token --user alice", out("tok\n"));
    const connect = (_u: string, _h: Record<string, string>, on: any) => {
      const s = { closed: false, open: () => on.open() };
      socks.push(s);
      queueMicrotask(() => {
        on.open();
        on.message(JSON.stringify({ type: "claim-result", login: "alice", machineId: "m-1", ok: true }));
      });
      return { send: () => ok(undefined), close: () => void (s.closed = true) };
    };
    const link = new HubLink(io, P, new GhAs(io), connect as any, 50);
    const configs = new Map([[HIVE, ok(cfg())]]);
    await link.sync(machine, configs);
    expect(link.healthy()).toBe(true);
    link.block(30_000);
    expect(socks[0]!.closed).toBe(true);
    expect(link.healthy()).toBe(false);
    expect(link.report({ at: 1, release: "x", actions: [], results: [], undelivered: [] })).toMatchObject({ ok: false, error: expect.stringMatching(/blocked by the recovery drill/) });
    await link.sync(machine, configs);
    expect(socks.length).toBe(1); // still blocked: nothing opened
    io.setNow(io.now() + 31_000);
    await link.sync(machine, configs);
    expect(socks.length).toBe(2);
    expect(link.healthy()).toBe(true);
    link.block(30_000);
    link.unblock();
    await link.sync(machine, configs);
    expect(link.healthy()).toBe(true);
  });
});

describe("in the daemon's tick", () => {
  it("breaks the checkout at the end of one tick, the same tick loop re-clones it, and the next tick passes the drill", async () => {
    const r = checkoutRig();
    const io = r.io;
    io.files.set(P.machineFile, JSON.stringify(machine));
    for (const [k, v] of Object.entries({
      "hive.json": JSON.stringify({ name: "Acme", hubUrl: "https://hub.example", release: "v2.0.0" }),
      "projects.json": JSON.stringify([{ repo: PROJ }]),
      "accounts/alice.json": JSON.stringify({ succession: 1 }),
    }))
      io.writeFile(join(P.config(HIVE), k), v);
    io.mkdirp(join(P.config(HIVE), ".git"));
    io.on("gh repo clone", (args) => {
      io.mkdirp(join(args[3]!, ".git"));
      io.writeFile(join(args[3]!, ".git", "HEAD"), "ref: refs/heads/main");
      return out("");
    });
    const now = io.now();
    const live = { tm: { login: "alice", machineId: "m-1", since: now - 24 * HOUR }, receivedAt: now };
    const opts = {
      release: "v2.0.0",
      bootTarget: { node: "/usr/bin/node", cli: "/c/cli.js", logFile: "/l", path: "/bin" },
      launchers: [],
      coexist: false,
      report: async () => ok(undefined),
      live: async () => ({ ...live, receivedAt: io.now() }),
      drill: { ...r.deps, hub: undefined },
    };
    const step = async () => {
      io.setNow(io.now() + 60_000);
      return tick(io, P, opts);
    };
    const t2 = await step(); // the rig's state says a drill is due, and the previous tick (the rig's) was healthy
    expect(t2.actions.join()).toMatch(/moved the checkout of acme\/game aside/);
    expect(io.exists(DIR)).toBe(false);
    const t3 = await step();
    expect(t3.actions).toContain(`cloned ${PROJ}`);
    expect(t3.actions.join()).toMatch(/drill pass: delete a project checkout/);
    expect(t3.results.find((x) => x.id === "D07")).toMatchObject({ status: "PASS" });
    expect(io.exists(ASIDE)).toBe(false);
  });
});
