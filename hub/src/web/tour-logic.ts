// The guided tour (#542): the steps, and the pure parts of walking them. A spotlight moves from one part of the hub to
// the next, switching tabs as it goes. Targets carry `data-tour="<id>"`, so the steps need no knowledge of the layout.

/** where a step's target lives: the Overview, a project's tab (the one with the most decisions), or anywhere */
export type TourTab = "overview" | "project" | "any";

export interface TourStep {
  tab: TourTab;
  target: string;
  title: string;
  body: string;
}

export const TOUR_STEPS: TourStep[] = [
  {
    tab: "overview",
    target: "budget",
    title: "One shared budget",
    body: "Claude accounts on several machines build the studio's tickets together. This bar is how much of their week is left.",
  },
  {
    tab: "overview",
    target: "lanes",
    title: "Who is building what",
    body: "A lane per account, then Humans: tickets a member is building themselves.",
  },
  {
    tab: "overview",
    target: "projects",
    title: "Every project",
    body: "Each project has a tab up top. A number on a tab means it has decisions waiting for you; red means something broke.",
  },
  {
    tab: "project",
    target: "decisions",
    title: "Where you come in",
    body: "When the hive needs a person, it asks here: a question, or an idea someone posted on Discord. Your answer goes on the ticket.",
  },
  {
    tab: "project",
    target: "roadmap",
    title: "The plan",
    body: "Epics, how far along each one is, and what it waits on. Click one to see its tickets.",
  },
  {
    tab: "project",
    target: "tickets",
    title: "The work",
    body: "What's queued, being built and in review.",
  },
  {
    tab: "any",
    target: "chat",
    title: "Ask the hive",
    body: "It sees every machine. Ask what's going on, or ask it to file a ticket or message an agent.",
  },
  {
    tab: "any",
    target: "health",
    title: "Is everything OK?",
    body: "A green dot means healthy. Otherwise it says what's wrong; click it for details.",
  },
  {
    tab: "any",
    target: "settings",
    title: "Settings",
    body: "Accounts, limits, models and which project comes first. You can take this tour again from your picture at the top right.",
  },
];

/** localStorage: the first-visit offer was answered */
export const TOUR_SEEN_KEY = "hub_tour_seen";
/** the event the avatar menu sends to start the tour */
export const TOUR_EVENT = "hub:tour";
/** how long a step waits for its target before skipping it (a missing panel must not strand the tour) */
export const TOUR_WAIT_MS = 4000;

/** the project the tour shows: the one with the most decisions waiting, else the first; null when there are none */
export function tourProject(projects: { id: string; decisions?: number }[]): string | null {
  let best: { id: string; decisions?: number } | null = null;
  for (const p of projects) if (!best || (p.decisions ?? 0) > (best.decisions ?? 0)) best = p;
  return best?.id ?? null;
}

export interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** the part of a rect inside the viewport (a tall panel is spotlit where it shows, not off screen) */
export function clipRect(r: Rect, vw: number, vh: number): Rect {
  const top = Math.max(0, r.top);
  const left = Math.max(0, r.left);
  const bottom = Math.min(vh, r.top + r.height);
  const right = Math.min(vw, r.left + r.width);
  return { top, left, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** the card's position: below the hole if it fits, above it, beside it, else pinned to the bottom middle */
export function placeCard(hole: Rect, vw: number, vh: number, w: number, h = 200): { top?: number; bottom?: number; left: number } {
  const left = Math.max(12, Math.min(vw - w - 12, hole.left + hole.width / 2 - w / 2));
  const below = vh - (hole.top + hole.height);
  if (below > h + 12) return { top: hole.top + hole.height + 12, left };
  if (hole.top > h + 12) return { bottom: vh - hole.top + 12, left };
  const midTop = Math.max(12, Math.min(vh - h - 12, hole.top + hole.height / 2 - h / 2));
  if (vw - (hole.left + hole.width) > w + 32) return { top: midTop, left: hole.left + hole.width + 20 };
  if (hole.left > w + 32) return { top: midTop, left: hole.left - w - 20 };
  return { bottom: 20, left: (vw - w) / 2 };
}
