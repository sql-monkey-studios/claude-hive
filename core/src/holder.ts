// Who holds a PR (#492, ADR 0005): whoever holds a ticket holds its PR. A PR is tied to its ticket by the branch name
// prefix `<ticket>-<slug>` (also `<type>/<ticket>-<slug>` and `<type>/issue-<ticket>-<slug>`, what hive-ticket makes) and by
// its closing link. The holder, not the PR's author, is woken for its blocks, conflicts, failing checks and rebases.
// Pure: the wake gate and the hand-over passes read the tracker snapshot through it.
import { humanClaimed } from "./pace.js";
import type { Issue, Pr } from "./tracker.js";

/** the ticket a branch name points at, or null */
export function branchTicket(branch: string): number | null {
  const m = /^(?:[a-z]+\/)?(?:issue-)?(\d+)-/.exec(branch);
  return m ? Number(m[1]) : null;
}

/** the numbers of the tickets a PR is tied to: its branch name's ticket and its closing links */
export function prTicketNumbers(pr: Pick<Pr, "headRef" | "closes" | "fork">): number[] {
  // a fork's author has no write access to the repo: its branch name or closing link ties it to nothing
  if (pr.fork) return [];
  const out = new Set<number>(pr.closes ?? []);
  const b = branchTicket(pr.headRef);
  if (b !== null) out.add(b);
  return [...out];
}

/** the open tickets a PR is tied to */
export function prTickets(pr: Pick<Pr, "headRef" | "closes" | "fork">, issues: Issue[]): Issue[] {
  const nums = prTicketNumbers(pr);
  return issues.filter((is) => nums.includes(is.number));
}

/**
 * True when a PR is tied to a ticket and none of its tickets is open: `issues` are exactly the open ones, read in full.
 * A fork PR, or one tied to nothing, is false.
 */
export function ticketClosed(pr: Pick<Pr, "headRef" | "closes" | "fork">, issues: Issue[]): boolean {
  return prTicketNumbers(pr).length > 0 && prTickets(pr, issues).length === 0;
}

/**
 * The logins (lower case) that hold a PR and are woken for it. The assignees of the open tickets it is tied to; the PR's
 * author when it is tied to no open assigned ticket. None when a tied ticket is under a human claim: a member builds it
 * (ADR 0004), so no account is woken for its PR, and an account that had it gets a hand-over wake instead.
 */
export function prHolders(pr: Pick<Pr, "headRef" | "closes" | "fork" | "author">, issues: Issue[]): string[] {
  const tied = prTickets(pr, issues);
  if (tied.some((is) => humanClaimed(is.labels))) return [];
  // a ticket the PR's own author holds wins: a `Fixes #N` for someone else's ticket does not make that holder its holder too
  const own = tied.filter((is) => is.assignees.some((a) => a.toLowerCase() === pr.author.toLowerCase()));
  const assigned = [...new Set((own.length > 0 ? own : tied).flatMap((is) => is.assignees.map((a) => a.toLowerCase())))];
  return assigned.length > 0 ? assigned : [pr.author.toLowerCase()];
}
