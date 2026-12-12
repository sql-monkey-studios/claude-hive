// Which build of the site a page runs (stale tabs): Vite names the page's entry script by its content hash, so the
// entry's path changes with every deploy. The server says which entry it serves now; an open tab compares it with its own.

/** the entry script's path in a built index.html (`/assets/index-<hash>.js`), or null when it names none */
export function entryOf(html: string): string | null {
  const m = /<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/.exec(html);
  return m ? m[1]! : null;
}

/** the tab runs an old build: both entries are known and they differ (an unknown one, as in dev, is never stale) */
export const staleBuild = (served: string | null, mine: string | null): boolean => !!served && !!mine && served !== mine;
