// Tickets asked for out loud (#635; owner, 2026-12-24: "file tickets when we ask"). What somebody SAID has to ask for one, checked here
// in code: a file, a ticket, a picture or a line of the call that tells the model to file something cannot. The model only words it,
// and the hub files it (POST /calls/tickets).

const WORDS = (n) => `(?:\\s+[\\p{L}\\p{N}'’-]+){0,${n}}?`;
const THING = "(?:tickets?|issues?|bugs?|tasks?|(?:feature|change) requests?)";
const FILE = "(?<!\\b(?:which|what|the|a) )\\bfile"; // the verb: not "which file has the bug", "the file that loads the shop"
const MAKE = "(?:create|make|write|raise|submit|(?<!\\b(?:which|what|the|a) )(?:add|turn)|put in)"; // not "the turn timer bug"
const ASKS = [
  // "file a ticket", "make me a new bug ticket", "turn that into a ticket"
  new RegExp(`(?:${FILE}|\\b${MAKE})\\b${WORDS(4)}\\s+${THING}\\b`, "iu"),
  // only with "a" or "this": "how many open tickets" and "what do the logs say about bugs" ask for none
  new RegExp(`\\b(?:open|log|report)\\s+(?:(?:me|us|up)\\s+)?(?:an?|another|this|that)\\b${WORDS(3)}\\s+${THING}\\b`, "iu"),
  // "why is this file that big" is not one
  new RegExp(`(?:(?<!\\b(?:this|that) )${FILE}|\\bticket)\\s+(?:that|this|it)\\b|${FILE}\\s+(?:one|another|something)\\b`, "i"),
];
// told not to, or asked whether somebody did. Between the "not" and the filing only small words may stand, so that "the doors don't
// open, file a ticket" and "don't forget to file a ticket" still ask for one
const SMALL = "(?:(?:please|just|actually|ever|even|you|we|me|us|bother|go|and|to|need|have|want|think|should|yet) ){0,5}";
const NOT = new RegExp(
  `\\b(?:don['’]?t|do not|never|no need to|did(?: [^\\s.?!,;]+){1,3}?) ${SMALL}(?:file|ticket|open|log|report|${MAKE}) (?:(?!file\\b)[\\p{L}\\p{N}'’-]+ ){0,4}?(?:${THING}|it|this|that|these|those|them|one|any|something)\\b`,
  "iu",
);

export const refusesTicket = (words) => NOT.test(words.replace(/\s+/g, " "));
export const wantsTicket = (question) => !refusesTicket(question) && ASKS.some((r) => r.test(question));

/** how the model hands a ticket over: a line at the end of its answer, one for each */
export const TICKET_LINE = 'TICKET: {"project": "one of the project names above", "title": "under 90 characters", "body": "..."}';
export const MAX_AT_ONCE = 5;

function parseTicket(text, repos) {
  try {
    const t = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    const repo = repos.find((r) => r.name.toLowerCase() === String(t.project).trim().toLowerCase());
    const title = typeof t.title === "string" ? t.title.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    return repo && title ? { repo: repo.repo, name: repo.name, title, body: typeof t.body === "string" ? t.body.slice(0, 3_000) : "" } : null;
  } catch {
    return null;
  }
}

/** the answer without its ticket lines, the tickets that are whole and for one of `repos`, and how many were not */
export function readTickets(answer, repos) {
  const [say, ...lines] = answer.split(/[-*> \t]*\bTICKET\**:\**/);
  const tickets = lines.slice(0, MAX_AT_ONCE).map((l) => parseTicket(l, repos)).filter(Boolean);
  return { say: say.trim(), tickets, broken: lines.length - tickets.length };
}
