import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { gatherFacts } from "../src/checks/gather.js";
import { runChecks } from "../src/checks/rules.js";
import type { HiveConfig, HiveModels } from "../src/shared/config.js";
import { loadMachine } from "../src/config/load.js";
import type { FakeIo } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { writeJson } from "../src/io/types.js";
import { usageFile } from "../src/usage.js";
import { clock, RETRY_MS } from "../src/wake.js";
import { TM_FRESH_MS, type Live } from "../src/resolve.js";
import { pace, paceLimits, type UsageRead } from "../src/pace.js";
import { err, ok, type Result } from "../src/result.js";
import { BETWEEN_PASSES_MS, buildPrompt, canonicalNames, configDirEnv, fingerprint, markDone, memoryText, readSession, readTeamMemory, runSessionLoop, sessionCurrent, scrubLog, sessionFiles, sessionLauncher, isPassOf, CHECK_MS, HANDOVER_TRIES, heldItems, SHORT_PASS_MAX, TEAM_MEMORY_MAX_CHARS, type LoopOptions } from "../src/session.js";
import { supervise } from "../src/supervise.js";
import { HIVE, P, PROJ, graphqlRepo, hiveFiles, world } from "./helpers.js";
import { out, slash } from "../src/io/fake.js";
import { clearPathsCache } from "../src/models.js";
import { putToken } from "../src/io/tokenstore.js";

const hive: HiveConfig = {
  id: HIVE,
  settings: { name: "Acme", hubUrl: "https://h", release: "v2.0.0", autoUpgrade: false, ntfyTopic: null },
  projects: [{ repo: PROJ, paused: false, ticketMaker: "suggestions", mergeMethod: "merge", rules: { tests: "run make check" } }],
  accounts: {},
};
const live: Live = { tm: { login: "bob", machineId: "m-2", since: 0 }, receivedAt: 0 };
const files = sessionFiles(P, HIVE, "alice");

/** run the loop for `passes` passes; `behave(passIndex, io, pid)` decides when and how each claude run ends */
const PLUGIN = "/rel/core/plugin";
const RULES = "# Claude Hive rules\n\nNever run gh pr merge.\n";

/** a release's plugin as the session runner needs it: rules, hooks, manifest and the compiled guard */
function installPlugin(io: FakeIo, dir = PLUGIN, skip?: string) {
  const files: Record<string, string> = {
    "rules/hive.md": RULES,
    "hooks/hooks.json": "{}",
    ".claude-plugin/plugin.json": "{}",
    "../dist/plugin/guard.js": "",
  };
  for (const [f, body] of Object.entries(files)) {
    if (f === skip) continue;
    const path = join(dir, f);
    io.mkdirp(dirname(path));
    io.writeFile(path, body);
  }
}

/** alice has an assigned ready ticket, so the wake gate (#373) lets her passes run */
const ALICE_TICKET = graphqlRepo({ issues: [{ number: 7, labels: ["ready-for-agent"], assignees: ["alice"] }] });

async function loop(io: FakeIo, passes: number, behave: (n: number, elapsedMs: number, end: (code: number) => void) => void, over: Partial<LoopOptions> = {}, atStart?: (end: (code: number) => void) => void) {
  if (!io.exists(join(PLUGIN, "rules/hive.md")) && !over.pluginDir) installPlugin(io);
  // a test that wants another GitHub answers on the longer prefix "gh api graphql -f"
  io.on("gh api graphql", out(JSON.stringify(ALICE_TICKET)));
  let n = -1;
  let started = 0;
  io.onSleep = () => {
    const last = io.spawned[io.spawned.length - 1];
    if (!last || !io.procs.has(last.pid)) return;
    behave(n, io.now() - started, (code) => io.exits.get(last.pid)?.(code));
  };
  const origStart = io.start;
  io.start = (cmd, args, opts) => {
    n++;
    started = io.now();
    const r = origStart(cmd, args, opts);
    // claude exiting the moment it starts (CLI broke, 401)
    if (atStart && r.ok) atStart((code) => io.exits.get(r.value.pid)?.(code));
    return r;
  };
  await runSessionLoop(io, P, {
    hive: HIVE,
    login: "alice",
    cwd: P.hive(HIVE),
    claudeConfigDir: "~/.claude-alice",
    pluginDir: "/rel/core/plugin",
    cliCmd: ["/node", "/rel/core/dist/cli.js"],
    gh: new GhAs(io),
    log: () => {},
    current: () => ({ hive, live, why: null }),
    maxPasses: passes,
    ...over,
  });
}

describe("session runner", () => {
  it("runs claude headless as the account, in the hive folder, without inherited CLAUDE* settings", async () => {
    const io = world();
    await loop(io, 1, (_n, t, end) => t >= 5 * 60_000 && end(0));
    const s = io.spawned[0]!;
    expect(s.cmd).toBe("claude");
    // alice's assigned ticket is a dev pass, which runs on the default dev model (#428)
    expect(s.args).toEqual(["-p", "Start your pass now.", "--model", "sonnet", "--effort", "high", "--append-system-prompt-file", files.prompt, "--plugin-dir", "/rel/core/plugin", "--dangerously-skip-permissions", "--output-format", "stream-json", "--verbose"]);
    expect(s.cwd).toBe(P.hive(HIVE));
    expect(s.env).toMatchObject({ GH_TOKEN: "tok-alice", CLAUDE_CONFIG_DIR: join("/home/me/.claude-alice") });
    expect(readSession(io, files)).toMatchObject({ short: 0, crashLoop: false, last: { code: 0, why: null } });
  });

  // #575: the pass loads the Atlas folder check A08 found, by path, so /atlas-implement exists in a `claude -p` session
  it("names the Atlas plugin and mattpocock-skills folders with --plugin-dir when the hive builds with Atlas (#575)", async () => {
    const io = world();
    const atlas = "/home/me/.claude-alice/plugins/synced/org_1/atlas~g2";
    const mp = "/home/me/.claude-alice/plugins/cache/official/mattpocock-skills/1.3.1";
    io.writeFile(join(atlas, "skills/atlas-implement/SKILL.md"), "");
    io.writeFile(join(mp, ".claude-plugin/plugin.json"), "{}");
    io.writeFile("/home/me/.claude-alice/plugins/installed_plugins.json", JSON.stringify({ version: 2, plugins: { "mattpocock-skills@official": [{ scope: "user", installPath: mp }] } }));
    const withAtlas: HiveConfig = { ...hive, settings: { ...hive.settings, atlas: true } };
    await loop(io, 1, (_n, t, end) => t >= 5 * 60_000 && end(0), { current: () => ({ hive: withAtlas, live, why: null }) });
    const args = io.spawned[0]!.args;
    const dirs = args.flatMap((a, i) => (a === "--plugin-dir" ? [args[i + 1]] : []));
    expect(dirs).toEqual(["/rel/core/plugin", join(atlas), mp]);
  });

  it("names no Atlas folder when the hive builds without Atlas, even when one is synced (#575)", async () => {
    const io = world();
    io.writeFile("/home/me/.claude-alice/plugins/synced/org_1/atlas~g2/skills/atlas-implement/SKILL.md", "");
    await loop(io, 1, (_n, t, end) => t >= 5 * 60_000 && end(0));
    const args = io.spawned[0]!.args;
    expect(args.filter((a) => a === "--plugin-dir")).toHaveLength(1);
  });

  it("each pass has its own log: the previous pass's stream moves to <log>.1 when the next one starts (#423)", async () => {
    const io = world({ [files.log]: "the previous pass's stream\n" });
    await loop(io, 1, (_n, t, end) => t >= 5 * 60_000 && end(0));
    expect(io.files.get(`${files.log}.1`)).toBe("the previous pass's stream\n");
    expect(readSession(io, files).passWhy).toBeNull();
  });

  it("rotates the log before it writes passStartedAt, so the site never pairs the new reason with the old steps (review)", async () => {
    const io = world({ [files.log]: "old\n" });
    const rename = io.rename.bind(io);
    let startedAtWhenRotated: unknown = "never rotated";
    io.rename = (from, to) => {
      if (from === files.log) startedAtWhenRotated = readSession(io, files).passStartedAt ?? null;
      return rename(from, to);
    };
    await loop(io, 1, (_n, t, end) => t >= 5 * 60_000 && end(0));
    expect(startedAtWhenRotated).toBeNull();
  });

  // 2026-12-04: CLAUDE_CONFIG_DIR=~/.claude made claude look for another keychain entry: "Not logged in"
  it("leaves CLAUDE_CONFIG_DIR unset for the default ~/.claude, so claude finds its own login", () => {
    const io = world();
    expect(configDirEnv(io, "~/.claude")).toEqual({});
    expect(configDirEnv(io, "/home/me/.claude/")).toEqual({});
    expect(configDirEnv(io, "~/.claude-alice")).toEqual({ CLAUDE_CONFIG_DIR: join("/home/me/.claude-alice") });
  });

  it("counts a pass that exits at once without saying it worked, backs off, and flags a crash loop at 3", async () => {
    const io = world();
    await loop(io, SHORT_PASS_MAX, () => {}, {}, (end) => end(1));
    const s = readSession(io, files);
    expect(s.short).toBe(SHORT_PASS_MAX);
    expect(s.crashLoop).toBe(true);
    expect(s.backoffMs).toBeGreaterThan(BETWEEN_PASSES_MS);
  });

  it("a short idle pass that ran `hive pass-done` is healthy (2026-12-02)", async () => {
    const io = world();
    await loop(io, 2, () => {}, {}, (end) => {
      markDone(io, P, HIVE, "alice");
      end(0);
    });
    expect(readSession(io, files)).toMatchObject({ short: 0, crashLoop: false });
  });

  // #687: `claude -p` stops its own background workers 10 minutes after the last turn unless this is 0
  it("lets a worker outlive the session's last turn: the runner's cap is the only limit (#687)", async () => {
    const io = world();
    await loop(io, 1, (_n, t, end) => t >= 90 * 60_000 && end(0));
    expect(io.spawned[0]!.env).toMatchObject({ CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" });
    expect(readSession(io, files).last).toMatchObject({ code: 0, why: null, seconds: 90 * 60 });
  });

  it("ends a pass that said it is done and then printed nothing for 10 minutes, so a forgotten background command does not hold the account (#687)", async () => {
    const io = world();
    await loop(io, 1, (_n, t) => {
      if (t === 5 * 60_000) markDone(io, P, HIVE, "alice");
    });
    expect(readSession(io, files)).toMatchObject({ short: 0, last: { why: "pass said it is done and has been silent for 10 min", seconds: 15 * 60 } });
  });

  it("keeps a pass that said it is done while its log still grows (#687)", async () => {
    const io = world();
    await loop(io, 1, (_n, t, end) => {
      if (t === 5 * 60_000) markDone(io, P, HIVE, "alice");
      io.writeFile(files.log, `step at ${t}\n`);
      if (t >= 60 * 60_000) end(0);
    });
    expect(readSession(io, files).last).toMatchObject({ code: 0, why: null, seconds: 3600 });
  });

  it("a pass ended silent after it said it is done ended cleanly: the same standing work waits its hour (#687)", async () => {
    const io = world();
    const starts: number[] = [];
    await loop(io, 2, (n, t, end) => {
      starts[n] ??= io.now() - t;
      if (n === 0 && t === 5 * 60_000) markDone(io, P, HIVE, "alice");
      if (n === 1) end(0);
    });
    expect(starts[1]! - (starts[0]! + 15 * 60_000)).toBeGreaterThanOrEqual(RETRY_MS);
  });

  it("does not end a pass on the done marker an earlier pass left (#687)", async () => {
    const io = world();
    markDone(io, P, HIVE, "alice");
    await io.sleep(60_000);
    await loop(io, 1, (_n, t, end) => t >= 30 * 60_000 && end(0));
    expect(readSession(io, files).last).toMatchObject({ code: 0, why: null, seconds: 30 * 60 });
  });

  it("ends a pass at the 2 h cap and kills its whole group; that is not a crash", async () => {
    const io = world();
    await loop(io, 1, () => {});
    expect(io.killed.length).toBe(1);
    expect(readSession(io, files).last).toMatchObject({ why: "pass reached the 2 h cap", seconds: 7200 });
    expect(readSession(io, files).short).toBe(0);
  });

  it("ends a pass when its prompt changes (the TM role moved to this account)", async () => {
    const io = world();
    let role = live;
    await loop(io, 1, (_n, t) => {
      if (t >= 10 * 60_000) role = { ...live, tm: { login: "alice", machineId: "m-1", since: 1 } };
    }, { current: () => ({ hive, live: { ...role, receivedAt: io.now() }, why: null }) });
    expect(readSession(io, files).last?.why).toBe("the hive's rules, config or role changed");
  });

  it("runs nothing while paused or without the hub's live state, and says why", async () => {
    const io = world();
    let ticks = 0;
    io.onSleep = () => {
      if (++ticks > 3) throw new Error("stop");
    };
    await expect(
      runSessionLoop(io, P, {
        hive: HIVE, login: "alice", cwd: "/", claudeConfigDir: "~", pluginDir: "/p", cliCmd: ["hive"], gh: new GhAs(io), log: () => {},
        current: () => ({ hive, live: null, why: "no live state from the hub" }),
      }),
    ).rejects.toThrow("stop");
    expect(io.spawned).toEqual([]);
    expect(readSession(io, files).idleWhy).toBe("no live state from the hub");
  });

  it("the prompt is the hive rules first, then the role, the projects in order, the project rules, the accounts and the done command", () => {
    const withAccounts: HiveConfig = {
      ...hive,
      accounts: { bob: { succession: 1, paused: false, maxWorkers: 2, limits: {} }, alice: { succession: 2, paused: true, maxWorkers: null, limits: {} } },
    };
    const text = buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "hive pass-done x bob", rules: RULES });
    expect(text.startsWith("# Claude Hive rules")).toBe(true);
    expect(text.indexOf("Never run gh pr merge")).toBeLessThan(text.indexOf("# This pass"));
    expect(buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "d", rules: RULES, now: live.receivedAt })).toContain("Your role this pass: triagemaster");
    expect(text).toContain(`config repo ${HIVE}`);
    expect(text).toContain(`1. ${PROJ}, ticket-maker mode suggestions`);
    expect(text).toContain("tests: run make check");
    expect(text).toContain("Your max workers: 2.");
    expect(text).toContain("- alice: paused (assign nothing)");
    expect(text).toContain("- bob: max workers 2; usage not reported yet (unknown)");
    expect(text).toContain("`hive pass-done x bob`");
    expect(text).toContain("never use AskUserQuestion");
    expect(buildPrompt({ login: "alice", hive, live, doneCmd: "d", rules: RULES, now: live.receivedAt })).toContain("Your role this pass: developer");
  });

  // #689: the triagemaster must not hand a workflow ticket to an account GitHub would refuse
  it("#689: names the logins without the workflow scope after the accounts, and leaves the fingerprint form alone", () => {
    const base = { login: "bob", hive, doneCmd: "d", rules: RULES };
    const text = buildPrompt({ ...base, live: { ...live, noWorkflowScope: ["alice", "carol"] } });
    const line = "No workflow scope: alice, carol. GitHub refuses their pushes of any change under .github/workflows/, so no ticket that changes a file there goes to them (hive-triage, Assigning).";
    expect(text).toContain(`\n\n${line}\n\n`);
    expect(text.indexOf("Accounts:")).toBeLessThan(text.indexOf(line));
    for (const without of [live, { ...live, noWorkflowScope: [] }, null]) expect(buildPrompt({ ...base, live: without })).not.toContain("No workflow scope");
    const fp = (l: Live) => buildPrompt({ ...base, live: l, forFingerprint: true });
    expect(fp({ ...live, noWorkflowScope: ["alice"] })).toBe(fp(live));
    expect(fp({ ...live, noWorkflowScope: [] })).toBe(fp(live));
  });

  it("#689: each pass asks gh for the account's token again, so a refreshed one is used", async () => {
    const io = world();
    await loop(io, 2, (_n, t, end) => {
      io.on("gh auth token --user alice", out("tok-refreshed\n"));
      if (t >= 5 * 60_000) end(0);
    });
    expect(io.spawned.map((s) => s.env?.GH_TOKEN)).toEqual(["tok-alice", "tok-refreshed"]);
  });

  // #550: the pass names the hive's build mode; Atlas only when hive.json turns it on
  it("#550: says the build mode, plain unless the hive turned Atlas on", () => {
    const plain = { ...hive, settings: { ...hive.settings, atlas: undefined } };
    const on = { ...hive, settings: { ...hive.settings, atlas: true } };
    expect(buildPrompt({ login: "alice", hive: plain, live, doneCmd: "d", rules: RULES })).toContain("Build mode: plain");
    expect(buildPrompt({ login: "alice", hive: { ...hive, settings: { ...hive.settings, atlas: false } }, live, doneCmd: "d", rules: RULES })).toContain("never run an /atlas-* command");
    expect(buildPrompt({ login: "alice", hive: on, live, doneCmd: "d", rules: RULES })).toContain("Build mode: Atlas");
  });

  // #577: GitHub search finds nothing under a moved repo's old name
  it("#577: a project whose GitHub name differs is named in the prompt, but not in the fingerprint text", () => {
    const canonical = { [PROJ]: "sql-monkey-studios/moved" };
    const p = buildPrompt({ login: "alice", hive, live, doneCmd: "d", rules: RULES, canonical });
    expect(p).toContain(`1. ${PROJ} (GitHub now names it sql-monkey-studios/moved: use that name`);
    expect(buildPrompt({ login: "alice", hive, live, doneCmd: "d", rules: RULES, canonical, forFingerprint: true })).toBe(buildPrompt({ login: "alice", hive, live, doneCmd: "d", rules: RULES, forFingerprint: true }));
    expect(buildPrompt({ login: "alice", hive, live, doneCmd: "d", rules: RULES, canonical: { [PROJ]: PROJ.toUpperCase() } })).not.toContain("GitHub now names it");
  });

  it("#577: canonicalNames lists only the repos GitHub names differently, caches answers and skips unreadable repos", async () => {
    const calls: string[] = [];
    const gh = { api: async (_l: string, path: string) => { calls.push(path); return path === "repos/o/old" ? { ok: true as const, value: "org/old\n" } : path === "repos/o/same" ? { ok: true as const, value: "o/same\n" } : { ok: false as const, error: "HTTP 404" }; } } as unknown as GhAs;
    const cache = new Map<string, string>();
    expect(await canonicalNames(gh, "alice", ["o/old", "o/same", "o/gone"], cache)).toEqual({ "o/old": "org/old" });
    await canonicalNames(gh, "alice", ["o/old", "o/same", "o/gone"], cache);
    expect(calls.filter((c) => c === "repos/o/old").length).toBe(1);
    expect(calls.filter((c) => c === "repos/o/gone").length).toBe(2);
  });

  it("#333: the max workers is pace's for this account, and each account line carries its usage words", () => {
    const withAccounts: HiveConfig = { ...hive, accounts: { bob: { succession: 1, paused: false, maxWorkers: 2, limits: {} }, carol: { succession: 2, paused: false, maxWorkers: null, limits: {} } } };
    const now = Date.UTC(2026, 11, 4, 12);
    const usage = (u5: number, u7: number): UsageRead => ({ ok: true, error: null, snapshot: { at: now, fiveHour: { usedPct: u5, resetsAt: now + 150 * 60_000 }, weekly: { usedPct: u7, resetsAt: now + 96 * 3600_000 } } });
    const entry = (u: UsageRead, maxWorkers: number) => ({ usage: u, pace: pace({ now, usage: u, limits: { ...paceLimits(undefined), maxWorkers }, ready: 1, throttle: ok(null) }) });
    const tm = buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "d", rules: RULES, usage: { bob: entry(usage(95, 33), 2) } });
    // bob is at his 5-hour stop: no new workers, whatever accounts/bob.json says
    expect(tm).toContain("Your max workers: 0.");
    expect(tm).toContain("- bob: max workers 2; weekly headroom ~60%, at its 5-hour stop");
    expect(tm).toContain("- carol: max workers 3; usage not reported yet (unknown)");
  });

  it("#352 review: a stale snapshot's prompt does not change as it ages, so it does not end every pass", () => {
    const withAccounts: HiveConfig = { ...hive, accounts: { bob: { succession: 1, paused: false, maxWorkers: 2, limits: {} } } };
    const at = Date.UTC(2026, 11, 4, 12);
    const u: UsageRead = { ok: true, error: null, snapshot: { at, fiveHour: { usedPct: 20, resetsAt: at + 150 * 60_000 }, weekly: { usedPct: 33, resetsAt: at + 96 * 3600_000 } } };
    const promptAt = (now: number) =>
      buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "d", rules: RULES, usage: { bob: { usage: u, pace: pace({ now, usage: u, limits: { ...paceLimits(undefined), maxWorkers: 2 }, ready: 1, throttle: ok(null) }) } } });
    const p30 = promptAt(at + 30 * 60_000);
    expect(p30).toContain("- bob: max workers 2; usage unknown (stale), no stop");
    for (const min of [31, 45, 59, 60, 61, 130]) expect(fingerprint(promptAt(at + min * 60_000))).toBe(fingerprint(p30));
  });

  it("audit 2026-12-09: another account's headroom moving keeps the pass's fingerprint, a stop changes it", () => {
    const withAccounts: HiveConfig = { ...hive, accounts: { bob: { succession: 1, paused: false, maxWorkers: 2, limits: {} }, carol: { succession: 2, paused: false, maxWorkers: 2, limits: {} } } };
    const now = Date.UTC(2026, 11, 4, 12);
    const u = (u5: number, u7: number): UsageRead => ({ ok: true, error: null, snapshot: { at: now, fiveHour: { usedPct: u5, resetsAt: now + 150 * 60_000 }, weekly: { usedPct: u7, resetsAt: now + 96 * 3600_000 } } });
    const e = (r: UsageRead) => ({ usage: r, pace: pace({ now, usage: r, limits: { ...paceLimits(undefined), maxWorkers: 2 }, ready: 1, throttle: ok(null) }) });
    const fp = (carol: UsageRead) => fingerprint(buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "d", rules: RULES, usage: { bob: e(u(20, 33)), carol: e(carol) }, forFingerprint: true }));
    // the prompt itself still shows the headroom buckets
    expect(buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "d", rules: RULES, usage: { bob: e(u(20, 33)), carol: e(u(20, 33)) } })).toContain("weekly headroom ~60%");
    expect(fp(u(20, 55))).toBe(fp(u(20, 33)));
    // #512: another account's stop is not this pass's business either
    expect(fp(u(99, 33))).toBe(fp(u(20, 33)));
    expect(fp(u(20, 99))).toBe(fp(u(20, 33)));
  });

  describe("#512: the fingerprint covers the session's job and the account's own stop, not its pace", () => {
    const withAccounts: HiveConfig = { ...hive, accounts: { bob: { succession: 1, paused: false, maxWorkers: 2, limits: {} }, carol: { succession: 2, paused: false, maxWorkers: 2, limits: {} } } };
    const now = Date.UTC(2026, 11, 4, 12);
    const u = (u5: number, u7: number, at = now): UsageRead => ({ ok: true, error: null, snapshot: { at, fiveHour: { usedPct: u5, resetsAt: now + 150 * 60_000 }, weekly: { usedPct: u7, resetsAt: now + 96 * 3600_000 } } });
    const e = (r: UsageRead, throttle: Result<string | null> = ok(null), at = now) => ({ usage: r, pace: pace({ now: at, usage: r, limits: { ...paceLimits(undefined), maxWorkers: 2, fiveHourStop: 90 }, ready: 1, throttle }) });
    const tripped: Result<string | null> = ok("load high");
    const fp = (bob: ReturnType<typeof e>, carol: ReturnType<typeof e> = e(u(20, 33)), extra: Partial<Parameters<typeof buildPrompt>[0]> = {}) =>
      fingerprint(buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "d", rules: RULES, usage: { bob, carol }, forFingerprint: true, now, ...extra }));
    const base = () => fp(e(u(20, 33)));

    it("unchanged when this account crosses AHEAD and BEHIND (its max workers flips 2 <-> 1)", () => {
      const behind = e(u(20, 33));
      const ahead = e(u(70, 33));
      expect(behind.pace.maxWorkers).not.toBe(ahead.pace.maxWorkers);
      expect(fp(ahead)).toBe(fp(behind));
      expect(fp(ahead)).toBe(base());
    });

    it("unchanged when its snapshot goes stale (UNKNOWN)", () => {
      const stale = e(u(20, 33), ok(null), now + 31 * 60_000);
      expect(stale.pace.state).toBe("UNKNOWN");
      expect(fp(stale)).toBe(base());
    });

    it("unchanged when the machine throttle trips or becomes unreadable", () => {
      expect(fp(e(u(20, 33), tripped))).toBe(base());
      expect(fp(e(u(20, 33), err("unreadable")))).toBe(base());
    });

    it("unchanged when another account reaches or leaves a stop, or has no snapshot", () => {
      expect(fp(e(u(20, 33)), e(u(95, 33)))).toBe(base());
      expect(fp(e(u(20, 33)), e(u(20, 99)))).toBe(base());
    });

    it("the max workers line is not in the fingerprint text, but is in the prompt", () => {
      const usage = { bob: e(u(20, 33)) };
      expect(buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "d", rules: RULES, usage })).toContain("Your max workers:");
      expect(buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "d", rules: RULES, usage, forFingerprint: true })).not.toContain("Your max workers:");
    });

    it("changed when this account reaches its own 5-hour or weekly stop", () => {
      expect(fp(e(u(95, 33)))).not.toBe(base());
      expect(fp(e(u(20, 100)))).not.toBe(base());
      expect(fp(e(u(95, 33)))).not.toBe(fp(e(u(20, 100))));
    });

    it("changed when the rules, config, team memory, role or hand-over change", () => {
      const b = e(u(20, 33));
      const mk = (o: Partial<Parameters<typeof buildPrompt>[0]>) => fingerprint(buildPrompt({ login: "bob", hive: withAccounts, live, doneCmd: "d", rules: RULES, usage: { bob: b }, forFingerprint: true, now, ...o }));
      // heard from just now, so the role is one the hub still names
      const heard = { ...live, receivedAt: now };
      const ref = mk({ live: heard });
      expect(mk({ live: heard, rules: `${RULES} more` })).not.toBe(ref);
      expect(mk({ live: heard, memory: "- a line" })).not.toBe(ref);
      expect(mk({ live: heard, hive: { ...withAccounts, accounts: { ...withAccounts.accounts, bob: { ...withAccounts.accounts.bob, maxWorkers: 1 } } } })).not.toBe(ref);
      expect(mk({ live: heard, hive: { ...withAccounts, accounts: { ...withAccounts.accounts, carol: { ...withAccounts.accounts.carol, paused: true } } } })).not.toBe(ref);
      expect(mk({ live: { ...heard, tm: { login: "carol", machineId: "m-3", since: 0 } } })).not.toBe(ref);
      expect(mk({ live: heard, handover: true })).not.toBe(ref);
    });
  });

  it("audit 2026-12-09: the pass is told the runner's cap and to keep work resumable", () => {
    const pr = buildPrompt({ login: "alice", hive, live, doneCmd: "d", rules: RULES });
    expect(pr).toContain("The runner ends a pass after 2 hours");
    expect(pr).toContain("push work in progress");
  });

  it("runs no pass without the plugin's rules or its guard, and says why", async () => {
    for (const missing of ["rules/hive.md", "../dist/plugin/guard.js", "hooks/hooks.json"]) {
      const io = world();
      installPlugin(io, "/other/plugin", missing);
      await loop(io, 0, () => {}, { pluginDir: "/other/plugin", maxPasses: undefined, current: (() => { let k = 0; return () => { if (++k > 2) throw new Error("stop"); return { hive, live, why: null }; }; })() }).catch(() => {});
      expect(io.spawned).toEqual([]);
      expect(readSession(io, files).idleWhy).toMatch(missing === "rules/hive.md" ? /hive rules cannot be read/ : /the hive plugin has no/);
    }
  });

  it("an empty rules file is no rules", async () => {
    const io = world();
    installPlugin(io, "/other/plugin");
    io.writeFile("/other/plugin/rules/hive.md", "  \n");
    await loop(io, 0, () => {}, { pluginDir: "/other/plugin", maxPasses: undefined, current: (() => { let k = 0; return () => { if (++k > 2) throw new Error("stop"); return { hive, live, why: null }; }; })() }).catch(() => {});
    expect(io.spawned).toEqual([]);
    expect(readSession(io, files).idleWhy).toMatch(/is empty/);
  });

  it("a rules change ends the pass, so a session never works on old rules", async () => {
    const io = world();
    let changed = false;
    await loop(io, 1, (_n, t) => {
      if (t >= 3 * 60_000 && !changed) {
        changed = true;
        io.writeFile(join(PLUGIN, "rules/hive.md"), RULES + "\nA new rule.\n");
      }
    });
    expect(readSession(io, files).last?.why).toBe("the hive's rules, config or role changed");
  });
});

describe("wake gate in the runner (#373)", () => {
  it("runs no pass with nothing to do, says why, and starts one within a tick of a ticket being assigned", async () => {
    const io = world();
    installPlugin(io);
    let answer = graphqlRepo({ issues: [{ number: 7, labels: ["ready-for-agent"], assignees: ["bob"] }] });
    io.on("gh api graphql -f", () => out(JSON.stringify(answer)));
    const logs: string[] = [];
    let ticks = 0;
    let spawnedAtTick = -1;
    io.onSleep = () => {
      ticks++;
      if (spawnedAtTick < 0 && io.spawned.length) spawnedAtTick = ticks;
      // 40 idle minutes (CHECK_MS ticks): no pass, then a ticket for alice arrives
      if (ticks === 40) {
        expect(io.spawned).toEqual([]);
        expect(readSession(io, files).idleWhy).toBe("idle: no assigned ticket or own PR needing action");
        answer = graphqlRepo({ issues: [{ number: 7, labels: ["ready-for-agent"], assignees: ["alice"], updatedAt: new Date(io.now()).toISOString() }] });
      }
      const last = io.spawned[io.spawned.length - 1];
      if (last && io.procs.has(last.pid)) io.exits.get(last.pid)?.(0);
    };
    await runSessionLoop(io, P, {
      hive: HIVE, login: "alice", cwd: "/", claudeConfigDir: "~", pluginDir: PLUGIN, cliCmd: ["hive"], gh: new GhAs(io),
      log: (l) => logs.push(l), current: () => ({ hive, live, why: null }), maxPasses: 1,
    });
    expect(io.spawned.length).toBe(1);
    // the snapshot is at most TRACKER_FRESH_MS old, so the pass starts within a few ticks, never at a 30 s idle cadence
    expect(spawnedAtTick - 40).toBeLessThanOrEqual(4);
    expect(logs.filter((l) => l.includes("no pass: idle"))).toHaveLength(1);
    expect(logs.some((l) => l.includes("starting pass: activity on acme/game#7"))).toBe(true);
  });

  it("A04 PASSes with the idle reason", async () => {
    const io = world(hiveFiles());
    writeJson(io, P.live(HIVE), live);
    supervise(io, P, [{ id: `session:${HIVE}:alice`, kind: "session", hive: HIVE, cmd: "n", args: [] }]);
    writeJson(io, files.state, { passStartedAt: null, short: 0, crashLoop: false, backoffMs: 0, last: null, idleWhy: "idle: no assigned ticket or own PR needing action" });
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", { node: "/n", cli: "/c", logFile: "/l" }));
    expect(rs.find((x) => x.id === "A04")).toMatchObject({ status: "PASS", detail: "idle: no assigned ticket or own PR needing action" });
  });
});

describe("held items (#458, #491)", () => {
  const issue = (number: number, labels: string[], assignees: string[]) => ({ number, title: "t", labels, assignees, createdAt: "", updatedAt: "" });
  const t = {
    hive: "acme/hive",
    fetchedAt: 0,
    projects: { "acme/a": ok({ repo: "acme/a", defaultBranch: "main", mainState: null, mainSha: "", prs: [], issues: [issue(1, ["ready-for-agent"], ["Alice"]), issue(2, ["ready-for-agent", "claimed-by-human"], ["alice"]), issue(3, ["ready-for-agent"], ["bob"])] }) },
  };
  it("lists the account's own tickets but never one under a human claim, which is the member's to hand over", () => {
    expect(heldItems(t, "alice")).toEqual([{ repo: "acme/a", number: 1, kind: "ticket" }]);
    expect(heldItems(null, "alice")).toEqual([]);
  });
  it("#492: a PR the account holds through its ticket is held; its own PR on a ticket a member took over is not", () => {
    const pr = (number: number, author: string, headRef: string) => ({ number, title: "p", author, isDraft: false, labels: [], createdAt: "", updatedAt: "", headRef, headSha: "s", baseRef: "main", mergeable: "MERGEABLE", reviewDecision: null, checks: [] });
    const u = { ...t, projects: { "acme/a": ok({ repo: "acme/a", defaultBranch: "main", mainState: null, mainSha: "", prs: [pr(10, "bob", "1-x"), pr(11, "alice", "2-x"), pr(12, "alice", "free-branch")], issues: (t.projects["acme/a"] as any).value.issues }) } };
    expect(heldItems(u, "alice")).toEqual([{ repo: "acme/a", number: 1, kind: "ticket" }, { repo: "acme/a", number: 10, kind: "PR" }, { repo: "acme/a", number: 12, kind: "PR" }]);
  });
});

describe("session runner: hand-over of a paused account (#458)", () => {
  const pausedHive: HiveConfig = { ...hive, accounts: { alice: { succession: 1, paused: true, maxWorkers: null, limits: {} } } };
  const over = { current: () => ({ hive: pausedHive, live, why: null }) };

  it("the real current() hands a paused account the live state with no why, so the loop reaches the hand-over and a running pass is not stopped", () => {
    const dir = P.config(HIVE);
    const io = world(hiveFiles({ [join(dir, "accounts", "alice.json")]: JSON.stringify({ succession: 1, paused: true }) }));
    writeJson(io, P.live(HIVE), live);
    const cur = sessionCurrent(io, P, HIVE, "alice");
    expect(cur.why).toBeNull();
    expect(cur.hive?.accounts.alice?.paused).toBe(true);
    expect(cur.live).toEqual(live);
    // without the hub's live state it still says so
    const bare = world(hiveFiles());
    expect(sessionCurrent(bare, P, HIVE, "alice").why).toBe("no live state from the hub");
  });

  it("a paused account with an assigned ticket runs one hand-over pass: its own prompt and start message, no work pass", async () => {
    const io = world();
    await loop(io, 1, (_n, t, end) => t >= 5 * 60_000 && end(0), over);
    const s = io.spawned[0]!;
    expect(s.args[1]).toContain("Start your hand-over pass now.");
    expect(s.args[1]).toContain(`- ticket ${PROJ}#7`);
    const prompt = io.files.get(files.prompt)!;
    expect(prompt).toContain("Your role this pass: hand-over");
    expect(prompt).toContain("--remove-assignee alice");
    expect(prompt).toContain("- alice: paused");
  });

  it("a pass that worked but left the ticket assigned counts as one try; after HANDOVER_TRIES the account idles and the triagemaster takes the rest", async () => {
    const io = world();
    await loop(io, HANDOVER_TRIES, (_n, t, end) => {
      if (t >= 5 * 60_000) {
        markDone(io, P, HIVE, "alice");
        end(0);
      }
    }, over);
    expect(io.spawned).toHaveLength(HANDOVER_TRIES);
    expect(readSession(io, files).handoverTries).toBe(HANDOVER_TRIES);
    // a third pass does not start
    let ticks = 0;
    io.onSleep = () => {
      if (++ticks > 2) throw new Error("stop");
    };
    await expect(runSessionLoop(io, P, { hive: HIVE, login: "alice", cwd: "/", claudeConfigDir: "~", pluginDir: "/rel/core/plugin", cliCmd: ["hive"], gh: new GhAs(io), log: () => {}, ...over })).rejects.toThrow("stop");
    expect(io.spawned).toHaveLength(HANDOVER_TRIES);
    expect(readSession(io, files).idleWhy).toContain("the hand-over pass is over, 1 item(s) left for the triagemaster");
  });

  it("a worked pass that left no ticket assigned ends the hand-over; the account then idles with nothing to hand over", async () => {
    const io = world();
    await loop(io, 1, (_n, t, end) => {
      if (t >= 5 * 60_000) {
        // the account removed itself from the ticket
        io.on("gh api graphql", out(JSON.stringify(graphqlRepo({ issues: [{ number: 7, labels: ["ready-for-agent"], assignees: [] }] }))));
        markDone(io, P, HIVE, "alice");
        end(0);
      }
    }, over);
    expect(readSession(io, files).handoverTries).toBe(HANDOVER_TRIES);
    let ticks = 0;
    io.onSleep = () => {
      if (++ticks > 2) throw new Error("stop");
    };
    await expect(runSessionLoop(io, P, { hive: HIVE, login: "alice", cwd: "/", claudeConfigDir: "~", pluginDir: "/rel/core/plugin", cliCmd: ["hive"], gh: new GhAs(io), log: () => {}, ...over })).rejects.toThrow("stop");
    expect(io.spawned).toHaveLength(1);
    expect(readSession(io, files).idleWhy).toBe("paused: nothing to hand over");
  });

  it("a paused account that holds nothing runs no pass at all", async () => {
    const io = world();
    io.on("gh api graphql", out(JSON.stringify(graphqlRepo())));
    let ticks = 0;
    io.onSleep = () => {
      if (++ticks > 2) throw new Error("stop");
    };
    installPlugin(io);
    await expect(runSessionLoop(io, P, { hive: HIVE, login: "alice", cwd: "/", claudeConfigDir: "~", pluginDir: "/rel/core/plugin", cliCmd: ["hive"], gh: new GhAs(io), log: () => {}, ...over })).rejects.toThrow("stop");
    expect(io.spawned).toEqual([]);
    expect(readSession(io, files).idleWhy).toBe("paused: nothing to hand over");
  });

  it("an unpaused account is unaffected: it gets its normal pass", async () => {
    const io = world();
    await loop(io, 1, (_n, t, end) => t >= 5 * 60_000 && end(0));
    expect(io.spawned[0]!.args[1]).toBe("Start your pass now.");
  });
});

describe("session launcher and A04", () => {
  const machine = { version: 1 as const, machineId: "m-1", accounts: [{ login: "alice", claudeConfigDir: "~", hives: [HIVE] }] };
  const launch = sessionLauncher("/node", "/cli.js");

  it("one runner per account the hub has assigned to this machine, none without live state", () => {
    const here: Live = { ...live, assignments: [{ login: "Alice", machineId: "m-1" }] };
    expect(launch({ machine, hive, live: null, paths: P, accounts: ["alice"] })).toEqual([]);
    expect(launch({ machine, hive, live: here, paths: P, accounts: ["alice"] }).map((c) => c.args)).toEqual([["/cli.js", "session", HIVE, "alice"]]);
  });

  it("#458: a paused account keeps its runner, which only hands its tickets over", () => {
    const here: Live = { ...live, assignments: [{ login: "alice", machineId: "m-1" }] };
    const paused = { ...hive, accounts: { alice: { succession: 1, paused: true, maxWorkers: null, limits: {} } } };
    expect(launch({ machine, hive: paused, live: here, paths: P, accounts: ["alice"] }).map((c) => c.args)).toEqual([["/cli.js", "session", HIVE, "alice"]]);
  });

  it("no runner for an account the hub has not assigned here: not yet claimed, or live on another machine", () => {
    expect(launch({ machine, hive, live, paths: P, accounts: ["alice"] })).toEqual([]);
    const elsewhere: Live = { ...live, assignments: [{ login: "alice", machineId: "m-2" }] };
    expect(launch({ machine, hive, live: elsewhere, paths: P, accounts: ["alice"] })).toEqual([]);
  });

  async function a04(setup: (io: FakeIo) => void) {
    const io = world(hiveFiles());
    writeJson(io, P.live(HIVE), live);
    setup(io);
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", { node: "/n", cli: "/c", logFile: "/l" }));
    return rs.find((x) => x.id === "A04")!;
  }

  it("A04 FAILs when the runner is down or crash-looping, PASSes when it runs", async () => {
    expect((await a04(() => {})).status).toBe("FAIL");
    expect((await a04((io) => supervise(io, P, [{ id: `session:${HIVE}:alice`, kind: "session", hive: HIVE, cmd: "n", args: [] }]))).status).toBe("PASS");
    const loopFail = await a04((io) => {
      supervise(io, P, [{ id: `session:${HIVE}:alice`, kind: "session", hive: HIVE, cmd: "n", args: [] }]);
      writeJson(io, files.state, { passStartedAt: null, short: 3, crashLoop: true, backoffMs: 0, last: null, idleWhy: null });
    });
    expect(loopFail).toMatchObject({ status: "FAIL", detail: expect.stringContaining("3 short passes") });
  });
});

describe("an account out of usage is not a crash loop (#374)", () => {
  const HOUR = 3600_000;
  /** alice at `pct`% of her 5-hour window, which resets in 2 h */
  const usageAt = (io: FakeIo, pct: number) =>
    writeJson(io, usageFile(P, "alice"), {
      version: 1, login: "alice", attemptedAt: io.now(), error: null,
      snapshot: { at: io.now(), fiveHour: { usedPct: pct, resetsAt: io.now() + 2 * HOUR }, weekly: { usedPct: 10, resetsAt: io.now() + 100 * HOUR } },
    });

  it("a pass that exits at once because the account just ran out of usage is a limit: no short pass, no crash loop, A04 PASS", async () => {
    const io = world(hiveFiles());
    writeJson(io, P.live(HIVE), live);
    supervise(io, P, [{ id: `session:${HIVE}:alice`, kind: "session", hive: HIVE, cmd: "n", args: [] }]);
    usageAt(io, 40);
    // claude -p exits at once, and by then the usage read says 100% (before the fix: short pass, 3 of them = A04 FAIL)
    for (let i = 0; i < SHORT_PASS_MAX; i++) {
      usageAt(io, 40);
      await loop(io, 1, () => {}, {}, (end) => {
        usageAt(io, 100);
        end(1);
      });
    }
    const s = readSession(io, files);
    expect(s).toMatchObject({ short: 0, crashLoop: false, backoffMs: 0 });
    expect(s.idleWhy).toBe(`out of usage: at its 5-hour stop until ${clock(io.now() + 2 * HOUR, io.now())}`);
    const rs = runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", { node: "/n", cli: "/c", logFile: "/l" }));
    expect(rs.find((x) => x.id === "A04")).toMatchObject({ status: "PASS", detail: expect.stringContaining("out of usage") });
  });

  it("starts no pass while the account is at its stop, clears an old crash loop, and resumes after the reset", async () => {
    const io = world();
    installPlugin(io);
    io.on("gh api graphql", out(JSON.stringify(ALICE_TICKET)));
    usageAt(io, 100);
    writeJson(io, files.state, { passStartedAt: null, short: 3, crashLoop: true, backoffMs: 240_000, last: null, idleWhy: null });
    const stop = new Error("enough");
    let calls = 0;
    const run = (passes: number) =>
      runSessionLoop(io, P, {
        hive: HIVE, login: "alice", cwd: P.hive(HIVE), claudeConfigDir: "~/.claude-alice", pluginDir: PLUGIN, cliCmd: ["/node", "/cli.js"],
        gh: new GhAs(io), log: () => {}, maxPasses: passes,
        current: () => {
          if (++calls > 4) throw stop;
          return { hive, live, why: null };
        },
      });
    await expect(run(1)).rejects.toBe(stop);
    expect(io.spawned).toHaveLength(0);
    expect(readSession(io, files)).toMatchObject({ short: 0, crashLoop: false, backoffMs: 0 });
    expect(readSession(io, files).idleWhy).toContain("out of usage: at its 5-hour stop until");
    // the window resets: the next snapshot is low and a pass starts by itself
    usageAt(io, 5);
    calls = 0;
    await loop(io, 1, (_n, t, end) => t >= 60_000 && end(0));
    expect(io.spawned).toHaveLength(1);
  });
});

describe("the agent channel in the runner (#383)", () => {
  /** nothing to do on the tracker, so only a message can start a pass; the claude run ends on its own at the next tick */
  const idle = (io: FakeIo) => {
    installPlugin(io);
    io.on("gh api graphql -f", () => out(JSON.stringify(graphqlRepo({ issues: [] }))));
    io.onSleep = () => {
      const last = io.spawned[io.spawned.length - 1];
      if (last && io.procs.has(last.pid)) io.exits.get(last.pid)?.(0);
    };
  };
  const run = (io: FakeIo, maxPasses: number) =>
    runSessionLoop(io, P, { hive: HIVE, login: "alice", cwd: "/", claudeConfigDir: "~", pluginDir: PLUGIN, cliCmd: ["hive"], gh: new GhAs(io), log: () => {}, current: () => ({ hive, live, why: null }), maxPasses });

  it("a message addressed to the account starts its pass; the start message carries it, and the next pass does not repeat it", async () => {
    const io = world();
    idle(io);
    const recvAt = io.now() - 1000;
    writeJson(io, P.inbox(HIVE), { messages: [{ type: "channel", id: "q-1", hive: HIVE, from: "bob", kind: "ASK", to: "alice", ref: null, text: "can you take #9?", at: io.now() - 2000, recvAt }] });
    await run(io, 1);
    expect(io.spawned).toHaveLength(1);
    const args = io.spawned[0]!.args;
    const start = args[args.indexOf("-p") + 1]!;
    expect(start).toMatch(/^Start your pass now\.\n\nAgent channel: 1 message\(s\)/);
    expect(start).toContain("[q-1] ASK from @bob to @alice");
    expect(start).toContain("can you take #9?");
    // the prompt file stays the same, so a message arriving mid-pass cannot end the pass
    expect(io.files.get(files.prompt)).not.toContain("can you take #9?");
    expect(readSession(io, files).inboxSeen).toBeGreaterThanOrEqual(recvAt);
  });

  it("a message the last pass already started with starts nothing", async () => {
    const io = world();
    idle(io);
    const recvAt = io.now() - 1000;
    writeJson(io, P.inbox(HIVE), { messages: [{ type: "channel", id: "q-2", hive: HIVE, from: "bob", kind: "ASK", to: "alice", ref: null, text: "old", at: recvAt, recvAt }] });
    writeJson(io, files.state, { passStartedAt: null, short: 0, crashLoop: false, backoffMs: 0, last: null, idleWhy: null, inboxSeen: io.now() });
    let ticks = 0;
    io.onSleep = () => {
      if (++ticks === 3) throw new Error("stop after three ticks");
    };
    await expect(run(io, 1)).rejects.toThrow("stop after three ticks");
    expect(io.spawned).toEqual([]);
    expect(readSession(io, files).idleWhy).toBe("idle: no assigned ticket or own PR needing action");
  });

  it("the prompt names the channel command when the runner gives it one", () => {
    const base = { login: "alice", hive, live, doneCmd: "hive pass-done", rules: RULES };
    expect(buildPrompt(base)).not.toContain("agent channel");
    expect(buildPrompt({ ...base, msgCmd: "/node /rel/cli.js msg" })).toContain("`/node /rel/cli.js msg send <ASK|ANSWER|CLAIM|RELEASE|INFO>");
  });
});

describe("the settled command in the prompt (#565)", () => {
  const base = { login: "alice", hive, live, doneCmd: "d", rules: RULES };

  it("names the command once, with the config repo to pick the hive, only when the runner gives one", () => {
    expect(buildPrompt(base)).not.toContain("settled");
    const prompt = buildPrompt({ ...base, settledCmd: "/node /rel/cli.js settled" });
    expect(prompt.split("`/node /rel/cli.js settled").length - 1).toBeGreaterThanOrEqual(1);
    expect(prompt).toContain("`/node /rel/cli.js settled search <words…> --in " + HIVE);
    expect(prompt).toContain("`/node /rel/cli.js settled add");
    expect(prompt).toContain("--question-file");
    expect(prompt).toContain("rules, section 2, item 10");
  });

  it("is static: the same text in the fingerprint form, whatever the log holds", () => {
    const fp = (o: object) => fingerprint(buildPrompt({ ...base, settledCmd: "/node /rel/cli.js settled", forFingerprint: true, ...o }));
    expect(fp({})).toBe(fp({}));
    expect(buildPrompt({ ...base, settledCmd: "x settled", forFingerprint: true })).toContain("`x settled search");
  });

  it("a file added under config/decisions/ mid-pass does not end the pass: the prompt names the command, never the log (#512)", async () => {
    const io = world();
    let added = false;
    await loop(io, 1, (_n, t, end) => {
      if (t >= 3 * 60_000 && !added) {
        added = true;
        io.writeFile(join(P.config(HIVE), "decisions", "acme__game.json"), JSON.stringify({ version: 1, scope: "acme/game", entries: [] }));
      }
      if (t >= 12 * 60_000) end(0);
    });
    expect(added).toBe(true);
    expect(readSession(io, files).last?.why).not.toBe("the hive's rules, config or role changed");
    const sent = io.readFile(files.prompt);
    expect(sent.ok && sent.value).toContain("settled search");
  });

  it("team memory says answers go in the settled log, and the newer confirmed settled entry wins over a memory line", () => {
    const prompt = buildPrompt({ ...base, memory: "- a line" });
    expect(prompt).toMatch(/answers to Decisions and members' product calls go in the settled log/);
    expect(prompt).toMatch(/newer confirmed settled entry wins/);
  });
});

describe("team memory in the prompt (#385)", () => {
  const MEMORY = "- 2026-12-07 (Bob): reviews go to Alice first.\n";
  const memoryPath = join(P.config(HIVE), "memory.md");
  const base = { login: "alice", hive, live, doneCmd: "d", rules: RULES };

  it("the prompt carries the team memory after the hive rules and before this pass", () => {
    const prompt = buildPrompt({ ...base, memory: MEMORY });
    const at = prompt.indexOf("- 2026-12-07 (Bob): reviews go to Alice first.");
    expect(at).toBeGreaterThan(prompt.indexOf("Never run gh pr merge"));
    expect(at).toBeLessThan(prompt.indexOf("# This pass"));
    expect(prompt).toContain(`# Team memory (memory.md in the config repo ${HIVE})`);
  });

  it("the section describes the route a session can complete: hive memory, through the hub, never a config-repo PR (#596)", () => {
    const prompt = buildPrompt({ ...base, memory: MEMORY });
    const section = prompt.slice(prompt.indexOf("# Team memory"), prompt.indexOf("# This pass"));
    for (const words of [`hive memory add --in ${HIVE}`, "--text-file", "--by", "--source", "--replaces-file <f>", `hive memory remove --in ${HIVE} --line-file <f>`, "./work/<your login>/", "<<'EOF'", "never open a PR to the config repo", "never edit ./config"]) {
      expect(section, words).toContain(words);
    }
    expect(prompt).not.toContain("carry through to merged");
    expect(prompt).not.toContain("small PR");
    // a whole line is only ever passed in a file: quoting one breaks on an apostrophe, and its backticks then run
    expect(prompt).not.toMatch(/--(replaces|line|text)(?![-\w])/);
  });

  it("an existing hive's old header no longer tells a session to open a PR (#596)", () => {
    const old = "# Team memory\n\nStanding preferences every hive session should know. Add a dated line with who said it, in a small PR to this repo. Answers to Decisions go in the settled log (the decisions/ folder), not here.\n";
    const prompt = buildPrompt({ ...base, memory: `${old}${MEMORY}` });
    expect(prompt).not.toContain("small PR");
    expect(prompt).toContain("Standing preferences every hive session should know. Lines are added with `hive memory add` and replaced or removed with `hive memory`, through the hub. Answers to Decisions go in the settled log");
    expect(prompt).toContain("- 2026-12-07 (Bob): reviews go to Alice first.");
  });

  it("names the command line the runner gives, and where there is no memory yet says how to add the first line (#596)", () => {
    const memoryCmd = "/usr/bin/node /rel/cli.js memory";
    expect(buildPrompt({ ...base, memoryCmd, memory: MEMORY })).toContain(`${memoryCmd} add --in ${HIVE}`);
    const none = buildPrompt({ ...base, memoryCmd });
    expect(none).not.toContain("# Team memory");
    expect(none).toContain(`${memoryCmd} add --in ${HIVE} --text-file`);
    expect(none.indexOf(memoryCmd)).toBeGreaterThan(none.indexOf("# This pass"));
    expect(buildPrompt(base)).not.toContain("memory add");
  });

  it("a missing or blank memory.md gives no section", () => {
    const io = world();
    expect(readTeamMemory(io, P, HIVE)).toEqual({ ok: true, value: null });
    expect(buildPrompt({ ...base, memory: null })).not.toContain("# Team memory");
    expect(buildPrompt(base)).not.toContain("# Team memory");
    const blank = world({ [memoryPath]: "  \n\n" });
    expect(readTeamMemory(blank, P, HIVE)).toEqual({ ok: true, value: null });
  });

  it("an oversize memory.md is cut at a whole line under the cap, with a note", () => {
    const lines = Array.from({ length: 2000 }, (_, n) => `- line ${n}: a team preference that applies to every session.`);
    const big = lines.join("\n");
    const shown = memoryText(big);
    const [kept] = shown.split("\n\n[memory.md is");
    expect(kept!.length).toBeLessThanOrEqual(TEAM_MEMORY_MAX_CHARS);
    expect(lines).toContain(kept!.split("\n").at(-1));
    expect(shown).toContain(`[memory.md is ${big.length} characters, over the ${TEAM_MEMORY_MAX_CHARS}-character cap`);
    expect(shown).toContain("replace or remove stale lines with `hive memory`");
    expect(shown).not.toContain("the PR");
    const prompt = buildPrompt({ ...base, memory: big });
    expect(prompt).toContain("- line 0:");
    expect(prompt).not.toContain("- line 1999:");
    expect(prompt).toContain("[memory.md is");
  });

  it("a pass's prompt file has the memory the config repo holds when the pass starts", async () => {
    const io = world({ [memoryPath]: MEMORY });
    await loop(io, 1, (_n, t, end) => t >= 5 * 60_000 && end(0));
    const sent = io.readFile(files.prompt);
    expect(sent.ok && sent.value).toContain("- 2026-12-07 (Bob): reviews go to Alice first.");
    expect(sent.ok && sent.value).toMatch(new RegExp(`cli\\.js\\S* memory add --in ${HIVE} `));
  });

  it("with no memory.md, the pass's prompt has no team memory section", async () => {
    const io = world();
    await loop(io, 1, (_n, t, end) => t >= 5 * 60_000 && end(0));
    const sent = io.readFile(files.prompt);
    expect(sent.ok && sent.value).not.toContain("# Team memory");
  });
});

// #428: each pass runs on the model its job gets from hive.json's models (the default when the file names none)
describe("the model per job (#428)", () => {
  beforeEach(clearPathsCache);
  const withModels = (models?: Partial<HiveModels>): HiveConfig => ({ ...hive, settings: { ...hive.settings, ...(models ? { models } : {}) } });
  /** heard from just now each time the runner asks: an old state names no triagemaster (#683) */
  const tmLive = (io: FakeIo): Live => ({ tm: { login: "alice", machineId: "m-1", since: 0 }, receivedAt: io.now() });
  const flagArg = (io: FakeIo, n: number, flag: string) => {
    const a = io.spawned[n]!.args;
    return a[a.indexOf(flag) + 1];
  };
  const modelArg = (io: FakeIo, n: number) => flagArg(io, n, "--model");
  const effortArg = (io: FakeIo, n: number) => flagArg(io, n, "--effort");
  const endAfterFive = (_n: number, t: number, end: (code: number) => void) => t >= 5 * 60_000 && end(0);

  it("a developer's ticket pass runs on the dev model and effort: sonnet at high by default, the hive's choice when it names one, logged", async () => {
    const io = world();
    const logs: string[] = [];
    await loop(io, 1, endAfterFive, { log: (l) => logs.push(l) });
    expect([modelArg(io, 0), effortArg(io, 0)]).toEqual(["sonnet", "high"]);
    expect(logs.some((l) => /starting pass: .* \(model sonnet, effort high\)$/.test(l))).toBe(true);
    const io2 = world();
    await loop(io2, 1, endAfterFive, { current: () => ({ hive: withModels({ devPass: { model: "claude-opus-4-1", effort: "max" } }), live, why: null }) });
    expect([modelArg(io2, 0), effortArg(io2, 0)]).toEqual(["claude-opus-4-1", "max"]);
  });

  it("a channel-message-only wake runs on the wake model (haiku by default)", async () => {
    const inboxAt = (io: FakeIo) => {
      const recvAt = io.now() - 1000;
      writeJson(io, P.inbox(HIVE), { messages: [{ type: "channel", id: "q-3", hive: HIVE, from: "bob", kind: "ASK", to: "alice", ref: null, text: "ping", at: recvAt - 1000, recvAt }] });
    };
    const io = world();
    io.on("gh api graphql -f", out(JSON.stringify(graphqlRepo({ issues: [] }))));
    inboxAt(io);
    await loop(io, 1, endAfterFive);
    expect(modelArg(io, 0)).toBe("haiku");
    const io2 = world();
    io2.on("gh api graphql -f", out(JSON.stringify(graphqlRepo({ issues: [] }))));
    inboxAt(io2);
    await loop(io2, 1, endAfterFive, { current: () => ({ hive: withModels({ wake: { model: "sonnet", effort: "medium" } }), live, why: null }) });
    expect([modelArg(io2, 0), effortArg(io2, 0)]).toEqual(["sonnet", "medium"]);
  });

  it("a triagemaster pass runs on the triagemaster model", async () => {
    const io = world();
    io.on("gh api graphql -f", out(JSON.stringify(graphqlRepo({ issues: [{ number: 8, labels: [] }] }))));
    await loop(io, 1, endAfterFive, { current: () => ({ hive: withModels({ tmPass: { model: "opus", effort: "xhigh" } }), live: tmLive(io), why: null }) });
    expect([modelArg(io, 0), effortArg(io, 0)]).toEqual(["opus", "xhigh"]);
  });

  it("a PR review runs on the review model, and on the risky one when the PR's paths touch saves", async () => {
    const io = world();
    io.on("gh api graphql -f", out(JSON.stringify(graphqlRepo({ issues: [], prs: [{ number: 3, author: "bob", labels: [] }] }))));
    io.on("gh pr view 3", out(JSON.stringify({ files: [{ path: "src/ui/menu.ts" }] })));
    await loop(io, 1, endAfterFive, { current: () => ({ hive, live: tmLive(io), why: null }) });
    expect(modelArg(io, 0)).toBe("sonnet");
    expect(io.calls.some((c) => c.startsWith("gh pr view 3 -R acme/game --json files"))).toBe(true);
    const io2 = world();
    // the same PR at the same head commit: the cache would answer with the first run's paths, so clear it for this run
    clearPathsCache();
    io2.on("gh api graphql -f", out(JSON.stringify(graphqlRepo({ issues: [], prs: [{ number: 3, author: "bob", labels: [] }] }))));
    io2.on("gh pr view 3", out(JSON.stringify({ files: [{ path: "src/save/slots.ts" }] })));
    await loop(io2, 1, endAfterFive, { current: () => ({ hive, live: tmLive(io2), why: null }) });
    expect(modelArg(io2, 0)).toBe("opus");
  });

  it("a PR with a networking label is risky without reading its paths, and a PR whose paths cannot be read is risky too", async () => {
    const io = world();
    io.on("gh api graphql -f", out(JSON.stringify(graphqlRepo({ issues: [], prs: [{ number: 4, author: "bob", labels: ["networking"] }] }))));
    await loop(io, 1, endAfterFive, { current: () => ({ hive, live: tmLive(io), why: null }) });
    expect(modelArg(io, 0)).toBe("opus");
    expect(io.calls.some((c) => c.startsWith("gh pr view"))).toBe(false);
    const io2 = world();
    io2.on("gh api graphql -f", out(JSON.stringify(graphqlRepo({ issues: [], prs: [{ number: 5, author: "bob", labels: [] }] }))));
    await loop(io2, 1, endAfterFive, { current: () => ({ hive, live: tmLive(io2), why: null }) });
    expect(modelArg(io2, 0)).toBe("opus");
  });

  it("a model the site changes runs on the next pass, not the one already running", async () => {
    const io = world();
    let cfg = withModels();
    await loop(
      io,
      2,
      (n, t, end) => {
        if (t < 5 * 60_000) return;
        // the first pass ends unclean, so the second starts at once; the site's change lands between them
        if (n === 0) cfg = withModels({ devPass: { model: "claude-opus-4-1", effort: "max" } });
        end(n === 0 ? 1 : 0);
      },
      { current: () => ({ hive: cfg, live, why: null }) },
    );
    expect([modelArg(io, 0), effortArg(io, 0), modelArg(io, 1), effortArg(io, 1)]).toEqual(["sonnet", "high", "claude-opus-4-1", "max"]);
  });
});

// #426: the account's long-lived sign-in
describe("session runner: long-lived token", () => {
  const TOKEN = `sk-ant-oat01-${"a1B2c3D4e5-_".repeat(8)}`;

  it("runs claude with the stored token as CLAUDE_CODE_OAUTH_TOKEN, and scrubs it from the pass's log", async () => {
    const io = world();
    io.platform = "linux";
    await putToken(io, P, "alice", TOKEN);
    await loop(io, 1, (_n, t, end) => {
      io.files.set(files.log, `printenv said CLAUDE_CODE_OAUTH_TOKEN=${TOKEN} and sk-ant-oat01-${"z".repeat(30)}\n`);
      if (t >= 5 * 60_000) end(0);
    });
    expect(io.spawned[0]!.env).toMatchObject({ GH_TOKEN: "tok-alice", CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(io.files.get(files.log)).toBe("printenv said CLAUDE_CODE_OAUTH_TOKEN=[token] and [token]\n");
    expect([...io.files].filter(([f, v]) => v.includes(TOKEN) && f !== slash(`${P.secrets}/alice.token`))).toEqual([]);
  });

  it("gives no token variable when none is stored, and runs on the normal login when the store cannot be read (said without the value)", async () => {
    const io = world();
    io.platform = "linux";
    await loop(io, 1, (_n, t, end) => t >= 5 * 60_000 && end(0));
    expect(io.spawned[0]!.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    const io2 = world();
    io2.platform = "linux";
    await putToken(io2, P, "alice", TOKEN);
    io2.files.set(`${P.secrets}/alice.token`, "junk");
    const logs: string[] = [];
    await loop(io2, 1, (_n, t, end) => t >= 5 * 60_000 && end(0), { log: (l) => logs.push(l) });
    expect(io2.spawned[0]!.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(logs.join("\n")).toContain("long-lived token not used");
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  it("says to run the one command when a pass exits at once and the log reads like an authentication refusal", async () => {
    const io = world();
    io.platform = "linux";
    await putToken(io, P, "alice", TOKEN);
    const logs: string[] = [];
    await loop(io, 1, () => {}, { log: (l) => logs.push(l) }, (end) => (io.files.set(files.log, "API Error: 401 authentication_error\n"), end(1)));
    expect(logs.find((l) => l.includes("short pass"))).toContain("hive token alice");
  });

  it("does not read a #401 in the log as a refused token", async () => {
    const io = world();
    io.platform = "linux";
    await putToken(io, P, "alice", TOKEN);
    const logs: string[] = [];
    await loop(io, 1, () => {}, { log: (l) => logs.push(l) }, (end) => (io.files.set(files.log, "merged PR #401 and issue #4010\n"), end(1)));
    expect(logs.find((l) => l.includes("short pass"))).not.toContain("hive token");
  });

  it("says so when the log cannot be cleaned: it is deleted, and when it cannot be deleted either the log names the file", async () => {
    const io = world();
    io.platform = "linux";
    await putToken(io, P, "alice", TOKEN);
    const bad = (_: string, __: string) => ({ ok: false as const, error: "EROFS" });
    io.files.set("/l/x.log", `leak ${TOKEN}`);
    const realWrite = io.writeFile;
    io.writeFile = (path, data) => (path === "/l/x.log" ? bad(path, data) : realWrite(path, data));
    const r1 = scrubLog(io, "/l/x.log", TOKEN);
    expect(r1).toMatchObject({ ok: false, error: expect.stringContaining("deleted it") });
    expect(io.files.has("/l/x.log")).toBe(false);
    io.files.set("/l/x.log", `leak ${TOKEN}`);
    const realRemove = io.remove;
    io.remove = (path) => (path === "/l/x.log" ? { ok: false, error: "EBUSY" } : realRemove(path));
    const r2 = scrubLog(io, "/l/x.log", TOKEN);
    expect(r2).toMatchObject({ ok: false, error: expect.stringContaining("MAY STILL HOLD A TOKEN") });
    expect(JSON.stringify(r2)).not.toContain(TOKEN);
    // a clean or missing log is fine
    expect(scrubLog(io, "/l/none.log", TOKEN)).toEqual(ok(undefined));
  });

  it("logs the failure when a pass's log could not be cleaned", async () => {
    const io = world();
    io.platform = "linux";
    await putToken(io, P, "alice", TOKEN);
    const logs: string[] = [];
    const realWrite = io.writeFile;
    io.writeFile = (path, data) => (path === files.log ? { ok: false, error: "EROFS" } : realWrite(path, data));
    await loop(io, 1, (_n, t, end) => {
      io.files.set(files.log, `leak ${TOKEN}\n`);
      if (t >= 5 * 60_000) end(0);
    }, { log: (l) => logs.push(l) });
    expect(logs.some((l) => l.includes("could not clean") && !l.includes(TOKEN))).toBe(true);
    expect(io.files.has(files.log)).toBe(false);
  });

  it("the pass prompt forbids printing the token", () => {
    const text = buildPrompt({ login: "alice", hive, live, doneCmd: "d", msgCmd: "m", rules: RULES, usage: {}, memory: null });
    expect(text).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(text).toContain("Never print");
  });
});

// #636: a pass no runner owns (the old daemon of the upgrade that ships this left one, or its runner was SIGKILLed)
describe("a leftover pass of the account (#636)", () => {
  const passCommand = (prompt: string) => `claude -p Start your pass now. --model sonnet --append-system-prompt-file ${prompt} --plugin-dir /old/core/plugin --verbose`;
  const short = (_n: number, t: number, end: (code: number) => void) => t >= 5 * 60_000 && end(0);

  /** the leftover claude, and a tool shell under it */
  function orphaned(files_: Record<string, string> = {}) {
    const io = world(files_);
    io.procs.set(500, { pid: 500, ppid: 1, command: passCommand(files.prompt) });
    io.procs.set(501, { pid: 501, ppid: 500, command: "zsh -c sleep 600" });
    return io;
  }

  it("is ended, with what it started, before the runner starts a pass or moves the log", async () => {
    const io = orphaned({ [files.log]: "the leftover pass's stream\n" });
    const logs: string[] = [];
    let atKill: string | undefined;
    const killTree = io.killTree;
    io.killTree = (pid, expect) => {
      atKill = io.files.get(files.log);
      return killTree(pid, expect);
    };
    let atStart: number[] = [];
    await loop(io, 1, short, { log: (l) => logs.push(l) }, () => (atStart = [...io.procs.keys()]));
    expect(atStart).toEqual([io.spawned[0]!.pid]);
    expect(io.trees).toEqual([{ pid: 500, expect: undefined }]);
    expect(atKill).toBe("the leftover pass's stream\n");
    expect(logs.filter((l) => l.includes("ended a leftover pass (pid 500)"))).toHaveLength(1);
  });

  it("keeps the runner from starting any pass while it survives, and says why", async () => {
    const io = orphaned();
    io.killTree = () => ok(undefined);
    const logs: string[] = [];
    const sleep = io.sleep;
    let ticks = 0;
    let idleWhy: string | null = null;
    io.sleep = (ms) => {
      if (ms === CHECK_MS && io.procs.has(500) && ++ticks === 5) {
        expect(io.spawned).toEqual([]);
        idleWhy = readSession(io, files).idleWhy;
        io.procs.delete(500);
      }
      return sleep(ms);
    };
    await loop(io, 1, short, { log: (l) => logs.push(l) });
    expect(idleWhy).toBe("a leftover pass is still running (pid 500): no new pass until it ends");
    expect(logs.filter((l) => l.includes("no pass: a leftover pass"))).toHaveLength(1);
    expect(io.spawned).toHaveLength(1);
  });

  it("is ended when the runner starts, also with no pass to start", async () => {
    const io = orphaned();
    const sleep = io.sleep;
    let ticks = 0;
    io.sleep = (ms) => {
      if (ms === CHECK_MS && ++ticks > 1) throw new Error("stop");
      return sleep(ms);
    };
    await expect(loop(io, 1, short, { current: () => ({ hive, live: null, why: "no live state from the hub" }) })).rejects.toThrow("stop");
    expect(io.spawned).toEqual([]);
    expect([...io.procs.keys()]).toEqual([]);
  });

  it("is only this account's pass in this hive: every other process is left alone", async () => {
    const io = world();
    const others = [
      passCommand(sessionFiles(P, HIVE, "bob").prompt),
      passCommand(sessionFiles(P, "acme/solo-hive", "alice").prompt),
      passCommand(`${files.prompt}.bak`),
      "claude --resume",
      `vim ${files.prompt}`,
      // another pass whose start message quotes alice's: the flag claude got is the last one
      `claude -p run --append-system-prompt-file ${files.prompt} then --append-system-prompt-file ${sessionFiles(P, HIVE, "bob").prompt} --verbose`,
    ];
    others.forEach((command, i) => io.procs.set(600 + i, { pid: 600 + i, ppid: 1, command }));
    await loop(io, 1, short);
    expect(io.killed).toEqual([]);
    expect(io.spawned).toHaveLength(1);
    expect([...io.procs.keys()]).toEqual(others.map((_, i) => 600 + i));
  });

  it("does not stop the work when the process list cannot be read", async () => {
    const io = world();
    io.processes = async () => err("ps: not found");
    const logs: string[] = [];
    await loop(io, 1, short, { log: (l) => logs.push(l) });
    expect(io.spawned).toHaveLength(1);
    expect(logs.some((l) => l.includes("cannot look for a leftover pass: ps: not found"))).toBe(true);
  });

  it("is found by its prompt file, also where the path holds spaces and Windows quotes it", () => {
    const unix = "/Users/A B/.claude-hive/cache/session.acme__hive.alice.prompt.md";
    const win = "C:\\Users\\A B\\.claude-hive\\cache\\session.acme__hive.alice.prompt.md";
    expect(isPassOf(passCommand(unix), unix)).toBe(true);
    expect(isPassOf(`claude -p x --append-system-prompt-file ${unix}`, unix)).toBe(true);
    expect(isPassOf(`"C:\\bin\\claude.exe" -p "Start your pass now." --append-system-prompt-file "${win}" --verbose`, win)).toBe(true);
    expect(isPassOf(`claude.exe -p x --append-system-prompt-file "${win}.bak"`, win)).toBe(false);
    expect(isPassOf(`type "${win}"`, win)).toBe(false);
  });
});

describe("ending a pass (#636)", () => {
  it("ends what the pass started too, in groups of their own", async () => {
    const io = world();
    await loop(io, 1, () => {
      const claude = io.spawned[0]!.pid;
      io.procs.set(700, { pid: 700, ppid: claude, command: "zsh -c sleep 600" });
    });
    expect(readSession(io, files).last?.why).toBe("pass reached the 2 h cap");
    expect(io.procs.has(700)).toBe(false);
  });
});

// #683: a machine cut off from the hub kept telling its session it was the triagemaster, on a live state the hub had moved on from
describe("a stale live state names no triagemaster (#683)", () => {
  const STALE = TM_FRESH_MS + 1;
  const mine = (io: FakeIo, age = 0): Live => ({ tm: { login: "alice", machineId: "m-1", since: 0 }, receivedAt: io.now() - age });
  const UNTAGGED = out(JSON.stringify(graphqlRepo({ issues: [{ number: 8, labels: [] }] })));
  /** the loop until it has slept `ticks` times with no pass of its own running; `current` is asked as the runner asks it */
  async function ticksOf(io: FakeIo, ticks: number, current: LoopOptions["current"]) {
    installPlugin(io);
    io.on("gh api graphql", UNTAGGED);
    let n = 0;
    io.onSleep = () => {
      if (++n > ticks) throw new Error("stop");
    };
    await expect(
      runSessionLoop(io, P, { hive: HIVE, login: "alice", cwd: "/", claudeConfigDir: "~", pluginDir: PLUGIN, cliCmd: ["hive"], gh: new GhAs(io), log: () => {}, current }),
    ).rejects.toThrow("stop");
  }

  it("the prompt of a session whose live state is old, or whose age is unknown, says developer", () => {
    const at = 100 * TM_FRESH_MS;
    const say = (age: number | null) =>
      buildPrompt({ login: "bob", hive, live: { ...live, receivedAt: at - (age ?? 0) }, doneCmd: "d", rules: RULES, ...(age === null ? {} : { now: at }) });
    expect(say(0)).toContain("Your role this pass: triagemaster");
    expect(say(TM_FRESH_MS)).toContain("Your role this pass: triagemaster");
    expect(say(STALE)).toContain("Your role this pass: developer");
    expect(say(null)).toContain("Your role this pass: developer");
  });

  it("starts no pass at all while the old state names this account, and says why", async () => {
    const io = world();
    const cached = mine(io, STALE);
    await ticksOf(io, 3, () => ({ hive, live: cached, why: null }));
    expect(io.spawned).toEqual([]);
    expect(readSession(io, files).idleWhy).toMatch(/waiting for the hub/);
  });

  it("starts no pass when the state goes old between the first look and the prompt", async () => {
    const io = world();
    let asked = 0;
    await ticksOf(io, 1, () => ({ hive, live: mine(io, asked++ === 0 ? 0 : STALE), why: null }));
    expect(io.spawned).toEqual([]);
  });

  it("ends a running triagemaster pass once, starts nothing while cut off, and a triagemaster pass when the hub is heard again", async () => {
    const io = world();
    io.on("gh api graphql -f", UNTAGGED);
    const start = io.now();
    const heard = () => {
      const t = io.now() - start;
      // the hub is last heard 10 minutes in, and again 40 minutes in
      return mine(io, t < 10 * 60_000 || t >= 40 * 60_000 ? 0 : t - 10 * 60_000);
    };
    const startedAt: number[] = [];
    const prompts: string[] = [];
    const before: ReturnType<typeof readSession>["last"][] = [];
    await loop(
      io,
      2,
      (n, t, end) => {
        if (n === 1 && t >= 5 * 60_000) end(0);
      },
      { current: () => ({ hive, live: heard(), why: null }) },
      () => {
        startedAt.push(io.now() - start);
        before.push(readSession(io, files).last);
        const p = io.readFile(files.prompt);
        prompts.push(p.ok ? p.value : "");
      },
    );
    expect(io.killed.length).toBe(1);
    // ended when the state went old, not at the runner's cap
    expect(before[1]).toMatchObject({ why: "the hive's rules, config or role changed" });
    expect(before[1]!.seconds).toBeLessThan(20 * 60);
    expect(startedAt[1]).toBeGreaterThanOrEqual(40 * 60_000);
    expect(prompts.map((p) => /Your role this pass: (\w+)/.exec(p)?.[1])).toEqual(["triagemaster", "triagemaster"]);
  });

  it("still starts passes after a crash backoff longer than the freshness window (review)", async () => {
    const io = world();
    io.on("gh api graphql -f", UNTAGGED);
    let asked = 0;
    const current = () => {
      // the fake clock never ends a loop that starts nothing, so it is ended here
      if (++asked > 200) throw new Error("no further pass");
      return { hive, live: mine(io), why: null };
    };
    // claude exits the moment it starts, so the third short pass backs off for longer than TM_FRESH_MS
    await loop(io, 4, () => {}, { current }, (end) => end(1));
    expect(io.spawned.length).toBe(4);
  });

  it("a gap shorter than the freshness window ends nothing", async () => {
    const io = world();
    io.on("gh api graphql -f", UNTAGGED);
    const start = io.now();
    await loop(io, 1, (_n, t, end) => t >= 20 * 60_000 && end(0), {
      current: () => {
        const t = io.now() - start;
        return { hive, live: mine(io, t < 10 * 60_000 ? 0 : Math.min(t - 10 * 60_000, TM_FRESH_MS)), why: null };
      },
    });
    expect(io.killed).toEqual([]);
  });
});
