// The wake gate (#373): a session starts a `claude -p` pass only when the account has work. Pure: the runner reads the
// tracker snapshot and pace and asks `workFor`. Anything unreadable fails open (a pass runs, as before this gate), except a project whose read failed only
// just now (#452): that is not work until the failure has lasted UNREADABLE_GRACE_MS, and then it is standing work (one pass per RETRY_MS).
//
// Two kinds of work:
//  - events: something happened since the last pass ended (activity on the account's ticket or PR, a ticket or PR the
//    TM has not seen, a stall threshold crossed). They wake at once.
//  - standing work: the state says there is something to do (an assigned ticket with no PR, an own PR with failing
//    checks, an issue to triage, a PR to review, a push to a review-blocked PR (#610), a merge that skipped review, a
//    ticket to assign). Its keys are kept at each pass start. It wakes at once when the set of keys differs from the last pass's (the last pass finished a ticket, so start the next), when
//    the last pass did not end cleanly (cut at the cap, crashed), or RETRY_MS after the last pass; otherwise work a pass
//    could not move (a ticket waiting on a dependency, a red check it could not fix) would start a pass every tick.
//    The exception (#708): a blocked, conflicting or red PR whose ticket is closed is once per head, for its holder and the
//    TM. After a clean pass has had its key, the key is kept but starts no pass until the head changes (or a pass ends unclean).
//
// Not work (#415): a ticket labelled `verifying` (its code merged; it waits only on the hub's live verification), a ticket labelled
// `claimed-by-human` (a member builds it; no build, assign, stall or take-back wake, ADR 0004), an
// update to the account's own ticket or PR that is only its own newest comment, and (#556) an unassigned ready ticket that
// waits on an open issue of the hive's projects: there is nothing to assign until that closes, and then its key appears.
import type { HiveConfig } from "./shared/config.js";
import { agentWork, humanClaimed, type Pace } from "./pace.js";
import { checksDoneAndGreen, pushedSinceBlock, unreviewedMerges, type Issue, type LastComment, type Pr, type TrackerSnapshot } from "./tracker.js";
import { READY_FRESH_MS } from "./usage.js";
import { takeable, type Absence } from "./absence.js";
import { prHolders, prTickets, ticketClosed } from "./holder.js";

/** a ready ticket or a blocked PR untouched this long is a stall the TM chases */
export const STALL_MS = 2 * 3600_000;
/** standing work that the last pass did not change is tried again after this long */
export const RETRY_MS = 3600_000;
/** a project the tracker could not read starts no pass until the failure has lasted this long (#452); then it is standing work, tried again each RETRY_MS */
export const UNREADABLE_GRACE_MS = 5 * 60_000;
/** an item updated no later than this after the account's own newest comment was updated by that comment, not by anyone else */
export const OWN_WRITE_SLACK_MS = 60_000;

export { VERIFYING_LABEL, verifying, HUMAN_CLAIM_LABEL, humanClaimed } from "./pace.js";

/** the item's last update is the account's own newest comment: not activity for that account (#415) */
export function ownWriteOnly(updatedAt: string, last: LastComment | null | undefined, login: string): boolean {
  if (!last || last.author.toLowerCase() !== login.toLowerCase()) return false;
  const u = Date.parse(updatedAt);
  const c = Date.parse(last.updatedAt);
  // a comment edited after someone else's later change makes u - c negative: that change is still activity
  return Number.isFinite(u) && Number.isFinite(c) && u - c >= 0 && u - c <= OWN_WRITE_SLACK_MS;
}

/** a clock time for an idle reason: local HH:MM (with the date when it is not today) */
export function clock(at: number, now: number): string {
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date(now).toDateString() ? hm : `${d.toLocaleDateString("en-CA")} ${hm}`;
}

/** the account is out of usage (#374): at its 5-hour or weekly stop, so claude -p would exit at once. null when it is not */
export function usageStop(pace: Pace | null, now: number): string | null {
  if (!pace || pace.maxWorkers !== 0 || (pace.stop !== "five-hour" && pace.stop !== "weekly")) return null;
  const name = pace.stop === "five-hour" ? "5-hour" : "weekly";
  return `at its ${name} stop${typeof pace.stopUntil === "number" ? ` until ${clock(pace.stopUntil, now)}` : ""}`;
}

export interface WakeInput {
  login: string;
  role: "triagemaster" | "developer";
  hive: HiveConfig;
  tracker: TrackerSnapshot | null;
  pace: Pace | null;
  /** the last pass: when it ended, whether it ended cleanly (exit 0, not cut short), and the standing keys at its start */
  last: { endedAt: number; clean: boolean; keys: string[] | null } | null;
  /** agent-channel messages addressed to this account that arrived since the last pass started (channel.ts, #383) */
  messages?: number;
  /** the absent accounts of the hive, by login (absence.ts, #458): the triagemaster takes their tickets */
  absence?: Record<string, Absence>;
  now: number;
}

export interface Wake {
  work: boolean;
  why: string;
  /** the standing work now, for the runner to keep at the pass start */
  keys: string[];
  /** true when the only work is agent-channel messages (#428: that pass runs on the wake model) */
  messagesOnly?: boolean;
}

const isEpicLabel = (is: { labels: string[] }) => is.labels.includes("epic");

/** what a PR's holder has to act on, or null */
function prTrouble(pr: Pr): string | null {
  if (pr.labels.includes("review-blocked")) return "review-blocked";
  if (pr.mergeable === "CONFLICTING") return "conflicting";
  return checksDoneAndGreen(pr).failed.length > 0 ? "failing checks" : null;
}

/** #708: the key of a stuck PR on a closed ticket. No bad state in it: conflicting and failing checks can trade places */
const closedPrPrefix = (repo: string) => `closedpr:${repo}#`;
const closedPrKey = (repo: string, pr: Pr) => `${closedPrPrefix(repo)}${pr.number}:${pr.headSha}`;

/**
 * #556: the first issue a ticket waits on that is still open, or null. Open means an open issue of one of the hive's
 * projects, under any name the project goes by (its configured name, or GitHub's current one after a transfer). A
 * project whose read failed counts as open throughout: its failure is already standing work, and a dependency must not
 * flap open and shut with each read. A repo outside the hive cannot be read, so it blocks nothing (fail open: a missed
 * assignment costs more than a pass).
 */
export function openDependency(hive: HiveConfig, tracker: TrackerSnapshot): (is: Pick<Issue, "waitsOn">) => string | null {
  const known = new Map<string, Set<number> | "unread">();
  for (const p of hive.projects) {
    const s = tracker.projects[p.repo];
    const open = s?.ok ? new Set(s.value.issues.map((x) => x.number)) : "unread";
    known.set(p.repo.toLowerCase(), open);
    if (s?.ok && s.value.nameWithOwner) known.set(s.value.nameWithOwner.toLowerCase(), open);
  }
  return (is) => {
    for (const key of is.waitsOn ?? []) {
      const at = key.lastIndexOf("#");
      const open = known.get(key.slice(0, at));
      if (open === "unread" || open?.has(Number(key.slice(at + 1)))) return key;
    }
    return null;
  };
}

export function workFor(i: WakeInput): Wake {
  const yes = (why: string, keys: string[] = [], messagesOnly = false): Wake => ({ work: true, why, keys, ...(messagesOnly ? { messagesOnly } : {}) });
  const me = i.login.toLowerCase();
  const mine = (s: string) => s.toLowerCase() === me;
  const out = usageStop(i.pace, i.now);
  if (out) return { work: false, why: out, keys: [] };
  if (i.pace && i.pace.maxWorkers === 0) return { work: false, why: `at its ${i.pace.stop ?? "usage"} stop`, keys: [] };
  const t = i.tracker;
  if (!t) return yes("the tracker snapshot is missing");
  if (i.now - t.fetchedAt >= READY_FRESH_MS) return yes("the tracker snapshot is stale");
  /** projects that stay unreadable past the grace (standing work) and those still inside it (not work yet) */
  const unreadable: string[] = [];
  const waitingOn: string[] = [];
  for (const p of i.hive.projects) {
    const s = t.projects[p.repo];
    if (!s) return yes(`the tracker snapshot has no ${p.repo}`);
    if (!s.ok) {
      // a snapshot from before failedSince existed has no start time: fail open at once, as before
      const since = t.failedSince?.[p.repo];
      if (since === undefined) return yes(`the tracker snapshot of ${p.repo} is unreadable`);
      if (i.now - since >= UNREADABLE_GRACE_MS) unreadable.push(p.repo);
      else waitingOn.push(p.repo);
    }
  }
  const tm = i.role === "triagemaster";
  const blockedBy = openDependency(i.hive, t);
  const lastEnd = i.last?.endedAt ?? null;
  const since = (at: string) => lastEnd === null || Date.parse(at) > lastEnd;
  /** activity on the account's own ticket or PR since the last pass, not counting its own newest comment */
  const activity = (x: { updatedAt: string; lastComment?: LastComment | null }) => since(x.updatedAt) && !ownWriteOnly(x.updatedAt, x.lastComment, i.login);
  /** went quiet for STALL_MS, and crossed that line after the last pass ended (each stall wakes the TM once) */
  const stalled = (at: string) => i.now - Date.parse(at) > STALL_MS && (lastEnd === null || Date.parse(at) + STALL_MS > lastEnd);
  // a message addressed to this account is work at once; a broadcast waits for the next pass that starts for other work
  const events: string[] = i.messages ? [`${i.messages} new agent-channel message(s) for ${i.login}`] : [];
  /** `once` marks a key that one clean pass is enough for (#708) */
  const keys: { key: string; why: string; once?: boolean }[] = unreadable.map((repo) => ({ key: `unreadable:${repo}`, why: `the tracker snapshot of ${repo} is unreadable` }));
  /** the keys a clean last pass had: a once-only key among them is spent */
  const had = i.last?.clean ? (i.last.keys ?? []) : [];
  for (const p of i.hive.projects) {
    const s = t.projects[p.repo];
    if (!s || !s.ok) {
      // an unread project must not forget what is spent: its once-only keys are carried over, and start no pass
      for (const key of had.filter((k) => k.startsWith(closedPrPrefix(p.repo)))) keys.push({ key, why: "", once: true });
      continue;
    }
    const { prs, issues } = s.value;
    // whoever holds a ticket holds its PR (#492, ADR 0005): the holder, not the author, is woken for it
    const ownPrs = prs.filter((pr) => prHolders(pr, issues).some(mine));
    for (const pr of ownPrs) {
      const bad = prTrouble(pr);
      if (bad && !ticketClosed(pr, issues)) keys.push({ key: `pr:${p.repo}#${pr.number}:${bad}:${pr.headSha}`, why: `PR ${p.repo}#${pr.number} needs action: ${bad}` });
      if (activity(pr)) events.push(`activity on ${p.repo}#${pr.number} since the last pass`);
    }
    // #708: a stuck PR on a closed ticket may leave nothing to do (closing it can be a member's call), so its holder, and
    // the TM (not in a paused project, where it files nothing), get it once per head
    for (const pr of prs) {
      const held = ownPrs.includes(pr);
      if (!ticketClosed(pr, issues) || (!held && (!tm || p.paused))) continue;
      const key = closedPrKey(p.repo, pr);
      const bad = prTrouble(pr);
      const why = held
        ? `PR ${p.repo}#${pr.number} needs action: ${bad} (its ticket is closed)`
        : `PR ${p.repo}#${pr.number} is ${bad} and left open on a closed ticket: ask a member whether to close it`;
      // spent stays spent while the trouble reads as gone (GitHub still computing mergeability, checks running again)
      if (bad) keys.push({ key, why, once: true });
      else if (had.includes(key)) keys.push({ key, why: "", once: true });
    }
    for (const is of issues) {
      // a member took over a ticket the account held (ADR 0005): the account hands its work over, once; its `[HANDOVER]` comment ends it
      if (humanClaimed(is.labels) && is.assignees.some((a) => !mine(a)) && !(is.handedOver ?? []).includes(me)) {
        const held = prs.some((pr) => mine(pr.author) && prTickets(pr, issues).includes(is)) || (i.last?.keys ?? []).includes(`ticket:${p.repo}#${is.number}`);
        if (held) keys.push({ key: `handover:${p.repo}#${is.number}`, why: `${p.repo}#${is.number} was taken over by ${is.assignees.filter((a) => !mine(a)).join(", ")}: hand over your work on it` });
      }
      if (!is.assignees.some(mine)) continue;
      // under a human claim (ADR 0004): not the account's to build, even assigned to its own login; nothing on it is the account's activity
      if (humanClaimed(is.labels)) continue;
      if (activity(is)) events.push(`activity on ${p.repo}#${is.number} since the last pass`);
      // a PR of its own, or a ready PR of anyone's, is the ticket's work in review; a member's draft is work to continue
      if (!p.paused && agentWork(is.labels) && !prs.some((pr) => prTickets(pr, issues).includes(is) && (mine(pr.author) || !pr.isDraft)))
        keys.push({ key: `ticket:${p.repo}#${is.number}`, why: `assigned ticket ${p.repo}#${is.number}` });
    }
    if (!tm) continue;
    for (const is of issues) {
      // never an epic or a human decision on an account (#458); and an absent account's ticket is the triagemaster's to take.
      // A claimed ticket's `ready-for-human` is the quiet clock's Decision for its claimant (#494), not a decision parked on an account
      if (is.assignees.length > 0 && (isEpicLabel(is) || (is.labels.includes("ready-for-human") && !humanClaimed(is.labels)))) {
        keys.push({ key: `unassign:${p.repo}#${is.number}`, why: `${p.repo}#${is.number} is ${isEpicLabel(is) ? "an epic" : "a human decision"} held by ${is.assignees.join(", ")}: unassign it` });
        continue;
      }
      // a human claim is never taken back: the member holds it, whatever the assignee's account is doing
      if (humanClaimed(is.labels)) continue;
      for (const who of is.assignees) {
        const gone = i.absence?.[who];
        if (gone && takeable(gone, is.updatedAt, i.now)) keys.push({ key: `absent:${p.repo}#${is.number}:${who.toLowerCase()}`, why: `${p.repo}#${is.number} is held by ${who}, who is absent: take it back` });
      }
    }
    for (const is of issues) {
      if (is.labels.includes("needs-triage") || is.labels.length === 0) {
        keys.push({ key: `triage:${p.repo}#${is.number}`, why: `untriaged ${p.repo}#${is.number}` });
        if (since(is.updatedAt)) events.push(`new untriaged ${p.repo}#${is.number}`);
      }
      // an epic is never handed out (rules: never put an epic on an account): it is not a ticket to assign or chase.
      // Nor is a ticket that waits on an open issue (#556): the TM can only leave it, so it would wake it every RETRY_MS
      if (!p.paused && agentWork(is.labels) && !isEpicLabel(is) && is.assignees.length === 0 && !blockedBy(is)) {
        keys.push({ key: `assign:${p.repo}#${is.number}`, why: `ready ticket ${p.repo}#${is.number} to assign` });
        if (since(is.updatedAt)) events.push(`new ready ticket ${p.repo}#${is.number} to assign`);
      }
      if (agentWork(is.labels) && !isEpicLabel(is) && is.assignees.length > 0 && stalled(is.updatedAt)) events.push(`stall on ${p.repo}#${is.number}`);
    }
    // the queue ran dry (#386): a full ticket-maker project with open epics and no open ready ticket (a verifying ticket
    // or a human-claimed one is not one: it is not work to start, hive rule 4.6 and ADR 0004). One stable key per
    // project, so RETRY_MS throttles it when an epic has nothing fileable.
    const isEpic = (is: { labels: string[] }) => is.labels.includes("epic");
    if (!p.paused && p.ticketMaker === "full" && !issues.some((is) => agentWork(is.labels) && !isEpic(is)) && issues.some(isEpic))
      keys.push({ key: `epics:${p.repo}`, why: `${p.repo} has open epics and no ready ticket: file the next ones` });
    for (const pr of prs) {
      if (!pr.isDraft && !pr.labels.includes("review-passed") && !pr.labels.includes("review-blocked")) {
        keys.push({ key: `review:${p.repo}#${pr.number}:${pr.headSha}`, why: `PR ${p.repo}#${pr.number} needs review` });
        if (since(pr.updatedAt)) events.push(`PR ${p.repo}#${pr.number} needs review`);
      }
      // a push after the verdict (#610): the head sha in the key wakes the TM once per head, with no event needed
      if (pushedSinceBlock(pr))
        keys.push({ key: `recheck:${p.repo}#${pr.number}:${pr.headSha}`, why: `PR ${p.repo}#${pr.number} was pushed to after it was review-blocked: re-check it` });
      // no stall on a closed ticket (#708): there is no fix to chase, and chasing it would be activity that wakes its author
      if (pr.labels.includes("review-blocked") && !ticketClosed(pr, issues) && stalled(pr.updatedAt)) events.push(`stall on ${p.repo}#${pr.number}`);
    }
    // a merge that skipped review (check P09, #519): the TM reviews it after the fact, so it is work until it is labelled
    for (const m of unreviewedMerges(s.value, i.now)) {
      keys.push({ key: `postreview:${p.repo}#${m.number}`, why: `PR ${p.repo}#${m.number} merged without review: review it after the fact` });
      if (since(m.mergedAt)) events.push(`PR ${p.repo}#${m.number} merged without review`);
    }
  }
  const now = keys.map((k) => k.key).sort();
  // a spent key stays in `now`, so it stays remembered, but it never justifies a pass or gives the reason
  const live = keys.filter((k) => !(k.once && had.includes(k.key)));
  // the messages are the whole reason only when nothing else is events or standing work (#428: the cheap wake model)
  if (events.length) return yes(events[0]!, now, !!i.messages && events.length === 1 && live.length === 0);
  if (live.length) {
    const first = live[0]!.why;
    const l = i.last;
    if (!l || l.keys === null) return yes(first, now);
    if (!l.clean) return yes(`${first} (the last pass did not end cleanly)`, now);
    if (now.join("\n") !== [...l.keys].sort().join("\n")) return yes(first, now);
    if (i.now - l.endedAt >= RETRY_MS) return yes(`${first} (trying again)`, now);
    const mins = Math.ceil((RETRY_MS - (i.now - l.endedAt)) / 60_000);
    return { work: false, why: `waiting: the last pass left the same work (${first}); trying again in ${mins} min`, keys: now };
  }
  const idle = tm ? "idle: nothing to triage, review, assign or chase" : "idle: no assigned ticket or own PR needing action";
  return { work: false, why: waitingOn.length ? `${idle} (${waitingOn.join(", ")} unreadable, read again soon)` : idle, keys: now };
}
