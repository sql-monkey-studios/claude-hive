# Team memory is written by the hub, and a session's line needs no person's approval

A line reaches the config repo's `memory.md` from a session only through the hub's token route (`hive memory add|remove`),
committed as the calling member on the default branch. A session cannot merge a PR or push to a default branch, so the old
instruction to add the line "in a small PR" was one no session could carry out. We rejected pull requests to the config
repo (nobody merges them, config PR #5, as in ADR 0006) and having the merger merge a PR that only touches `memory.md` (a
second repo, a second gate and a diff check for the merger, to do what one write does).

Unlike a settled entry that came through a token route (ADR 0006), a memory line is not held as unconfirmed: every session
follows it from its next pass. That lets an agent change what other agents are told with no person reading it first. In
place of a confirmation step there are a required source (the URL the feedback came from, or `chat`), the caller as the
commit's author with the lines and the source in its message, the person credited having to be a member, one line of at
most 300 characters that the scrubber leaves untouched and that holds no invisible or control character, a notice in the studio chat for every change, and `hive memory
remove` for anyone to undo it (a whole line is passed in a file, `--line-file` or `--replaces-file`, never quoted on a
command line; an entry that wraps onto a second line is refused and edited in git). The commit message is made inert, so a
line cannot close an issue or notify an account from the default branch. A confirmation step would bring back the problem this fixes: a change nobody completes.

Every change to `memory.md` ends every running pass in the hive (#512), so the hub takes at most 6 changes a hive and 3 a
caller in any 24 hours (a restart forgets the count), and refuses a change that would grow the file past the 8000
characters a prompt carries. A person can still edit the file in git, which none of these limits cover. (#596.)
