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
 * Which option a block's recommendation names (#600), as an index, or null. Strict, because a wrong mark is a wrong answer in
 * one click: the recommendation is exactly one option's whole text, then nothing or a full stop and a space (the form hive.md
 * asks for). Anything else after it can change the meaning ("Approve (once the price is fixed)", "Yes: but only the test
 * data", "Cap uploads at 1.5 MB"), so it names none. The longest option that fits wins; two the same name none.
 */
export function recommendedOption(options: readonly string[], recommended: string): number | null {
  const rec = flat(recommended);
  const whole = options.map((o) => flat(o).replace(/[.;:]+$/, ""));
  const fits = whole.filter((w) => w !== "" && rec.startsWith(w) && /^(?:\.? ?$|\. )/.test(rec.slice(w.length)));
  const best = fits.sort((a, b) => b.length - a.length)[0];
  return best === undefined || whole.indexOf(best) !== whole.lastIndexOf(best) ? null : whole.indexOf(best);
}
