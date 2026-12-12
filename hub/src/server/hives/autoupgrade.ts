// Auto-upgrade (spec core.md section 10, #521): with the hive setting on, the hub bumps the hive's release pin when
// claude-hive gets a newer release tag; the machines then upgrade themselves to the pin. It never downgrades, and a hive
// with the setting off is never touched. Every failure is logged and tried again on the next run.
import { RELEASE_RE } from "../../shared/types.js";
import type { Parsed } from "../../shared/core/protocol.js";

/** where release tags come from: the repo the machines clone a release from (core/src/release.ts CLAUDE_HIVE_GIT) */
export const RELEASE_REPO = "sql-monkey-studios/claude-hive";
/** how often the hub looks for a newer tag */
export const AUTO_UPGRADE_MS = 10 * 60_000;

/** semver order of two release tags (vX.Y.Z or vX.Y.Z-pre): negative, zero or positive; a release beats its prereleases */
export function compareRelease(a: string, b: string): number {
  const split = (t: string) => {
    const [core, pre] = t.slice(1).split(/-(.*)/s) as [string, string | undefined];
    return { nums: core.split(".").map(Number), pre: pre === undefined ? null : pre.split(".") };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i]! - y.nums[i]!;
  if (x.pre === null || y.pre === null) return x.pre === y.pre ? 0 : x.pre === null ? 1 : -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (!pn && p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** the newest release tag among `tags` (others ignored), or null when there is none */
export function newestRelease(tags: string[]): string | null {
  return tags.filter((t) => RELEASE_RE.test(t)).reduce<string | null>((best, t) => (best === null || compareRelease(t, best) > 0 ? t : best), null);
}

/** the pin to move to: the newest tag when auto-upgrade is on and it is newer than the pin; else null */
export function upgradeTo(settings: unknown, tags: string[]): string | null {
  if (!settings || typeof settings !== "object") return null;
  const s = settings as { autoUpgrade?: unknown; release?: unknown };
  if (s.autoUpgrade !== true || typeof s.release !== "string" || !RELEASE_RE.test(s.release)) return null;
  const newest = newestRelease(tags);
  return newest && compareRelease(newest, s.release) > 0 ? newest : null;
}

export interface AutoUpgradeDeps {
  hive: string;
  /** the hive's hive.json text, null when missing */
  settingsText(): Promise<Parsed<string | null>>;
  tags(): Promise<Parsed<string[]>>;
  /** the login the hub's token belongs to: the bump is committed as it */
  hubLogin(): Promise<Parsed<string>>;
  write(login: string, release: string): Promise<{ ok: true } | { ok: false; error: string }>;
  log(line: string): void;
}

/** one run: bump the pin when it should move. Returns the tag it moved to, or null */
export async function autoUpgradeTick(d: AutoUpgradeDeps): Promise<string | null> {
  const text = await d.settingsText();
  if (!text.ok) return (d.log(`auto-upgrade: reading ${d.hive}/hive.json failed: ${text.error}`), null);
  if (text.value === null) return null;
  let settings: unknown;
  try {
    settings = JSON.parse(text.value);
  } catch {
    return (d.log(`auto-upgrade: ${d.hive}/hive.json is not JSON`), null);
  }
  if ((settings as { autoUpgrade?: unknown } | null)?.autoUpgrade !== true) return null;
  const tags = await d.tags();
  if (!tags.ok) return (d.log(`auto-upgrade: reading ${RELEASE_REPO}'s tags failed: ${tags.error}`), null);
  const to = upgradeTo(settings, tags.value);
  if (!to) return null;
  const me = await d.hubLogin();
  if (!me.ok) return (d.log(`auto-upgrade: the hub token's login: ${me.error}`), null);
  const w = await d.write(me.value, to);
  if (!w.ok) return (d.log(`auto-upgrade: pinning ${d.hive} to ${to} failed: ${w.error}`), null);
  d.log(`auto-upgrade: pinned ${d.hive} to ${to}`);
  return to;
}
