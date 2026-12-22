// The phrases a hub decision refusal carries (#564), pure and import-free so the hub gets the same text through
// scripts/sync-core.mjs. The hub builds its error messages from these; the terminal CLI tells the three refusals a
// member must react to differently apart by finding them in the hub's JSON `error`. Neither side spells them alone, so
// the wording cannot drift. quietclock.ts and the tab read other text of the same messages: keep the whole messages as is.

/** 409: the block the member answered from is not the current one ("the decision changed since ...", "the recommendation changed since ...") */
export const DECISION_CHANGED = "changed since you opened it";
/** 404: the item was answered, closed or relabelled; the message reads `#<n> ${DECISION_NOT_WAITING}` */
export const DECISION_NOT_WAITING = "is not waiting for a decision";
/** 409: another answer to the same item is in flight; the message reads `#<n> ${DECISION_BUSY}` */
export const DECISION_BUSY = "is being answered by someone else";

/** the longest answer or note a member can post from the Decisions panel or the terminal; the hub re-exports it as DECISION_TEXT_MAX (hub/src/shared/types.ts) */
export const DECISION_TEXT_MAX = 2000;

const flat = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Which option a block's recommendation names (#600), as an index, or null. It names one only when it opens with that
 * option's own words, or with the option's words before its first colon, and then ends or goes on after `.` `:` `;` `(` or a
 * dash. "Not now unless a call is planned" is a condition, not the option "Not now", so it names none; nor does one that two
 * options fit equally well.
 */
export function recommendedOption(options: readonly string[], recommended: string): number | null {
  const rec = flat(recommended);
  const opens = (words: string) => words !== "" && rec.startsWith(words) && /^(?:$|[.:;]|\s*[(\u2013\u2014]|\s+-\s)/.test(rec.slice(words.length));
  let best: { index: number; length: number } | null = null;
  let tied = false;
  options.forEach((o, index) => {
    const whole = flat(o).replace(/[.;:]+$/, "");
    const lead = whole.split(":")[0]!.trim();
    const length = opens(whole) ? whole.length : opens(lead) ? lead.length : 0;
    if (!length) return;
    if (best && length === best.length) tied = true;
    if (!best || length > best.length) {
      best = { index, length };
      tied = false;
    }
  });
  return best && !tied ? (best as { index: number }).index : null;
}
