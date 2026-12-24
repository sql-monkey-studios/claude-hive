// A ticket asked for out loud (#635; owner, 2026-12-24: "file tickets when we ask"). What somebody SAID has to ask for one, checked here
// in code: a file, a ticket, a picture or a line of the call that tells the model to file something cannot. The model only words it,
// and the hub files it (POST /calls/tickets).

const THING = "(?:tickets?|issues?|bugs?|tasks?)";
const ASKS = [
  // "file a ticket", "make me a new bug ticket"; "open" and "log" only with "a": "how many open tickets" asks for none
  new RegExp(`\\b(?:file|create|make|write|raise|submit|add|put in)\\b(?:\\s+[\\p{L}\\p{N}'’-]+){0,4}?\\s+${THING}\\b`, "iu"),
  new RegExp(`\\b(?:open|log)\\s+(?:(?:me|us|up)\\s+)?(?:a|an|another)\\b(?:\\s+[\\p{L}\\p{N}'’-]+){0,3}?\\s+${THING}\\b`, "iu"),
  /\b(?:file|ticket)\s+(?:that|this|it)\b|\bfile\s+(?:one|another)\b/i,
];

export const wantsTicket = (question) => ASKS.some((r) => r.test(question));

/** how the model hands a ticket over: the last line of its answer */
export const TICKET_LINE = 'TICKET: {"project": "one of the project names above", "title": "under 90 characters", "body": "..."}';

/** the answer without its ticket line, and the ticket when it is whole and for one of `repos`; `broken` when there is a line and it is not */
export function readTicket(answer, repos) {
  const m = /^[ \t]*TICKET:\s*(\{[\s\S]*\})?[\s\S]*$/m.exec(answer);
  if (!m) return { say: answer, ticket: null, broken: false };
  const say = answer.slice(0, m.index).trim();
  try {
    const t = JSON.parse(m[1]);
    const repo = repos.find((r) => r.name.toLowerCase() === String(t.project).trim().toLowerCase());
    const title = typeof t.title === "string" ? t.title.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    if (!repo || !title) return { say, ticket: null, broken: true };
    return { say, ticket: { repo: repo.repo, name: repo.name, title, body: typeof t.body === "string" ? t.body.slice(0, 3_000) : "" }, broken: false };
  } catch {
    return { say, ticket: null, broken: true };
  }
}
