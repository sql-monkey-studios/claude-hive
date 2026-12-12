// The member plugin's session-start hook (#496): a few lines inside a hive project, cached 5 minutes, "hub unreachable" rather
// than nothing, silent everywhere else.
import { describe, expect, it } from "vitest";
import type { BoardEntry } from "../src/claim.js";
import { out } from "../src/io/fake.js";
import { BRIEF_LINES, HOOK_CACHE_MS, capLines, memberHook } from "../src/memberhook.js";
import { HIVE, P, PROJ, hiveFiles, world } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const CWD = "/work/game";
const HUB = `HTTP GET https://hub.example/hives/${HIVE}/board`;
const entry = (n: number, over: Partial<BoardEntry> = {}): BoardEntry => ({
  project: PROJ, projectName: "game", number: n, title: `ticket ${n}`, url: `https://x/${n}`, holder: "bob", human: false, state: "working", lastPush: Math.floor((NOW - 3600_000) / 1000), pr: null, touches: [], ...over,
});

function rig(o: { remote?: string | null; board?: BoardEntry[]; hub?: "ok" | "down"; files?: Record<string, string> } = {}) {
  const io = world({ ...hiveFiles(), ...o.files });
  io.setNow(NOW);
  const state = { board: o.board ?? [], hub: o.hub ?? "ok", boardCalls: 0 };
  io.on("gh auth token --user mia", out("tok-mia\n"))
    .on("gh api user --jq .login", out("mia\n"))
    .on(`git -C ${CWD} remote get-url origin`, o.remote === null ? out("", 1, "fatal: not a git repository") : out(`${o.remote ?? "https://github.com/acme/game.git"}\n`))
    .on(HUB, () => {
      state.boardCalls++;
      return state.hub === "down" ? { ok: false as const, error: "ECONNREFUSED" } : { ok: true as const, value: { code: 0, stdout: JSON.stringify({ hive: HIVE, board: state.board, unread: [] }), stderr: "" } };
    });
  const said: string[] = [];
  const run = (env: Record<string, string | undefined> = {}, cwd = CWD) => memberHook(io, P, { cwd, env, say: (l) => said.push(l) });
  return { io, state, said, run };
}

describe("member plugin session-start hook", () => {
  it("in a hive project prints the member's own blocked PR first, then what is in development and who holds it", async () => {
    const r = rig({ board: [entry(4), entry(5, { holder: "mia", human: true, state: "review blocked", pr: { number: 9, url: "https://x/pr/9" } as BoardEntry["pr"] })] });
    expect(await r.run()).toBe(0);
    expect(r.said[0]).toMatch(/^ACTION: your #5 is review blocked/);
    expect(r.said.join("\n")).toContain("#4 ticket 4: bob, working");
    expect(r.said.join("\n")).toContain("#5 ticket 5: mia (human), review blocked");
    expect(r.said.length).toBeLessThanOrEqual(BRIEF_LINES);
  });

  it("never prints more than 10 lines", async () => {
    const r = rig({ board: Array.from({ length: 25 }, (_, i) => entry(i + 1)) });
    await r.run();
    expect(r.said).toHaveLength(BRIEF_LINES);
    expect(r.said[BRIEF_LINES - 1]).toMatch(/^…and \d+ more: run `hive board`/);
    expect(capLines(["a", "b"])).toEqual(["a", "b"]);
  });

  it("asks the hub once in 5 minutes, and again after that", async () => {
    const r = rig({ board: [entry(4)] });
    await r.run();
    const first = [...r.said];
    r.said.length = 0;
    r.io.setNow(NOW + HOOK_CACHE_MS - 1000);
    await r.run();
    expect(r.state.boardCalls).toBe(1);
    expect(r.said).toEqual(first);
    r.state.board = [entry(4), entry(6)];
    r.io.setNow(NOW + HOOK_CACHE_MS);
    r.said.length = 0;
    await r.run();
    expect(r.state.boardCalls).toBe(2);
    expect(r.said.join("\n")).toContain("#6 ticket 6");
  });

  it("keeps each gh login's lines apart: a second account never sees the first one's ACTION line", async () => {
    const r = rig({ board: [entry(5, { holder: "mia", human: true, state: "review blocked" })] });
    await r.run();
    expect(r.said[0]).toMatch(/^ACTION: your #5/);
    r.said.length = 0;
    r.io.on("gh api user --jq .login", out("bob\n")).on("gh auth token --user bob", out("tok-bob\n"));
    await r.run();
    expect(r.state.boardCalls).toBe(2);
    expect(r.said.join("\n")).not.toMatch(/ACTION/);
  });

  it("says the hub is unreachable instead of nothing, and does not cache that", async () => {
    const r = rig({ hub: "down" });
    expect(await r.run()).toBe(0);
    expect(r.said).toHaveLength(1);
    expect(r.said[0]).toMatch(/^hub unreachable: the list of what is in development is missing, not empty/);
    r.state.hub = "ok";
    r.said.length = 0;
    await r.run();
    expect(r.said.join("\n")).toContain("nothing is in development in acme/game");
  });

  it("is silent outside a hive project: another repo, no git remote, no hive on the machine, a hive's own session", async () => {
    for (const r of [
      rig({ remote: "https://github.com/someone/else.git" }),
      rig({ remote: "https://github.com/mia/game.git" }),
      rig({ remote: null }),
      (() => {
        const x = rig();
        x.io.remove(P.machineFile);
        return x;
      })(),
    ]) {
      expect(await r.run()).toBe(0);
      expect(r.said).toEqual([]);
      expect(r.state.boardCalls).toBe(0);
    }
    const s = rig();
    expect(await s.run({ HIVE_SESSION: "acme/acme-hive:alice" })).toBe(0);
    expect(await s.run({}, `${P.root}/hives/acme__acme-hive/work/alice/acme__game/7`)).toBe(0);
    expect(s.said).toEqual([]);
    expect(s.state.boardCalls).toBe(0);
  });
});
