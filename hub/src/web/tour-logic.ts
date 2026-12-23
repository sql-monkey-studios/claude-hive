// The guided tour (#542): the steps, and the pure parts of walking them. A spotlight moves from one part of the hub to
// the next, switching tabs as it goes. Targets carry `data-tour="<id>"`, so the steps need no knowledge of the layout.

/** where a step's target lives: the Overview, a project's tab (the one with the most decisions), Settings, or anywhere */
export type TourTab = "overview" | "project" | "settings" | "any";

export interface TourStep {
  tab: TourTab;
  /** the `data-tour` id to spotlight; null: a card in the middle of the dimmed page, about the hive as a whole */
  target: string | null;
  /** the part of the tour it belongs to, shown above its title */
  chapter: string;
  title: string;
  body: string;
}

const HOW = "How it works";
export const TOUR_STEPS: TourStep[] = [
  {
    tab: "overview",
    target: null,
    chapter: HOW,
    title: "One team made of Claude accounts",
    body: "The hive runs several Claude Code accounts at once, on different computers, and makes them work as one: they share your GitHub tickets, build them, review the work and merge what passes.",
  },
  {
    tab: "overview",
    target: null,
    chapter: HOW,
    title: "From ticket to merge",
    body: "A ticket is filed and assigned to an account. That account builds it and opens a pull request, the pull request is reviewed, and once every check is green the hive merges it. You step in only when it asks.",
  },
  {
    tab: "overview",
    target: null,
    chapter: HOW,
    title: "The triagemaster",
    body: "One account at a time leads as triagemaster: it sorts new issues, assigns tickets, reviews every pull request and asks you when it's stuck. If it runs low on budget or goes quiet, the next account in line takes over.",
  },
  {
    tab: "overview",
    target: "budget",
    chapter: "Overview",
    title: "One shared budget",
    body: "Every account's Claude usage adds up to the hive's week. The hive paces itself so it doesn't run out before the week resets.",
  },
  {
    tab: "overview",
    target: "lanes",
    chapter: "Overview",
    title: "Who is building what",
    body: "A lane per account, then Humans: tickets a member is building themselves.",
  },
  {
    tab: "overview",
    target: "projects",
    chapter: "Overview",
    title: "Every project",
    body: "Each project has a tab up top. A number on a tab means it has decisions waiting for you; red means something broke.",
  },
  {
    tab: "project",
    target: "decisions",
    chapter: "A project",
    title: "Where you come in",
    body: "When the hive needs a person, it asks here: a question, or an idea someone posted on Discord. Your answer goes on the ticket.",
  },
  {
    tab: "project",
    target: "tickets",
    chapter: "A project",
    title: "The work",
    body: "Tickets not started, in development and in acceptance, plus what merged lately.",
  },
  {
    tab: "project",
    target: "roadmap",
    chapter: "A project",
    title: "The plan",
    body: "Epics, how far along each one is, and what it waits on. Click one to see its tickets.",
  },
  {
    tab: "any",
    target: "chat",
    chapter: "Anywhere",
    title: "Ask the hive",
    body: "It sees every computer. Ask what's going on, or ask it to file a ticket or message an account.",
  },
  {
    tab: "any",
    target: "health",
    chapter: "Anywhere",
    title: "Is everything OK?",
    body: "A green dot means healthy. Otherwise it says what's wrong; click it for details.",
  },
  {
    tab: "settings",
    target: "accounts",
    chapter: "Settings",
    title: "Accounts, and who leads",
    body: "Each Claude account in the hive. Switch one in or out, set how much of its 5-hour and weekly limits the hive may use, and order them: the top account that's online and has budget is the triagemaster.",
  },
  {
    tab: "settings",
    target: "hive-settings",
    chapter: "Settings",
    title: "Hive settings",
    body: "The version every computer runs and whether they upgrade on their own, whether to build with Atlas (Jahnel Group only), and how long a silent or overloaded computer is left before the hive acts.",
  },
  {
    tab: "settings",
    target: "models",
    chapter: "Settings",
    title: "Models",
    body: "Which Claude model and effort each kind of work uses. Lighter models on routine work save budget.",
  },
  {
    tab: "settings",
    target: "ticket-maker",
    chapter: "Settings",
    title: "Ticket-maker",
    body: "Per project: Full also files the hive's own ideas and bug hunts, Suggestions only files what people report once approved and fixes clear bugs it comes across, Off files nothing.",
  },
  {
    tab: "settings",
    target: "priority",
    chapter: "Settings",
    title: "Project priority",
    body: "Accounts work the projects top to bottom. That's the tour: take it again any time from your picture at the top right.",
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
