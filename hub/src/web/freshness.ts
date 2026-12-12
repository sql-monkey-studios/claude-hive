// An open tab reloads itself after a deploy (stale tabs): it asks the server which build it serves now, every minute
// and whenever the tab comes back into view. On a new build it reloads at once when the tab is hidden, else at the first
// check when nobody is typing, so a half-written message is never lost.
import { staleBuild } from "../shared/build";

export const FRESHNESS_MS = 60_000;

/** this page's own entry script, as a path */
function mine(): string | null {
  const s = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
  return s ? new URL(s.src, location.href).pathname : null;
}

/** someone is typing: a text field has focus, or a text area holds text */
function typing(): boolean {
  const a = document.activeElement;
  if (a instanceof HTMLTextAreaElement || (a instanceof HTMLInputElement && !["button", "checkbox", "radio", "submit"].includes(a.type))) return true;
  if (a instanceof HTMLElement && a.isContentEditable) return true;
  return Array.from(document.querySelectorAll("textarea")).some((t) => t.value.trim() !== "");
}

export function watchFreshness(): void {
  const own = mine();
  if (!own) return;
  let stale = false;
  const check = async () => {
    if (!stale) {
      try {
        const r = await fetch("/hub-build", { cache: "no-store" });
        if (r.ok) stale = staleBuild((await r.text()).trim(), own);
      } catch {
        return; // offline or the hub is restarting: the next check asks again
      }
    }
    if (stale && (document.hidden || !typing())) location.reload();
  };
  setInterval(() => void check(), FRESHNESS_MS);
  document.addEventListener("visibilitychange", () => void check());
}
