# A setting that must not be set from a terminal lives in the hub's database

**Superseded 2026-12-23.** The owner had the setting removed: a member who works in bypass permissions mode has already
chosen not to be asked, and what they say in their session is their answer. The hook now always allows the one plain command
in that mode, for every member, and nothing is stored. The accepted cost: ticket and Discord text reaches a session that can
record answers, and the member skills' rule (record only what the member typed in this session) is the only check left there.
Answers are still marked as given without a prompt. The text below is the decision as it was.

ADR 0002 puts what people decide in the config repo, committed through the hub. One choice cannot go there: whether a
member's own session may answer decisions in bypass permissions mode without a prompt (#642). It removes a check on sessions,
and every session on a member's machine holds their git push access to the config repo, so a value kept there could be
turned on by the thing it restrains. It is kept in the hub's database instead, per login, written only by a signed-in browser
session on the site for its own login, and read by the member plugin's hook with the member's GitHub token. The hub also
refuses (403, nothing recorded) an answer marked as given without a prompt from a login whose setting is off.

The cost ADR 0002 guards against is losing that database. Here the loss turns the setting off, which is the safe state, and
the member turns it on again.

## Limits

This keeps a member's GitHub token, which is what a terminal is given, from writing the stored value. It does not make the
setting proof against a session that sets out to get round it:

- A session that drives the member's signed-in browser can use the Settings page.
- The hook reads the setting from the hub address in this machine's local copy of the hive config. A session can edit that
  copy and point the hook at another address that answers "on" (and that also receives the member's token).
- The hub's own deploy credential is a repo-level CI secret. Whoever can push a branch with a workflow can reach the hub's
  database, and the cookie secret that signs a browser session.
- The mark on an answer is `--unprompted` in the command the hook rewrites. Another hook rewriting the same command could
  drop it, and the answer would then be recorded as if a prompt had been shown.

The prompt it lifts was never a security boundary either: raw `gh` and curl remain (#564).
