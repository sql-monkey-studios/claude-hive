// Re-run a red main once when it never got going (#461, check P06). On 2026-12-11 match3's main went red because Docker
// Hub answered 504 while a job was in "Initialize containers"; the code was fine, and re-running the failed jobs by hand
// turned main green. The tracker (tracker.ts) reads why main is red; this is the one thing the core does about it, and
// only on the TM's machine so exactly one daemon asks.
//
//  - only runs that died before any real step (tracker.ts `setupOnly`) and have not been re-run (`attempt` 1) qualify;
//    a failure in a build, test, export or deploy step is never re-run, and P06 fires on it as before;
//  - once per run: GitHub counts re-runs (`run_attempt`), and a local record of the run ids already asked for covers the
//    minutes before the tracker's snapshot shows the new attempt, so a re-run never loops;
//  - if the re-run fails too, its attempt is 2 and P06 FAILs (rules.ts).
import { join } from "node:path";
import type { GhAs } from "./io/ghas.js";
import { readJson, writeJson, type Io } from "./io/types.js";
import type { Paths } from "./paths.js";
import { rerunnable, type MainFailure, type ProjectSnapshot } from "./tracker.js";

/** the record keeps this many run ids, newest last */
const KEEP = 200;

interface RerunRecord {
  version: 1;
  /** `<repo>#<runId>` of every run this machine asked GitHub to re-run */
  asked: string[];
}

const file = (p: Paths) => join(p.cache, "main-reruns.json");

/** the runs to re-run now for one project's snapshot: none unless main is red only because of setup failures. Pure. */
export function runsToRerun(snap: ProjectSnapshot, asked: string[]): MainFailure[] {
  if (snap.mainState !== "FAILURE" && snap.mainState !== "ERROR") return [];
  const again = rerunnable(snap.mainFailures);
  return (again ?? []).filter((f) => !asked.includes(`${snap.repo}#${f.runId}`));
}

/** re-run what qualifies, as `login` (the TM); returns one action line per attempt */
export async function rerunMainSetupFailures(io: Io, p: Paths, gh: GhAs, login: string, snaps: ProjectSnapshot[]): Promise<string[]> {
  const rec = readJson<RerunRecord>(io, file(p));
  const asked = rec.ok && Array.isArray(rec.value.asked) ? rec.value.asked : [];
  const actions: string[] = [];
  for (const snap of snaps)
    for (const f of runsToRerun(snap, asked)) {
      // recorded before the call: a re-run that is asked for twice because the write failed would be worse than one missed
      asked.push(`${snap.repo}#${f.runId}`);
      writeJson(io, file(p), { version: 1, asked: asked.slice(-KEEP) } satisfies RerunRecord);
      const r = await gh.run(login, ["run", "rerun", String(f.runId), "--failed", "-R", snap.repo]);
      actions.push(
        r.ok
          ? `${snap.repo}: re-ran ${f.workflow} (run ${f.runId}) once: it failed before any step ran at ${snap.mainSha.slice(0, 7)}`
          : `${snap.repo}: could not re-run ${f.workflow} (run ${f.runId}): ${r.error}`,
      );
    }
  return actions;
}
