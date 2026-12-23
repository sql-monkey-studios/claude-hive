# A setting that must not be set from a terminal lives in the hub's database

ADR 0002 puts what people decide in the config repo, committed through the hub. One choice cannot go there: whether a
member's own session may answer decisions in bypass permissions mode without a prompt (#642). It removes a check on sessions,
and every session on a member's machine holds their git push access to the config repo, so a value kept there could be
turned on by the thing it restrains. It is kept in the hub's database instead, per login, written only by a signed-in browser
session on the site for its own login, and read by the member plugin's hook with the member's GitHub token.

The cost ADR 0002 guards against is losing that database. Here the loss turns the setting off, which is the safe state, and
the member turns it on again.

This keeps a session from setting it through anything the terminal is given. It is not proof against a session that drives the
member's signed-in browser, nor against whoever can change the hub address in the hive's config, who could already collect
members' tokens. The prompt it lifts was never a security boundary either: raw `gh` and curl remain (#564).
