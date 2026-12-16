// What a ticket says it waits on, from its title and body (#556). The core's wake gate and the hub's board, Decisions
// and availability read dependencies the same way: the hub copies this file into hub/src/shared/core/ (#344), so it
// imports nothing.

// "Depends on: #35", "Blocked by #12 and #14", "Requires #3, #4", "After #9", "Follow-up to #335", "Builds on #2".
// Each item may name another repo: "Depends on: sql-monkey-studios/studio#12".
// "Prerequisite for X" and "Related: #N" are deliberately not dependencies.
const REF = String.raw`(?:[\w.-]+\/[\w.-]+)?#\d+`;
const DEP = new RegExp(String.raw`\b(?:depends\s+on|blocked\s+by|requires|after|follow-?up\s+(?:to|of)|builds\s+on)\b[:\s]*((?:${REF}(?:\s*(?:,|and|&|\+)?\s*)?)+)`, "gi");

/** a dependency on an issue in another repo */
export interface ForeignDep {
  /** owner/name, lower case */
  repo: string;
  number: number;
}

/** an issue a ticket waits on: a number in its own repo, or an issue in another repo */
export type Dep = number | ForeignDep;

/** the key a foreign dependency goes by ("owner/name#N", lower case) */
export const foreignKey = (d: ForeignDep) => `${d.repo.toLowerCase()}#${d.number}`;

/** the two "owner/name" strings name the same repo (case does not matter) */
export function sameRepo(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * every issue a ticket says it waits on, from its title and body: plain numbers for its own repo, ForeignDep for another.
 * With `repo` given, "owner/repo#N" naming that same repo counts as a plain number.
 */
export function parseDepRefs(text: string, self?: number, repo?: string): Dep[] {
  const out = new Map<string, Dep>();
  for (const m of text.matchAll(DEP)) {
    for (const r of m[1]!.matchAll(/([\w.-]+\/[\w.-]+)?#(\d+)/g)) {
      const number = Number(r[2]);
      const qualified = r[1] && !(repo && sameRepo(r[1], repo));
      if (qualified) {
        const d = { repo: r[1]!.toLowerCase(), number };
        out.set(foreignKey(d), d);
      } else if (number !== self) out.set(String(number), number);
    }
  }
  const nums = [...out.values()].filter((d): d is number => typeof d === "number").sort((a, b) => a - b);
  const foreign = [...out.values()].filter((d): d is ForeignDep => typeof d !== "number").sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
  return [...nums, ...foreign];
}

/** issue numbers (in the ticket's own repo) a ticket says it waits on, from its title and body */
export function parseDeps(text: string, self?: number, repo?: string): number[] {
  return parseDepRefs(text, self, repo).filter((d): d is number => typeof d === "number");
}

/** the issues in other repos a ticket says it waits on */
export function parseForeignDeps(text: string, repo?: string): ForeignDep[] {
  return parseDepRefs(text, undefined, repo).filter((d): d is ForeignDep => typeof d !== "number");
}

/** every issue a ticket in `repo` says it waits on, each as "owner/name#N" in lower case (its own repo's numbers under `repo`) */
export function depKeys(text: string, self: number, repo: string): string[] {
  return parseDepRefs(text, self, repo).map((d) => (typeof d === "number" ? foreignKey({ repo, number: d }) : foreignKey(d)));
}
