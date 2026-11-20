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

/** a place in a tier: an item, or a gap a longer line runs through */
export type Slot<T> = { key: string; item: T } | { key: string; item: null };

export interface Graph<T> {
  tiers: Slot<T>[][];
  /** each line, with the gap slots it passes through, top to bottom */
  edges: { from: number; to: number; via: string[] }[];
}

/**
 * The tiers of layoutTiers, plus a gap slot in every tier a line skips (so it never runs through a hex), ordered by
 * repeated barycenter sweeps down and up the tiers to keep lines short and crossings few (the Sugiyama method).
 */
export function layoutGraph<T extends TreeItem>(items: T[], sweeps = 6): Graph<T> {
  const tiered = layoutTiers(items);
  const depth = new Map<number, number>();
  tiered.forEach((tier, t) => tier.forEach((i) => depth.set(i.id, t)));
  const tiers: Slot<T>[][] = tiered.map((tier) => tier.map((i) => ({ key: `n${i.id}`, item: i })));
  const up = new Map<string, string[]>();
  const down = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    (down.get(a) ?? down.set(a, []).get(a)!).push(b);
    (up.get(b) ?? up.set(b, []).get(b)!).push(a);
  };
  const edges: Graph<T>["edges"] = [];
  for (const [from, to] of treeEdges(items)) {
    const a = depth.get(from)!;
    const b = depth.get(to)!;
    const via: string[] = [];
    let prev = `n${from}`;
    for (let t = a + 1; t < b; t++) {
      const key = `g${from}-${to}-${t}`;
      tiers[t].push({ key, item: null });
      via.push(key);
      link(prev, key);
      prev = key;
    }
    if (b > a) link(prev, `n${to}`);
    edges.push({ from, to, via });
  }
  const pos = new Map<string, number>();
  const place = (tier: Slot<T>[]) => tier.forEach((s, n) => pos.set(s.key, n - (tier.length - 1) / 2));
  const order = (tier: Slot<T>[], near: Map<string, string[]>) => {
    const keyed = tier.map((s, n) => {
      const ps = (near.get(s.key) ?? []).map((k) => pos.get(k)).filter((p): p is number => p !== undefined);
      return { s, k: ps.length ? ps.reduce((x, y) => x + y, 0) / ps.length : (pos.get(s.key) ?? n - (tier.length - 1) / 2), n };
    });
    keyed.sort((x, y) => x.k - y.k || x.n - y.n);
    tier.splice(0, tier.length, ...keyed.map((x) => x.s));
    place(tier);
  };
  tiers.forEach(place);
  for (let t = 1; t < tiers.length; t++) order(tiers[t], up);
  for (let s = 0; s < sweeps; s++) {
    for (let t = tiers.length - 2; t >= 0; t--) order(tiers[t], down);
    for (let t = 1; t < tiers.length; t++) order(tiers[t], up);
  }
  return { tiers, edges };
}

/** how many pairs of lines cross between neighbouring tiers (for tests) */
export function crossings<T>(g: Graph<T>): number {
  const at = new Map<string, number>();
  g.tiers.forEach((tier) => tier.forEach((s, n) => at.set(s.key, n)));
  const segs = new Map<string, [number, number][]>();
  for (const e of g.edges) {
    const chain = [`n${e.from}`, ...e.via, `n${e.to}`];
    for (let i = 0; i + 1 < chain.length; i++) {
      const tierKey = chain[i];
      const t = g.tiers.findIndex((tier) => tier.some((s) => s.key === tierKey));
      (segs.get(String(t)) ?? segs.set(String(t), []).get(String(t))!).push([at.get(chain[i])!, at.get(chain[i + 1])!]);
    }
  }
  let n = 0;
  for (const list of segs.values())
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const [a1, b1] = list[i];
        const [a2, b2] = list[j];
        if ((a1 - a2) * (b1 - b2) < 0) n++;
      }
  return n;
}
