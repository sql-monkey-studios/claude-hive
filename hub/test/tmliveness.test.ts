// The shared triagemaster vectors (issue #185): the same file template/tools/agents/tests/tm-liveness.sh runs through
// hive-tm-liveness.sh, so the hub and every machine name the same holder from the same facts.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { tmHolder, type TmFacts } from "../src/shared/tmliveness.js";

interface Vec {
  name: string;
  incumbent?: string;
  takeover?: { holder: string; atAgo: number; untilIn: number };
  queue: { handle: string; heardAgo: number | null; tickAgo: number | null; stopIn: number; throttled?: boolean; noAccess?: boolean }[];
  want: { holder: string | null; reason: string };
}
const file = fileURLToPath(new URL("../../template/tools/agents/tests/tm-liveness-vectors.json", import.meta.url));
const vectors = JSON.parse(readFileSync(file, "utf8")) as { now: number; cases: Vec[] };

describe("tmHolder: the shared vectors", () => {
  const now = vectors.now;
  for (const c of vectors.cases)
    it(c.name, () => {
      const facts: TmFacts = {
        now,
        takeover: c.takeover ? { holder: c.takeover.holder, at: now - c.takeover.atAgo, until: now + c.takeover.untilIn } : null,
        incumbent: c.incumbent ?? null,
        queue: c.queue.map((a) => ({
          handle: a.handle,
          heard: a.heardAgo === null ? null : now - a.heardAgo,
          tick: a.tickAgo === null ? null : now - a.tickAgo,
          stopUntil: a.stopIn === 0 ? 0 : now + a.stopIn,
          throttled: !!a.throttled,
          ...(a.noAccess ? { repoAccess: false } : {}),
        })),
      };
      expect(tmHolder(facts)).toEqual(c.want);
    });
  it("has a vector for every incident it replays", () => {
    const issues = new Set(vectors.cases.map((c) => (c as unknown as { issue: number }).issue));
    for (const n of [58, 77, 129, 154, 155, 185, 214, 242]) expect(issues.has(n)).toBe(true);
  });
});
