// The checks the foundation owns (spec section 8). Each is pure. Later modules add theirs to CHECKS.
import { workflowScopeFix } from "../shared/scopes.js";
import { bootTargetMatches } from "../boot.js";
import type { Result } from "../result.js";
import { usageCheck } from "../usage.js";
import { tokenCommand } from "../io/tokenstore.js";
import { accessCheck } from "../access.js";
import { atlasCheck } from "../atlas.js";
import { atlasOn, releaseFor } from "../shared/config.js";
import { memberPluginCheck } from "../memberplugin.js";
import { upgradeWaiting, upgradeWhy } from "../release.js";
import { rerunnable, unreviewedMerges } from "../tracker.js";
export { UNREVIEWED_MERGE_MS } from "../tracker.js";
import type { CheckResult, Facts, HiveFacts, ProjectFacts, Status } from "./types.js";
import { liveStale } from "../resolve.js";

export const CONFIG_STALE_MS = 5 * 60_000;
export const GATE_LABELS = ["review-passed", "review-blocked", "conflict-risk", "verifying", "claimed-by-human"];

const r = (id: string, scope: string, status: Status, detail: string): CheckResult => ({ id, scope, status, detail });
const unknown = (id: string, scope: string, x: { ok: false; error: string }) => r(id, scope, "UNKNOWN", x.error);
const age = (ms: number) => (ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

type MachineCheck = (f: Facts) => CheckResult[];
type HiveCheck = (f: Facts, h: HiveFacts) => CheckResult[];
type ProjectCheck = (f: Facts, h: HiveFacts, p: ProjectFacts) => CheckResult[];

const M01: MachineCheck = (f) => {
  if (!f.boot.ok) return [unknown("M01", "machine", f.boot)];
  const e = f.boot.value;
  if (e.length === 0) return [r("M01", "machine", "FAIL", "no boot entry: the daemon will not start after a reboot")];
  if (e.length > 1) return [r("M01", "machine", "FAIL", `${e.length} boot entries: ${e.map((x) => x.where).join(", ")}`)];
  const one = e[0]!;
  if (!one.active) return [r("M01", "machine", "FAIL", `${one.where} exists but is not registered with the OS`)];
  if (!bootTargetMatches(one, f.bootTarget)) return [r("M01", "machine", "FAIL", `${one.where} runs "${one.command}", not this release`)];
  return [r("M01", "machine", "PASS", one.where)];
};

const M02: MachineCheck = (f) => {
  if (!f.daemons.ok) return [unknown("M02", "machine", f.daemons)];
  const d = f.daemons.value;
  if (d.length === 0) return [r("M02", "machine", "FAIL", "no daemon is running")];
  if (d.length > 1) return [r("M02", "machine", "FAIL", `${d.length} daemons running: pids ${d.join(", ")}`)];
  if (f.daemonPid !== d[0]) return [r("M02", "machine", "FAIL", `daemon pid ${d[0]} is not the one in daemon.pid (${f.daemonPid ?? "none"})`)];
  return [r("M02", "machine", "PASS", `pid ${d[0]}`)];
};

const M03: MachineCheck = (f) => {
  if (!f.remnants.ok) return [unknown("M03", "machine", f.remnants)];
  const n = f.remnants.value;
  return n.length
    ? [r("M03", "machine", "FAIL", `${n.length} old-system remnant(s): ${n.slice(0, 5).join("; ")}${n.length > 5 ? "; …" : ""}`)]
    : [r("M03", "machine", "PASS", "none")];
};

const M04: MachineCheck = (f) => {
  if (!f.machine.ok) return [];
  return f.machine.value.accounts.map((a) => {
    const scope = `account:${a.login}`;
    if (!f.ghLogins.ok) return unknown("M04", scope, f.ghLogins);
    if (!f.ghLogins.value.some((l) => l.toLowerCase() === a.login.toLowerCase()))
      return r("M04", scope, "FAIL", `gh is not signed in as ${a.login}: run \`gh auth login -s workflow\` as that account`);
    // a PASS with a note: the account does all other work, and a check that is not PASS is a FIRE (#689)
    return f.workflowScope[a.login.toLowerCase()] === false
      ? r("M04", scope, "PASS", `gh signed in, but its token has no workflow scope, so GitHub refuses its pushes to .github/workflows/: ${workflowScopeFix(a.login)}`)
      : r("M04", scope, "PASS", "gh signed in");
  });
};

const M05: MachineCheck = (f) =>
  f.hives.map((h) => {
    const scope = `hive:${h.id}`;
    if (!h.config.ok) return r("M05", scope, "UNKNOWN", "config unreadable (see H03)");
    const pin = releaseFor(h.config.value.settings, f.machine.ok ? f.machine.value.machineId : null);
    if (pin !== f.release && upgradeWaiting(f.upgrade, pin, f.now)) return r("M05", scope, "PASS", `runs ${f.release}, moves to ${pin} once its running passes end`);
    return pin === f.release ? r("M05", scope, "PASS", pin) : r("M05", scope, "FAIL", `this machine runs ${f.release}; the hive is pinned to ${pin}; ${upgradeWhy(f.upgrade, pin, f.now)}`);
  });

const M06: MachineCheck = (f) => {
  const loops = f.children.filter((c) => c.crashLoop);
  return loops.length
    ? [r("M06", "machine", "FAIL", `crash loop: ${loops.map((c) => c.id).join(", ")}`)]
    : [r("M06", "machine", "PASS", `${f.children.length} children`)];
};

/** M07 (#387): the machine is not throttled (load, heat or memory over the thresholds in throttle.ts); unsampled is UNKNOWN */
const M07: MachineCheck = (f) => {
  if (!f.throttle.ok) return [unknown("M07", "machine", f.throttle)];
  return [f.throttle.value === null ? r("M07", "machine", "PASS", "load, heat and memory under their thresholds") : r("M07", "machine", "FAIL", `throttled: ${f.throttle.value}`)];
};

const A06: MachineCheck = (f) => {
  if (!f.machine.ok) return [r("A06", "machine", "UNKNOWN", f.machine.error)];
  return f.machine.value.accounts.map((a) =>
    a.hives.length <= 1
      ? r("A06", `account:${a.login}`, "PASS", a.hives[0] ?? "no hive")
      : r("A06", `account:${a.login}`, "FAIL", `serves ${a.hives.length} hives, but multi-hive is not switched on yet; only ${a.hives[0]} is served`),
  );
};

const H01: HiveCheck = (f, h) => {
  const scope = `hive:${h.id}`;
  const s = h.sync;
  if (!s || s.fetchedAt === null) return [r("H01", scope, "FAIL", `config repo never fetched${s?.error ? `: ${s.error}` : ""}`)];
  const old = f.now - s.fetchedAt;
  if (s.error) return [r("H01", scope, "FAIL", `last fetch failed (${s.error}); last good fetch ${age(old)} ago`)];
  return old > CONFIG_STALE_MS ? [r("H01", scope, "FAIL", `last fetch ${age(old)} ago`)] : [r("H01", scope, "PASS", `at ${s.head?.slice(0, 7)}, fetched ${age(old)} ago`)];
};

const H03: HiveCheck = (_f, h) => [
  h.config.ok ? r("H03", `hive:${h.id}`, "PASS", `${h.config.value.projects.length} projects`) : r("H03", `hive:${h.id}`, "FAIL", h.config.error),
];

const H04: HiveCheck = (f, h) => {
  const scope = `hive:${h.id}`;
  if (!h.config.ok || !h.releaseTag) return [r("H04", scope, "UNKNOWN", "config unreadable (see H03)")];
  if (!h.releaseTag.ok) return [unknown("H04", scope, h.releaseTag)];
  const pin = releaseFor(h.config.value.settings, f.machine.ok ? f.machine.value.machineId : null);
  return [h.releaseTag.value ? r("H04", scope, "PASS", pin) : r("H04", scope, "FAIL", `release ${pin} is not a tag of Claude Hive`)];
};

const A01: HiveCheck = (_f, h) =>
  h.accounts.map((a) => {
    const m = h.member[a];
    const scope = `account:${a}`;
    if (!m) return r("A01", scope, "UNKNOWN", "membership not checked");
    if (!m.ok) return unknown("A01", scope, m);
    return m.value ? r("A01", scope, "PASS", `member of ${h.id}`) : r("A01", scope, "FAIL", `${a} is not a collaborator on ${h.id}`);
  });

const A05: ProjectCheck = (_f, h, p) =>
  h.accounts.map((a) => {
    const scope = `project:${h.id}:${p.repo}`;
    const x: Result<boolean> | undefined = p.push[a];
    if (!x) return r("A05", scope, "UNKNOWN", `push access of ${a} not checked`);
    if (!x.ok) return r("A05", scope, "UNKNOWN", `${a}: ${x.error}`);
    return x.value ? r("A05", scope, "PASS", `${a} can push`) : r("A05", scope, "FAIL", `${a} cannot push to ${p.repo}`);
  });

const P01: ProjectCheck = (_f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  if (!p.checkout.ok) return [r("P01", scope, "FAIL", p.checkout.error)];
  const c = p.checkout.value;
  if (c.branch !== c.defaultBranch) return [r("P01", scope, "FAIL", `on "${c.branch || "(detached)"}", not ${c.defaultBranch}`)];
  if (!c.clean) return [r("P01", scope, "FAIL", "uncommitted changes in the main checkout")];
  if (c.head !== c.remoteHead) return [r("P01", scope, "FAIL", `at ${c.head.slice(0, 7)}, remote is ${c.remoteHead.slice(0, 7)}`)];
  return [r("P01", scope, "PASS", `${c.defaultBranch} at ${c.head.slice(0, 7)}`)];
};

const P03: ProjectCheck = (_f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  if (!p.labels.ok) return [unknown("P03", scope, p.labels)];
  const have = new Set(p.labels.value);
  const missing = GATE_LABELS.filter((l) => !have.has(l));
  return [missing.length ? r("P03", scope, "FAIL", `missing labels: ${missing.join(", ")}`) : r("P03", scope, "PASS", "gate labels present")];
};

export const GATE_WAIT_MS = 2 * 3600_000;
/** labels that mean the gate has spoken, or a person is holding the PR */
export const GATE_DONE_LABELS = ["review-passed", "review-blocked", "hold"];

/** P04 (#387): the default branch carries the hive's Atlas setup: guardrails off, `ready-for-human` and `closed` human-only */
const P04: ProjectCheck = (_f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  // a hive that builds with plain Claude Code needs no Atlas setup in its projects (#550)
  if (h.config.ok && !atlasOn(h.config.value.settings)) return [r("P04", scope, "PASS", "Atlas is off for this hive: no Atlas setup needed")];
  if (!p.atlas.ok) return [unknown("P04", scope, p.atlas)];
  if (p.atlas.value === null) return [r("P04", scope, "FAIL", ".atlas/manifest.json is missing on the default branch: Atlas is not set up")];
  let m: { guardrails_mode?: unknown; human_only_states?: unknown };
  try {
    m = JSON.parse(p.atlas.value) as typeof m;
  } catch {
    return [r("P04", scope, "UNKNOWN", ".atlas/manifest.json is not valid JSON")];
  }
  const states = Array.isArray(m.human_only_states) ? m.human_only_states : [];
  const bad: string[] = [];
  if (m.guardrails_mode !== "off") bad.push(`guardrails are ${String(m.guardrails_mode ?? "unset")}, not off`);
  const missing = ["ready-for-human", "closed"].filter((s) => !states.includes(s));
  if (missing.length) bad.push(`not human-only: ${missing.join(", ")}`);
  return [bad.length ? r("P04", scope, "FAIL", bad.join("; ")) : r("P04", scope, "PASS", "guardrails off; ready-for-human and closed are human-only")];
};

/** the old system's files: its scripts, config and manifest */
export const OLD_HIVE_FILE_RE = /^(tools\/agents\/(windows\/)?(hive-[^/]*\.(sh|ps1)|hive\.conf|MANIFEST)|hive\.conf)$/;

/** P05 (#387): none of the old system's files remain on the default branch */
const P05: ProjectCheck = (_f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  if (!p.files.ok) return [unknown("P05", scope, p.files)];
  const old = p.files.value.filter((x) => OLD_HIVE_FILE_RE.test(x));
  return [
    old.length
      ? r("P05", scope, "FAIL", `${old.length} old-system file(s) on the default branch: ${old.slice(0, 5).join(", ")}${old.length > 5 ? ", …" : ""}`)
      : r("P05", scope, "PASS", "no old-system files"),
  ];
};

/** a main run that died before any step ran is given this long for the TM's daemon to re-run it once (#461) */
export const SETUP_RERUN_GRACE_MS = 10 * 60_000;

const P06: ProjectCheck = (f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  if (!p.tracker.ok) return [unknown("P06", scope, p.tracker)];
  const t = p.tracker.value;
  const st = t.mainState;
  if (st === "FAILURE" || st === "ERROR") {
    const red = `${t.defaultBranch} is red at ${t.mainSha.slice(0, 7)}`;
    // #461: a run that never got going (Docker Hub 504 in "Initialize containers") is the runner's failure, not the code's;
    // the TM's daemon re-runs it once, and only a failure after that (or in a real step) is a FIRE
    const again = rerunnable(t.mainFailures);
    if (again) {
      const names = again.map((x) => x.workflow).join(", ");
      const failedAt = Math.max(...again.map((x) => Date.parse(x.updatedAt) || 0));
      if (f.now - failedAt < SETUP_RERUN_GRACE_MS) return [r("P06", scope, "PASS", `${red}: ${names} failed before any step ran; the hive re-runs it once`)];
      return [r("P06", scope, "FAIL", `${red}: ${names} failed before any step ran and was not re-run in ${age(SETUP_RERUN_GRACE_MS)}`)];
    }
    const retried = t.mainFailures?.some((x) => x.setupOnly && x.attempt > 1);
    return [r("P06", scope, "FAIL", retried ? `${red}, and the re-run failed too` : red)];
  }
  return [r("P06", scope, "PASS", st ? `${t.defaultBranch} ${st.toLowerCase()}` : `${t.defaultBranch} has no checks`)];
};

const P07: ProjectCheck = (f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  if (!p.tracker.ok) return [unknown("P07", scope, p.tracker)];
  const waiting = p.tracker.value.prs.filter(
    (pr) =>
      !pr.isDraft &&
      !pr.author.endsWith("[bot]") &&
      !pr.labels.some((l) => GATE_DONE_LABELS.includes(l)) &&
      // a draft waits on nobody: its wait starts when it is marked ready (#663)
      f.now - Date.parse(pr.readiedAt ?? pr.createdAt) > GATE_WAIT_MS,
  );
  // #560: a reviewed PR the merger keeps skipping is as stuck as one nobody reviewed; name the merger's last reason when this machine has it
  const stuck = p.tracker.value.prs.filter(
    (pr) =>
      !pr.isDraft &&
      pr.labels.includes("review-passed") &&
      !pr.labels.includes("review-blocked") &&
      !pr.labels.includes("hold") &&
      pr.mergeable !== "CONFLICTING" &&
      pr.reviewPassedAt != null &&
      f.now - Date.parse(pr.reviewPassedAt) > GATE_WAIT_MS,
  );
  const why = (pr: { number: number }) => `#${pr.number} (${p.mergerSkips?.[String(pr.number)] ?? "merger's reason not known on this machine"})`;
  const parts = [
    ...(waiting.length ? [`waiting on the review gate over 2 h: ${waiting.map((x) => `#${x.number}`).join(", ")}`] : []),
    ...(stuck.length ? [`reviewed over 2 h ago and still not merged: ${stuck.map(why).join(", ")}`] : []),
  ];
  return [parts.length ? r("P07", scope, "FAIL", parts.join("; ")) : r("P07", scope, "PASS", `${p.tracker.value.prs.length} open PRs`)];
};

const P02: ProjectCheck = (f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  const id = `merger:${h.id}:${p.repo}`;
  const running = f.aliveChildren.filter((c) => c === id).length;
  if (!h.live) return [r("P02", scope, "UNKNOWN", "no live state from the hub, so no TM is known and nothing merges")];
  const tm = h.live.tm;
  if (!tm) return [r("P02", scope, "FAIL", "the hub has no TM for this hive, so nothing merges")];
  // a paused project still merges what passed review (#367), so it gets a merger like any other
  if (tm.machineId !== f.machineId)
    return [running ? r("P02", scope, "FAIL", "a merger runs here but this machine is not the TM's") : r("P02", scope, "PASS", `merged on ${tm.login}'s machine`)];
  // only the machine the old state names says so: elsewhere nothing changed, and a hub outage is already H02's to report
  if (liveStale(h.live, f.now)) {
    const age = `the hub's live state is ${Math.round((f.now - h.live.receivedAt) / 60_000)} min old`;
    return [running ? r("P02", scope, "FAIL", `a merger runs here but ${age}`) : r("P02", scope, "UNKNOWN", `${age}, so no merger runs on it`)];
  }
  return [running === 1 ? r("P02", scope, "PASS", `merger running as ${tm.login}`) : r("P02", scope, "FAIL", `this is the TM's machine but ${running} mergers run for it`)];
};

const A04: HiveCheck = (f, h) =>
  h.accounts.map((a) => {
    const scope = `account:${a}`;
    if (!h.config.ok) return r("A04", scope, "UNKNOWN", "config unreadable (see H03)");
    if (h.config.value.accounts[a]?.paused) return r("A04", scope, "PASS", "paused");
    if (!h.live) return r("A04", scope, "UNKNOWN", "no live state from the hub, so no session runs");
    const s = h.sessions[a];
    if (s?.crashLoop) return r("A04", scope, "FAIL", `claude exits at once: ${s.short} short passes in a row (see logs/session.*.log)`);
    const alive = f.aliveChildren.includes(`session:${h.id}:${a}`);
    if (!alive) return r("A04", scope, "FAIL", "its session runner is not running");
    return r("A04", scope, "PASS", s?.passStartedAt ? "in a pass" : (s?.idleWhy ?? "running"));
  });

/** A03 (#333): the usage snapshot is under 30 min old; missing or unreadable is UNKNOWN */
const A03: MachineCheck = (f) => (f.machine.ok ? f.machine.value.accounts.map((a) => usageCheck(a.login, f.usage[a.login], f.now)) : []);

/** the machine does not sleep while the hive runs (#375) */
const M08: MachineCheck = (f) => {
  if (!f.awake.ok) return [unknown("M08", "machine", f.awake)];
  return [r("M08", "machine", f.awake.value.prevented ? "PASS" : "FAIL", f.awake.value.detail)];
};

/**
 * P09 (#417): every PR merged into the default branch in the last 24 h passed review. A merge outside the merger (a
 * session's `gh pr merge`, a person's button) shows here even when the guard was got around. It clears once the TM
 * reviews the merged PR after the fact and labels it review-passed (and takes review-blocked off).
 */
const P09: ProjectCheck = (f, h, p) => {
  const scope = `project:${h.id}:${p.repo}`;
  if (!p.tracker.ok) return [unknown("P09", scope, p.tracker)];
  const t = p.tracker.value;
  if (!t.merged) return [r("P09", scope, "UNKNOWN", "the tracker snapshot has no merged PRs yet")];
  const bad = unreviewedMerges(t, f.now);
  return [
    bad.length
      ? r("P09", scope, "FAIL", `merged without passing review: ${bad.map((m) => `#${m.number} (by ${m.mergedBy}${m.labels.includes("review-blocked") ? ", review-blocked" : ""})`).join(", ")}; the TM reviews it after the fact and labels it review-passed, or reverts it`)
      : r("P09", scope, "PASS", "every PR merged in the last 24 h passed review"),
  ];
};

/** P08 (#334): the project's collaborators equal the config repo's members, synced on the TM's machine */
const P08: ProjectCheck = (f, h, p) => [accessCheck({ hive: h.id, repo: p.repo, machineId: f.machineId, live: h.live, access: h.access, now: f.now })];

/** A07 (#389, #426): how far ahead of a sign-in's end a FAIL starts: 14 days for a long-lived token, 3 for the normal login */
export const SIGN_IN_WARN_MS = 3 * 86_400_000;
export const LONG_LIVED_WARN_MS = 14 * 86_400_000;

/**
 * A07 (#389, #426): the account's Claude sign-in does not end soon. With a long-lived token stored (`hive token`) that
 * token's estimated end counts and warns 14 days ahead; otherwise the normal login's end counts and warns 3 days
 * ahead. A sign-in that cannot be read is UNKNOWN; a login that records no end passes with that said (the hive cannot
 * warn about it, and must not FIRE on every such machine). Every fix line names the one command.
 */
const A07: MachineCheck = (f) => {
  if (!f.machine.ok) return [];
  return f.machine.value.accounts.map((a) => {
    const scope = `account:${a.login}`;
    const x = f.signIn[a.login];
    if (!x) return r("A07", scope, "UNKNOWN", "sign-in end not read");
    if (!x.ok) return unknown("A07", scope, x);
    if (x.value.endsAt === null) return r("A07", scope, "PASS", `the login records no sign-in end, so it cannot be checked early; \`${tokenCommand(a.login)}\` makes a year-long one`);
    const end = x.value.endsAt;
    const when = `${new Date(end).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    const left = end - f.now;
    const what = x.value.longLived ? "the long-lived sign-in" : "the sign-in";
    const fix = `run \`${tokenCommand(a.login)}\`${x.value.longLived ? "" : " for a year-long one"}`;
    if (left <= 0) return r("A07", scope, "FAIL", `${what} ended ${when}: ${fix}`);
    const warn = x.value.longLived ? LONG_LIVED_WARN_MS : SIGN_IN_WARN_MS;
    if (left <= warn) return r("A07", scope, "FAIL", `${what} ends ${when}, within ${warn / 86_400_000} days: ${fix}`);
    return r("A07", scope, "PASS", `${what} ends ${when}${x.value.longLived ? " (estimated: a year from when it was made)" : ""}`);
  });
};

/** A08 (#397): the account's Claude Code can load Atlas, which every ticket is built with */
const A08: MachineCheck = (f) => {
  if (!f.machine.ok) return [];
  const on = new Set(f.hives.filter((h) => h.config.ok && atlasOn(h.config.value.settings)).map((h) => h.id));
  return f.machine.value.accounts.map((a) => atlasCheck(a.login, a.claudeConfigDir, f.atlas[a.login], a.hives.some((h) => on.has(h))));
};

/** A09 (#527): the account's Claude Code has the member plugin of the release this daemon runs */
const A09: MachineCheck = (f) => {
  if (!f.machine.ok) return [];
  return f.machine.value.accounts.map((a) => memberPluginCheck(a.login, a.claudeConfigDir, f.memberPlugin[a.login], f.release));
};

export const MACHINE_CHECKS: MachineCheck[] = [M01, M02, M03, M04, M05, M06, M07, M08, A03, A06, A07, A08, A09];
export const HIVE_CHECKS: HiveCheck[] = [H01, H03, H04, A01, A04];
export const PROJECT_CHECKS: ProjectCheck[] = [P01, P02, P03, P04, P05, A05, P06, P07, P08, P09];

export function runChecks(f: Facts): CheckResult[] {
  const out: CheckResult[] = [];
  for (const c of MACHINE_CHECKS) out.push(...c(f));
  for (const h of f.hives) {
    for (const c of HIVE_CHECKS) out.push(...c(f, h));
    for (const p of h.projects) for (const c of PROJECT_CHECKS) out.push(...c(f, h, p));
  }
  return out;
}
