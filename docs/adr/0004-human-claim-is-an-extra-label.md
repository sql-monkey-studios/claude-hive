# A human claim is a label beside `ready-for-agent`, not in place of it

A member who builds a ticket themselves marks it `claimed-by-human` (with themselves as assignee and a `[CLAIM]`
comment), and the ticket keeps `ready-for-agent`. Swapping `ready-for-agent` for the new label would have hidden the
ticket from every hive path for free, because developers, the assigner, stall chasing and the absence sweep all work only
`ready-for-agent` tickets. We kept the label so a claimed ticket still reads as triaged, buildable work. The cost is that
every place the hive picks, assigns, counts, chases or takes back a ticket must skip a `claimed-by-human` one, and each
needs a test: a path that misses the label lets an account build the same ticket, since a member's login can also be a
hive account. `ready-for-human` was never an option: it means a Decision, and the triagemaster unassigns it on sight.
(Human-claim grill, 2026-12-11.)
