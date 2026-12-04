// Make the machine match the desired state (spec module 4). It clones missing checkouts and fast-forwards existing
// ones. It never touches a checkout that is dirty or off its default branch: that is reported as a problem, and check
// P01 FAILs on it. Whatever it could not do is returned, never dropped.
import { join } from "node:path";
import { checkoutState, gh, git } from "./io/git.js";
import type { Io } from "./io/types.js";
import type { Desired } from "./resolve.js";

export interface ReconcileReport {
  actions: string[];
  problems: { scope: string; error: string }[];
}

export async function reconcileCheckouts(io: Io, desired: Desired): Promise<ReconcileReport> {
  const report: ReconcileReport = { actions: [], problems: [] };
  for (const hive of desired.hives) {
    if (!hive.configOk) continue;
    for (const { repo, dir } of hive.checkouts) {
      const scope = `${hive.id}:${repo}`;
      if (!io.exists(join(dir, ".git"))) {
        if (io.exists(dir)) {
          report.problems.push({ scope, error: `${dir} exists but is not a git checkout; not touching it` });
          continue;
        }
        const c = await gh(io, "repo", "clone", repo, dir, "--", "--quiet");
        if (c.ok) report.actions.push(`cloned ${repo}`);
        else report.problems.push({ scope, error: `clone failed: ${c.error}` });
        continue;
      }
      const f = await git(io, dir, "fetch", "--quiet", "--prune", "origin");
      if (!f.ok) {
        report.problems.push({ scope, error: `fetch failed: ${f.error}` });
        continue;
      }
      const s = await checkoutState(io, dir);
      if (!s.ok) {
        report.problems.push({ scope, error: s.error });
        continue;
      }
      const st = s.value;
      if (st.branch !== st.defaultBranch) {
        report.problems.push({ scope, error: `on branch "${st.branch || "(detached)"}", not ${st.defaultBranch}; the main checkout is never worked in` });
        continue;
      }
      if (!st.clean) {
        report.problems.push({ scope, error: "has uncommitted changes; the main checkout is never worked in" });
        continue;
      }
      if (st.head === st.remoteHead) continue;
      const m = await git(io, dir, "merge", "--quiet", "--ff-only", `origin/${st.defaultBranch}`);
      if (m.ok) report.actions.push(`updated ${repo}`);
      else report.problems.push({ scope, error: `fast-forward failed: ${m.error}` });
    }
  }
  return report;
}
