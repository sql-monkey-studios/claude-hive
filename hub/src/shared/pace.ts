import { BEACON_STALE_SEC, type Usage } from "./types.js";

/** the reason token a beacon carries with pace=UNKNOWN (why=), spelled out for people */
export function paceWhy(why: string | null): string {
  if (!why) return "usage data unavailable";
  if (why === "missing") return "usage snapshot missing";
  if (why === "unreadable") return "usage snapshot unreadable";
  if (why === "no-data") return "usage snapshot has no rate-limit data";
  const m = /^stale-(\d+)([mh])$/.exec(why);
  return m ? `usage snapshot ${m[1]}${m[2]} stale` : "usage data unavailable";
}

/** "3:15 PM ET", with the weekday when it was not today (America/New_York; never UTC) */
export function etStamp(epoch: number, now: number): string {
  const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...o });
  const day = (e: number) => f({ year: "numeric", month: "numeric", day: "numeric" }).format(e * 1000);
  const t = f({ hour: "numeric", minute: "2-digit" }).format(epoch * 1000);
  return day(epoch) === day(now) ? `${t} ET` : `${f({ weekday: "short" }).format(epoch * 1000)} ${t} ET`;
}

/** when the beacon was last heard: the snapshot time it carries, else when it arrived */
export const beaconSeen = (u: Usage, lastSeen: number | null): number | null => u.at ?? lastSeen;

/** a beacon this old (or older) says nothing about the machine now (BEACON_STALE_SEC: hourly resend plus 15 min) */
export const beaconIsStale = (seen: number | null, now: number): boolean => seen === null || now - seen >= BEACON_STALE_SEC;

export type PaceChip = { label: string; cls: "chip warn" | "chip good" | "chip honey" };
const CHIPS = {
  AHEAD: { label: "ahead of pace", cls: "chip warn" },
  ON_PACE: { label: "on pace", cls: "chip good" },
  BEHIND: { label: "behind pace", cls: "chip honey" },
  BURN: { label: "burning (spend before reset)", cls: "chip honey" },
} as const;

/**
 * The pace chip of an account card. A stale beacon never shows its old pace label: it reads "offline / stale since <time ET>".
 * UNKNOWN is amber with the reason. null = nothing to show.
 */
export function paceChip(u: Usage | null, lastSeen: number | null, now: number): PaceChip | null {
  if (!u?.pace) return null;
  const seen = beaconSeen(u, lastSeen);
  if (beaconIsStale(seen, now)) return { label: seen === null ? "offline / stale" : `offline / stale since ${etStamp(seen, now)}`, cls: "chip warn" };
  if (u.pace === "UNKNOWN") return { label: `pace unknown: ${paceWhy(u.paceWhy)}`, cls: "chip honey" };
  return CHIPS[u.pace];
}
