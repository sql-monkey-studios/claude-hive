// The hand-off block (core/plugin/rules/hive.md section 2): the marked section a session writes into a ticket or comment
// when it gives the ticket to a person. The Decisions panel shows the newest one and answers from it. The hub only reads
// it; the session writes it. Pure: no I/O.
import { answerOf, isHubRaised } from "../shared/core/settled.js";
import type { DecisionBlock } from "../shared/types.js";

/** the line that opens a block; the newest one on an issue is the one the panel shows */
export const DECISION_MARK = "<!-- hive-decision -->";

const HEAD = /^\*\*(Question|Context|Options|Recommended):\*\*(.*)$/i;
const BULLET = /^(?:[-*]|\d+[.)])\s+(.*)$/;
const FENCE = /^(```|~~~)/;

type Section = "question" | "context" | "options" | "recommended";

const isMark = (line: string) => line.trim() === DECISION_MARK;

/**
 * The block a text's newest marker opens, or null when the marked block is incomplete. Question and Recommended are
 * required; Context and Options may be left out. Lines before the marker are ignored; a block runs to the end of the text or a code fence.
 */
export function parseDecisionBlock(text: string): DecisionBlock | null {
  const lines = text.split(/\r?\n/);
  let start = -1;
  lines.forEach((l, i) => {
    if (isMark(l)) start = i;
  });
  if (start < 0) return null;
  const parts: Record<Section, string[]> = { question: [], context: [], options: [], recommended: [] };
  let cur: Section | null = null;
  const add = (line: string) => {
    if (!cur || !line) return;
    if (cur === "options") {
      const b = BULLET.exec(line);
      if (b) {
        if (b[1]!.trim()) parts.options.push(b[1]!.trim());
      } else if (parts.options.length > 0) {
        // a wrapped option line continues the one above it
        parts.options[parts.options.length - 1] += ` ${line}`;
      } else {
        parts.options.push(line);
      }
      return;
    }
    parts[cur].push(line);
  };
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim();
    if (FENCE.test(line)) break; // a code fence ends the block: what follows is not part of it
    const head = HEAD.exec(line);
    if (head) {
      cur = head[1]!.toLowerCase() as Section;
      add(head[2]!.trim());
      continue;
    }
    add(line);
  }
  const question = parts.question.join(" ").trim();
  const recommended = parts.recommended.join("\n").trim();
  if (!question || !recommended) return null;
  return { question, context: parts.context.join("\n").trim(), options: parts.options, recommended };
}

/** one place a block may be written: the issue body (its opening time) or a comment */
export interface DecisionSource {
  text: string;
  /** epoch seconds it was written */
  at: number | null;
  /** the login that wrote it */
  by: string | null;
}

export interface DecisionRead {
  block: DecisionBlock | null;
  /** when the block-bearing source was written; null when no source has a marker, or the question is answered */
  at: number | null;
  /** a member has answered on the site since the newest block: there is nothing to ask until a new block (#573) */
  answered?: true;
  /** the block is one the hub raised itself (an operational question): no settled answer is hinted beside it (#595) */
  hubRaised?: true;
}

/**
 * The newest decision of an issue. Sources run oldest first (the body, then the comments). Only a source written by a
 * member counts (`members`, lowercased logins): anyone else may comment on a ticket, and their block must not reach the
 * panel. The first counted source, from the newest, that holds a marker decides: a marker whose block is incomplete
 * means "being rewritten", never an older block.
 *
 * An answer the hub posted (`hubLogin`, the only login it writes them as) after that marker closes the question (#573):
 * the ticket may go back to a person later, and the old block must not be asked again. Nobody else's comment does this,
 * and with the hub's login unknown nothing does.
 */
export function newestDecision(sources: DecisionSource[], members: ReadonlySet<string>, hubLogin: string | null = null): DecisionRead {
  const hub = hubLogin?.toLowerCase();
  let answered = false;
  for (let i = sources.length - 1; i >= 0; i--) {
    const s = sources[i]!;
    if (hub && s.by?.toLowerCase() === hub && answerOf(s.text)) answered = true;
    if (!s.by || !members.has(s.by.toLowerCase())) continue;
    if (!s.text.split(/\r?\n/).some(isMark)) continue;
    if (answered) return { block: null, at: null, answered };
    return { block: parseDecisionBlock(s.text), at: s.at, ...(isHubRaised(s.text) ? { hubRaised: true as const } : {}) };
  }
  // answered with no block that counts: a call's block sits in a body the hub wrote, whatever its login
  return answered ? { block: null, at: null, answered } : { block: null, at: null };
}
