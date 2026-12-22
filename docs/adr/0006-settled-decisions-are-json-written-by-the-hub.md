# Settled decisions are JSON, written by the hub, and a person's answer outranks an agent's record

Answered decisions are entries in per-scope JSON files in the config repo's `decisions/` (`<owner>__<repo>.json` for a
project, `hive-wide.json` for the hive). Only the hub writes them: through its own answer path for every answer given in
the Decisions panel, a call item or the terminal grill, and through one token route (`hive settled add|import`) for
everything else. Machines read them from their config clone (`hive settled search`). Each entry says who decided, when,
from what source, and what replaced it, and carries `confirmedBy`: an entry recorded by the hub from a member's answer is
confirmed; every entry that came through the token route is unconfirmed (only as good as its source; a member can delete it on the site), so a
person's answer outranks an agent's record. Sessions that find several current answers to one question follow the newest
confirmed one.

We rejected Markdown (no shared parser, so a hand edit is half-read), pull requests to the config repo (nobody merges
them, config PR #5), the hub's database (ADR 0002: decisions must survive its loss) and the prompt (the log grows without
bound, and fingerprinted prompt text would end every running pass on every new answer, #512). One consequence: a file that
would pass 900 KB is refused and raises a FIRE, and splitting it is then a ticket. (#565.)
