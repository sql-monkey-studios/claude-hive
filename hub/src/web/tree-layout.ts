// Pure layout for the roadmap trees: tiers by dependency depth, ordered inside a tier to keep lines short.

export interface TreeItem {
  id: number;
  /** ids this item waits on; ids not in the tree are ignored */
  deps: number[];
}

/**
 * Tier 0 holds what waits on nothing in the tree; every other item sits one tier below its deepest dependency.
 * Inside a tier, items sort by the mean position of their dependencies (then by id), so lines mostly run straight down.
 * A dependency cycle is broken where it is found, so bad data never hangs the page.
 */
export function layoutTiers<T extends TreeItem>(items: T[]): T[][] {
  const byId = new Map(items.map((i) => [i.id, i]));
  const depth = new Map<number, number>();
  const visiting = new Set<number>();
  const depthOf = (id: number): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const deps = (byId.get(id)?.deps ?? []).filter((d) => byId.has(d) && d !== id);
    const d = deps.length ? 1 + Math.max(...deps.map(depthOf)) : 0;
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  const tiers: T[][] = [];
  for (const i of [...items].sort((a, b) => a.id - b.id)) (tiers[depthOf(i.id)] ??= []).push(i);
  const pos = new Map<number, number>();
  return tiers
    .filter(Boolean)
    .map((tier, t) => {
      const keyed = tier.map((i) => {
        const ps = i.deps.map((d) => pos.get(d)).filter((p): p is number => p !== undefined);
        return { i, k: t === 0 || ps.length === 0 ? Number.POSITIVE_INFINITY : ps.reduce((a, b) => a + b, 0) / ps.length };
      });
      keyed.sort((a, b) => a.k - b.k || a.i.id - b.i.id);
      const width = keyed.length;
      keyed.forEach(({ i }, n) => pos.set(i.id, (n + 0.5) / width));
      return keyed.map(({ i }) => i);
    });
}

/** every [from, to] pair where `to` waits on `from`, both in the tree */
export function treeEdges(items: TreeItem[]): [number, number][] {
  const ids = new Set(items.map((i) => i.id));
  return items.flatMap((i) => i.deps.filter((d) => ids.has(d) && d !== i.id).map((d) => [d, i.id] as [number, number]));
}

/** splits the tree into items on some line (a prerequisite or waiting on one) and free-standing ones */
export function splitLinked<T extends TreeItem>(items: T[]): { linked: T[]; free: T[] } {
  const onLine = new Set(treeEdges(items).flat());
  return { linked: items.filter((i) => onLine.has(i.id)), free: items.filter((i) => !onLine.has(i.id)) };
}
