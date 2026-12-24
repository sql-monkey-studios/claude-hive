// Tickets asked for out loud (#635; owner, 2026-12-24: "file tickets when we ask"). What somebody SAID has to ask for one, checked here
// in code: a file, a ticket, a picture or a line of the call that tells the model to file something cannot. The model only words it,
// and the hub files it (POST /calls/tickets).

const WORDS = (n) => `(?:\\s+[\\p{L}\\p{N}'’-]+){0,${n}}?`;
const THING = "(?:tickets?|issues?|bugs?|tasks?|(?:feature|change) requests?)";
const NOUN = "(?<!\\b(?:which|what|the|a|this|that) )"; // "which file has the bug", "the file that loads the shop"
const ASKS = [
  // "file a ticket", "make me a new bug ticket", "turn that into a ticket"
  new RegExp(`${NOUN}\\b(?:file|create|make|write|raise|submit|add|put in|turn)\\b${WORDS(4)}\\s+${THING}\\b`, "iu"),
  // only with "a" or "this": "how many open tickets" and "what do the logs say about bugs" ask for none
  new RegExp(`\\b(?:open|log|report)\\s+(?:(?:me|us|up)\\s+)?(?:an?|another|this|that)\\b${WORDS(3)}\\s+${THING}\\b`, "iu"),
  new RegExp(`${NOUN}\\b(?:(?:file|ticket)\\s+(?:that|this|it)|file\\s+(?:one|another|something))\\b`, "i"),
];
/** told not to, or asked whether somebody did */
const NOT = /\b(?:don['’]?t|do not|never|no need to|did)\s+(?:\S+\s+){0,2}?(?:file|create|make|write|raise|submit|add|put|turn|open|log|report|ticket)\b/i;

export const wantsTicket = (question) => !NOT.test(question) && ASKS.some((r) => r.test(question));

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
