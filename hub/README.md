# Hive hub

The hive's web app: one place for the team to see and talk to the hive. The plan is in [docs/hub/PRD.md](../docs/hub/PRD.md) and the build order in [docs/hub/slices.md](../docs/hub/slices.md).

Slice 1 is a read-only dashboard per project: who's triagemaster, each account's usage and pace, tickets in flight, fires from the last 24 hours, and the channel stream. It reads GitHub and the hive's private ntfy channel. Nothing on the machines changes.

## Config

`hub.config.json` names the instance and its projects. It's gitignored, so start by copying `hub.config.example.json`. Each project's `topicEnv` names an optional env var holding that project's private channel topic. Without it, the hub takes the topic from the first member's voice runner that reports it. The hub has one mode: the site runs from the hive's config repo (`hives` and `hive`, below), and its `projects.json`, `accounts/` and `hive.json` hold the roster, the account switches and stops, the ticket-makers and the project priority. The Overview and Settings tabs edit them by commit. A leftover `studio` key (the pre-hive studio repo) is ignored with a warning at start-up. The studio repo is an ordinary project now: list it in `projects` if it should have a tab.

Secrets come from the environment only. Never commit them, and never log the topic.

| Var | What |
| --- | --- |
| `GITHUB_TOKEN` | Reads issues, PRs and the rosters, and writes the config repo. With push access to claude-hive it also tags the releases (#593) |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | GitHub OAuth app for login. Callback URL: `<HUB_BASE_URL>/auth/callback` |
| `SESSION_SECRET` | Signs the session cookie (`openssl rand -hex 32`) |
| `HUB_BASE_URL` | Public URL, e.g. `https://hive-hub.fly.dev` |
| `HIVE_TOPIC_<PROJECT>` | The channel topic, from a machine's `$HIVE_STATE/msg.conf` (each project's `topicEnv`, e.g. `HIVE_TOPIC_HIVE` for the hive's own tab). Optional: a project without one connects when a member's voice runner reports its topic from `~/.claude/hive/<owner>__<repo>/<handle>/msg.conf`; until then its relays are refused with a note saying so |
| `HUB_VOICE_TOKEN` | Optional. Voice runners sign in with their member's own GitHub login (roster handles only), so nothing has to be shared. Set this only to also accept a shared secret from `$HIVE_STATE/hub.conf` |
| `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID` | Optional. The Discord bot token (secret) and the server id. Together they turn on the bug-channel intake (#377): each project's `#<id>-bugs` channel is read and each new player message is filed as a `needs-triage` issue in that project's repo. Without either, the intake is off and the site's Decisions panel says so |
| `HUB_DB`, `PORT`, `HUB_CONFIG` | Optional. Defaults are `hub.db`, `8787` and `hub.config.json` |

Only GitHub logins on the roster, and collaborators on the site's hive's config repo (below), can sign in.

## Hives (the rebuilt core, issue #326)

`hives` in `hub.config.json` lists the config repos (`owner/name`) this hub serves for the rebuilt core
(`docs/spec/core.md` section 5). Without it, none of this is switched on and the hub behaves as before. The site at `/`
is the only UI: it shows the hive named by `hive` in `hub.config.json` (default: the first of `hives`).

- **Access** to `/` and `/api/*` is checked against that hive's config repo: the signed-in login must be a
  collaborator on it, cached for 5 minutes. Anyone else is refused at sign-in with a 403. If GitHub cannot answer, the
  request gets a 503 and the failure is not cached.
- **Machines** use the existing `/voice/ws` with `Authorization: GitHub <gh token>`, which is checked and never kept.
  They send `report` every tick, plus `fire` and `claim`, and get `live`, `claim-result` and `protocol-error` back. The
  frame types are in `src/shared/core/protocol.ts`, a copy of `core/src/shared/protocol.ts` (edit core's, then copy;
  a test fails if they differ). A login that is not on the old roster may connect as a hive machine only, and its
  `hello` is refused.
- **The hub elects each hive's TM** from `accounts/<login>.json` succession in the config repo and liveness from
  reports. It **raises its own FIREs** for a machine silent for 3 ticks, a check not PASS for 5 minutes, an account
  refused on a second machine, and a config repo unreadable for 5 minutes. FIREs go to the hive's ntfy topic if it
  has one.
- Live state (`hive_*` tables) is in the hub database. People's decisions are read from the config repo (cached for a
  minute) and never stored. The hub's `GITHUB_TOKEN` must be able to read each listed config repo and list its
  collaborators.

## Tester feedback (match3#204)

`POST /feedback/<project id>` takes one report from a game's in-game Feedback button, with no login. The body is JSON:
`{"game": "<project id>", "type": "Bug|Balance|Confusing UI|Idea|Other", "text": "...", "name": "", "version": "...",
"context": "..."}` (`text` at most 1000 characters, `name` and `version` at most 40, `context` is trimmed to 8000; the
body at most 16 KB). It uses the same bot token and server as the Discord intake above, so it adds no setting. The hub
scrubs the report and posts to the project's `<id>-bugs` channel (creating the channel the first time when the bot has
Manage Channels) only the player's words, `<name> reported from the game: "<text>"` ("A player" when no name is given),
with pings off. It files a `needs-triage` issue with the type, build and game state that links the Discord message, so
it reaches the site's Decisions panel like any Discord report. When GitHub fails, the issue is kept in the hub database
and retried, across hub restarts, until it is filed (after 1, 5, 15 and 60 minutes, then every 60). A person's reply to
the post in Discord is added to the issue; a reply read while the issue is still unfiled becomes an issue of its own.
Nothing is sent back to the player. Answers: 200 `{ok, issue}` (`issue` is null while filing is still being retried),
400 a bad report, 404 an unknown project (or no feedback), 413 too large, 429 rate limited (5 reports per client in 10
minutes, 60 per project per hour; `Retry-After` is set; the client is Fly's `fly-client-ip`), 502/503 Discord or GitHub
could not take it. The route answers CORS (`Access-Control-Allow-Origin: *`, on the preflight and the POST) so a web
build can call it.

### Sending a test report (agents working on a game, read this)

**Never send a report without the marker to test: it is posted publicly and leaves a ticket for triage.** Start the text
with `[hive-test]` (any case), either typed into the game's Feedback button or sent to the route:

```
curl -sS -X POST https://<hub>/feedback/<project id> -H 'Content-Type: application/json' \
  -d '{"game": "<project id>", "type": "Bug", "text": "[hive-test] checking the button", "version": "dev"}'
```

The answer is 200 `{ok: true, issue: null, test: true, post: "<what would have been posted>"}`. A 200 answer with no
`test: true` means the report was real.

- **Checked:** the request reaches the hub, feedback is set up, the project is known, the report is valid, the rate limits
  (a test counts toward the client's limit and a project limit of its own, never the players') and that the bot can read the Discord server's channels.
- **Not checked:** permission to post in Discord or create the channel, and filing on GitHub. Nothing is posted, filed or
  stored.

## Call notes (#483)

A member on a dev voice call runs the call recorder on their own machine (`docs/hub/call-recorder.md`). It brings the
studio's Discord bot into the call, transcribes each speaker locally with Whisper, and sends the finished transcript to
`POST /calls`, signed in with that member's own GitHub token (`Authorization: GitHub <token>`): the hub checks the login is
a collaborator on the site's hive config repo, as it does for hive machines (401 no or bad token, 403 not a member, 503
GitHub could not say). No shared secret. The hub then:

1. files one "Call notes" issue holding the transcript in `calls.repo`, which **must be private**: the hub checks on
   every call and refuses (503) when GitHub says it is public or the token cannot see it;
2. asks the triagemaster's machine to read the transcript with no tools (the same no-tools ask What's new uses; a long
   call is read in parts) and to propose the call's tickets and decisions as JSON, each with its project repo;
3. files each (at most 10) as a `needs-triage` issue whose first line is `Call notes: <repo>#<n>`, so it shows in the
   site's Decisions panel for a member to approve or decline. Transcript quotes go only into private repos; a public
   repo's issue gets the description and a link. Likely duplicates are linked;
4. comments the summary and the filed list on the call-notes issue and closes it.

When no triagemaster can read the call, the hub tries again every 15 minutes for a day, then says so on the call-notes
issue. Nothing is filed twice. Setup: `"calls": {"repo": "<owner>/<private repo>", "tab": "studio"}` in
`hub.config.json` (`tab` is optional); it needs the site hive (`hives`), whose members may record. The hub's
`GITHUB_TOKEN` must be able to create issues in `calls.repo` and in every project repo. Body:
`{"id", "channel", "startedBy", "startedAt", "endedAt", "stopReason": "command|empty|cap|error", "participants": [names],
"segments": [{"speaker", "start", "end", "text"}]}` (times ISO, `start` and `end` in ms into the call; the body at most
1 MB). Answers: 200 `{ok, issue, url}` (the same issue for a repeated `id`), 400 a bad call, 401/403 sign-in, 404 off,
409 the same call is being filed right now, 413 too large, 502 GitHub failed, 503 the repo is public or unseen.

`GET /calls/optouts` answers `{users: [Discord user ids]}`, the people who reacted 🚫 on a recorder's notice; `POST
/calls/optouts` with `{"user": "<Discord user id>", "out": true|false}` adds or removes one and answers the new list. Same
sign-in. Every member's recorder reads the list at start, so an opt-out holds on any machine.

`GET /calls/bot` answers `{token, guildId}`: the studio bot's `DISCORD_BOT_TOKEN` and `DISCORD_GUILD_ID`, which the
recorder logs the bot in with for the call. Same sign-in, so exactly the hive's members get it; `Cache-Control: no-store`;
each hand-out is logged with the member's login (never the token); 503 when the hub has no bot secrets. The token is never
committed or stored on a member's machine, and changing the Fly secret rotates it for every recorder at its next start.

### A question asked out loud (#635)

The recorder's bot answers when someone says its wake phrase (`docs/hub/call-recorder.md`, "Answering out loud (#635)").
`POST /calls/ask` (signed in like `/calls`; on whenever `/calls` is) with `{"id": "<the recorder's call id>", "speaker",
"question", "lines": [{"speaker", "text"}]}`: the body at most 32 KB, `question` 1 to 500 characters, at most 60 `lines`.
The hub adds the open tickets of the project repos GitHub reports as public (no epic and no `needs-triage` issue; a repo
whose privacy is unknown is left out) and asks the triagemaster's machine through the same no-tools `voice.summarize`, on the
hive's `summary` model. It answers 200 `{say}`: plain words to speak, at most 350 characters, scrubbed, with no links or
markdown. 400 a bad body; 401/403/503 sign-in; 404 calls not configured; 413 too large; 429 with `Retry-After` (one question
in flight and 30 an hour per login); 502 no machine or no usable answer; 504 none in 30 seconds. Nothing is stored; the log
has only the login, the time taken and the outcome. A recorder on a computer with the games' checkouts answers there instead
and calls this route only when that fails; this route knows neither the code nor the live game state.

`POST /calls/tickets` (same sign-in; at most 8 KB) is a ticket someone asked the bot for out loud: `{id, repo, title, body}`.
The hub files it at once in that project of the hive as `needs-triage`, cleaned like a proposal, and answers `{repo, issue, url}`.
The text goes to a public repo too, never who asked. The same title twice on a call answers the first one with
`existing: true`, and the new text becomes a comment on it (`added: false` when that failed).
400 a bad body or a repo that is not a project; 429 over 10 a call or 20 an hour per login; 502 GitHub refused. The call's notes
list these tickets, and the triagemaster is told not to propose them again.

### Game state beside the call (#536)

A tester's game can add its state to the call notes. Plan: `docs/plans/536-call-telemetry.md`; design:
`docs/hub/call-recorder.md`, "Game state (#536)". Routes exist only when `/calls` is on (else 404).

- `POST /calls/live` (signed in like `/calls`) with `{"id": "<the recorder's call id>", "clientNow": <Date.now() on the recorder>}`
  answers `{code, expiresAt}`. The code is 6 characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, unique among open calls. A
  repeat by the same login gets the same code, another login gets 409. The hub stores its clock minus `clientNow` as the
  recorder's skew. A code is open until the call's `POST /calls`, until closed, or for 4 hours.
- `POST /calls/live/:id/close` (same sign-in and login, idempotent) closes the code for a call that will not be posted
  (nothing transcribed, refused, or saved to send later). A pending call resent within 7 days still gets its game lines.
- `GET /calls/live/:id/game` (same sign-in and login) is what the joined games are doing now, for the bot's spoken answers (#635):
  `{players: [each player's newest event], recent: [up to 10 older ones of each and their last snapshot, oldest first]}`, an event being `{player, game, kind,
  ago (ms), state}`. `game` is null after a hub restart until that player's next batch. 403 another login's call, 404 no such call.
- `POST /calls/game/:code` is **public** (no sign-in, CORS like `/feedback/:project`; the code is the gate). Body at most 16 KB:
  `{"game": "<a site hive project id>", "version", "player", "sentAt": <epoch ms>, "events": [{"at": <epoch ms>, "kind", "state": {...}}]}`.
  At most 50 events; `kind` is any lowercase word of 1-24 letters or `_` (match3 sends `join`, `scene`, `round_start`, `round_end`, `buy`, `boss`, `snapshot`, `leave`; any other kind is stored and shown as the lowest priority); `state` has at most 16 keys (`^[a-z][a-z0-9_]{0,23}$`) whose values are a
  finite number, a boolean, a string of at most 80 characters or a list of at most 10 of those (anything else is dropped);
  `player` is cleaned and at most 40 characters. `sentAt` more than 12 hours from the hub's clock gets 400; events outside
  `sentAt - 10 min .. sentAt` are dropped. Answers: 200 `{ok, accepted}`, 404 a code not open now and not used in the last 7 days, 410 a call that has
  closed (the game should stop), 413, 429 `Retry-After` (the game keeps its queue). Limits: per IP 1 batch every 2 s (burst 5)
  and 20 wrong codes per 10 minutes; per call 10 players and 3,000 events, and at most 1,000 events from one player name.
- At `POST /calls` the events are put on the call's clock and merged into the transcript as `[mm:ss] [game] <player>: ...`
  lines (at most 6,000 characters per started 10 minutes of call, thinned evenly). The joined lines are kept in the
  private call-notes issue, and also in the hub's database copy of the call until the notes proposal is done; events for
  a call that never arrives are deleted after 7 days.

The same call code lets a tester's game record **its own picture** (no sound, nothing else on the screen) when the tester ticks
a separate box; design and consent: `docs/hub/call-recorder.md`, "Screen recording (#536)".

- `POST /calls/screen/:code` is **public** (CORS, the code is the gate). One segment of WebM or MP4 per request, at most 6 MB,
  `Content-Length` required, query `session` (32 hex), `seq` (0 to 999), `at` and `sentAt` (the game's `Date.now()`), `dur`
  (ms, at most 180000) and `player`. Refused before the body is read: 411, 413, 429 `Retry-After`, 404 and 410 for a code, 400, and
  507 for a quota (4 recording at once and 12 sessions per call, 2 GB per call, 8 GB in all) or a disk with under 1 GB free.
  A retry of the same `(session, seq)` replaces the first upload. Stored under a random name in `/data/screen`.
- Members only (hub sign-in; 401 otherwise): `GET /api/calls/:callId/screen?session=&t=` (`t` as `h:mm:ss`, `mm:ss` or seconds;
  302 to the segment with `#t=`), `GET /api/calls/screen/:id` (the video, `Range` supported, sandboxed),
  `GET /api/calls/:callId/screen/manage` (a page listing the recordings) and `POST /api/calls/:callId/screen/delete`
  (`{session}`, or `{all: true}` for the whole call). Footage is deleted 30 days after the notes are filed.

## The board and the available tickets (human claims, #493)

`GET /hives/<owner>/<repo>/board` and `GET /hives/<owner>/<repo>/available[?project=<owner/name>]`, where `<owner>/<repo>` is the
hive's config repo (only the hive the site shows is served, else 404). Signed in like `/calls`: `Authorization: GitHub <token>`
with the member's own GitHub token, a collaborator on the config repo (401 no or a bad token, 403 not a member, 503 GitHub
could not say).

- `board` answers `{hive, board: [...]}`: every ticket in development (queued, working or review blocked; see GLOSSARY.md), with
  `project`, `number`, `title`, `holder` (the account's login, or the member's for a human claim), `human`, `state`,
  `lastPush`, `pr` and `touches`.
- `available` answers `{hive, available: [...]}`: open `ready-for-agent` tickets with no PR, no open dependency, no human claim, in
  the hive's order of work (priority, then the project's place in the hive, then the oldest). Tickets nobody holds come first,
  then those assigned to an account with no PR yet (the hub reads no comments, so it cannot tell whether that account started:
  each carries `updatedAt`). Each carries its `touches` and `overlaps`: the tickets in development in the same project whose
  Touches share a file (a directory counts as every file below it) with the shared paths.

Both answers carry `unread`: the repos whose last GitHub read failed, whose lists may be empty or old, so a session never takes
them for "nothing". `?project=` naming a repo the hive does not list answers 404. A dependency nobody can read (a repo the hive
does not list, a project in `unread`) counts as open, as in the triage skill.

`lastPush` is the ticket's PR's last update (a push updates it), else the issue's last update. The Overview's lanes
(`StudioState.lanes`) come from the same data: one lane per switched-in account, even empty, a switched-out account only while it
holds a ticket in development, then one Humans lane naming the member on each card. A member's draft PR is ignored: the ticket
stays `working`.

### The quiet clock (`src/server/quietclock.ts`, #494)

A human claim that goes quiet is not held for ever. Activity is only the claimant's own: the `[CLAIM]` comment, a push to the
claim's branch (`<type>/issue-<n>-<slug>`; the head commit's date), a comment, review or other event by the claimant on the ticket or its
PR (read from the PR's timeline), and the hub's "Keep it" answer. The PR's `updated_at` is not counted: the triagemaster's labels and the
merger's rebase requests move it. The clock is paused while the next move is the hive's: the PR is ready with neither `review-passed`
nor `review-blocked`, or it is `review-passed`, or its checks are pending. A paused claim raises no Decision, releases nothing, and has
an open Decision withdrawn; quiet time counts from the later of the last activity and the end of the last pause. After 24 wall-clock
hours without activity the hub posts a decision block on the ticket for the claimant (keep or release), naming the ticket
by its title, and labels it
`ready-for-human`, so the Decisions panel shows it. "Keep" resets the clock; an answer that starts with "release" releases at once;
activity after the Decision was raised withdraws it. After 48 hours the hub unassigns the member, removes `claimed-by-human` (and the
Decision's `ready-for-human`) and comments with the branch, the PR and the last activity; the ticket returns to the triagemaster's
pool. Every project of the hive is covered; weekends count. The job runs from the hub's minute refresh, at most every 5 minutes.

## The Decisions panel from the terminal (#564)

The panel's items, for a member's own session (`hive decisions`, `hive decide`, the grill skill), behind the same sign-in as
`board` and `available` (`Authorization: GitHub <token>`; 401 no or a bad token, 503 GitHub could not say, 404 `not found` for any
other hive). `?project=<owner/name>` is required: 400 without it, 404 `no project <x> in this hive` for a repo the hive does not
list (any case matches; the answers carry the hive's spelling).

- `GET /hives/<owner>/<repo>/decisions?project=` answers `{hive, project, decisions: [...], unread}`: the panel's items in the
  panel's order, as the tab shows them (`unread`: the project's last GitHub read failed, so the list may be empty or old).
  It reads the hub's cache, which refreshes every 60 seconds.
- `GET /hives/<owner>/<repo>/decisions/<n>?project=` answers `{item}`: that one item read fresh from GitHub (its issue and
  comments), so after a 409 a re-ask shows the block as it is now. 404 `#<n> is not waiting for a decision` when it was answered,
  closed or relabelled; 502 when GitHub cannot be read; 429 after 30 fresh reads a minute from one login (each costs two GitHub
  calls on the hub's token).
- `POST /hives/<owner>/<repo>/decisions/<n>?project=` takes the tab's body, `{verdict: "approve" | "deny", text?, option?, expect?}`
  (one shared check, so the two cannot drift), and answers 204 through the same `store.decide` as a tab answer: same `expect`
  check, same comment (`Decision (via site, <login>): ...`), same relabel or close. Refusals are the tab's: 400 bad body, 404 not
  waiting, 409 `... changed since you opened it` (the block moved: re-read and ask again) or `... is being answered by someone
  else`, 413 text over 2000 characters or a body over 16 KB, 502 GitHub unreadable, and 403 when the site's hive has no writer
  configured (`store.decide` then falls back to the old studio-member check, which a hive collaborator is not). The three phrases
  a client tells apart are exported from `core/src/shared/decisions.ts` (`DECISION_CHANGED`, `DECISION_NOT_WAITING`,
  `DECISION_BUSY`); the hub builds its messages from them.

Only collaborators on the hive's config repo can use these routes. An account that is only on the old roster can sign in to the
tab (cookie) and answer there, but has no config-repo access and so cannot use the token routes.

### Answering without the prompt in bypass permissions mode (#642)

In `bypassPermissions` mode a member's own session records answers without the confirmation. There is no setting (ADR 0008).

- `GET /hives/<owner>/<repo>/decide-bypass` (the member's GitHub token) always answers `{on: true}`: the hook of v2.0.0-alpha.32
  and older asks it first. A newer hook does not.
- An answer the hook ran that way carries `unprompted: true` in the POST above. The ticket comment ends with
  `_Given in a member's own session without a permission prompt._`, and an approving answer to a question is then always
  quoted (`> `), even when it is one line. The settled log entry is tagged `unprompted`; `answerOf` leaves the closing line
  out of the answer and gives the same tag when the log is backfilled from the comment.

## The settled decisions log: the token route (#565)

Answers given in the hub (the Decisions panel, a call item, the terminal grill) are recorded by the hub itself, confirmed, in the hive's
config repo (`decisions/<owner>__<repo>.json`, `decisions/hive-wide.json`). Everything else (an answer on an issue, in a chat, in
another terminal's grill, or found by `hive settled backfill`) reaches the log through this route, behind the same sign-in as `board`
(`Authorization: GitHub <token>`; 401 no or a bad token, 403 not a member of the config repo, 404 `not found` for any other hive).

- `POST /hives/<owner>/<repo>/settled` takes `{entries: [...]}`: 1 to 200 entries, at most 256 KB (413 above). An entry is
  `{decidedOn, question, answer, decidedBy: [login], via, sources: [...], scope, supersedes?, tags?, key?}`. `via` is `issue`, `chat`,
  `grill` or `backfill` (`hub` and `call` belong to the recorder: 400). `scope` is `hive` or one of the hive's projects; any spelling
  of a listed project (other owner after a transfer, other case) is stored as the listed one, anything else is a 400. Question and
  answer go through the scrubber. `recordedBy`, `confirmedBy`, `recordedAt`, `id` and `origin` are never read from the body: the hub
  sets them. **Every entry is unconfirmed (`confirmedBy: null`), whoever calls, whoever the decider is and whatever the body says**;
  only an answer given in the hub or a member's click on the site confirms. `supersedes` may name only unconfirmed entries of the
  entry's own scope (400 otherwise, and for a ref that names no entry).
- `key` (1 to 40 characters of `a-z0-9-`, unique in the request, not stored) lets `supersedes` hold `"#<key>"`, so an old and a new
  answer can be sent together in either order; an unknown key, a cycle or a key naming an entry of another scope is a 400. The older
  entry of such a pair is committed already superseded.
- Each file is one commit authored by the caller, `hub: <login> recorded <k> settled decision(s)`. An entry the log already holds
  (the same answer from the same source) is skipped, so a re-run adds nothing. The one exception: an entry with `answeredNow: true`
  (`hive settled add` sends it; the answer is being given now) is recorded when the answer it repeats has since been replaced or
  retracted, unless it is dated before that happened or cites the very comment URL the old entry came from. A bad input is a 400 naming the entry (`entry 3: ...`) and changes nothing.
- The answer is `200 {refs, skipped, batch}`: `refs` the new entries' refs in request order, `skipped` `[{entry, ref}]` (the 1-based
  entry and the ref already holding its answer), and one `batch` id for the whole request. When one file's commit fails after another
  landed, the answer also carries `failed: [{file, error}]`, so the caller knows exactly what landed. `notes`, when present, are lines
  to show the caller: a `#key` that named a confirmed entry and so superseded nothing, and a ref in the answer that is not current
  (superseded or retracted). GitHub failing before any file landed is a 502 and nothing is recorded.
- `GET /hives/<owner>/<repo>/settled/info` answers `{hubLogin}`: the login of the hub's GitHub token (`backfill` needs it to tell
  the hub's own comments from members').

### The Settled view's routes (site cookie, members of the hive only)

- The panel is on each project's page, not on the Overview. The hive-wide decisions are listed on one project's page: the project whose repo is named `studio`, else the hive's own repo, else the first project.
- `GET /api/settled?project=<owner/repo|hive|all>&q=<words>&history=1&unconfirmed=1` answers `{entries, groups, partial, total, scopes, skipped, readOnly}`
  (`SettledReply` in `src/shared/types.ts`): current entries unless `history`, found by core's `search` (every word, then half of them as `partial`), or all of them
  with no `q`; at most 200 `entries`, `total` counts the matches; `groups` lists the current answers to one question (the newest confirmed first); `skipped` names a
  `decisions/*.json` the hub could not read. The folder is read at most once a minute and again after every commit the hub makes; a read that fails is not
  repeated at every request (the last good read is served, or the 502, until a minute has passed or a commit lands). 400 for a `project` that is not `all`, `hive`
  or `owner/repo`, 502 when the folder cannot be read and nothing was read before.
- All of these sit behind the site's session gate (`/api/*`): 401 without a valid cookie, 503 when membership of the hive cannot be checked right now. That gate is the
  whole authorization: the corrections do not ask for membership again.
- `POST /api/settled/change {ref, answer}` records a confirmed entry by the member that replaces `ref` (`via hub`, `sources [ref]`, the question copied);
  `POST /api/settled/retract {ref, why}` retracts it and every older answer it replaced; `POST /api/settled/confirm {ref}` or `{batch}` confirms one current unconfirmed entry or every one of an import.
  Each is one commit as the member (one per file for a batch), 400 for a ref that is not current or a bad field, 404 for an unknown ref or batch, 409 for a file
  that is not valid or would pass the size limit, or that kept changing under both attempts (`kept changing while the hub wrote it`), 502 and a FIRE when GitHub refuses the
  commit. The 404 for an unknown ref is deliberate: the ref names no entry, which is a different answer from a ref that exists and is not current (400). With
  `HUB_SETTLED_FIXTURE` set every correction answers 409 (`the dev fixture is read-only`).

### The Decisions panel's guard (#565)

`GET /api/projects/<id>/state` puts the settled log beside each open question that has a decision block. `DecisionItem.prior` is a hint: a block with no `Prior decision:` line
whose question looks like a current entry of the project or of the hive-wide log (`similar` in core, best match) carries that entry, and the panel shows it as "Answered before"
with a **Same answer** button, which posts the existing answer route with the text `Same as <ref>` (the recorder resolves it, so the answer is the entry's own). A block that cites
`Prior decision: <ref>` gets no hint; `DecisionItem.priorShown` is the cited entry as it stands now, marked "no longer current" when it was replaced or retracted. The hub logs
each hint once per question: `hub: settled hint <repo>#<n> -> <ref>` (the line V14 counts). The panel reads the log from the Settled view's cache, so a hint can be up to
a minute behind a commit made by someone else (the cache is also dropped, and read again at once, at every commit the hub makes); until that read lands after a commit the panel offers no hint
rather than one from before it.

## Team memory: the token route (#596)

A session cannot open and merge a PR on the config repo, so it adds a team-memory line here (`hive memory`, ADR 0007), behind the
same sign-in as `board` (401 no or a bad token, 403 not a member of the config repo, 404 `not found` for any other hive, 503
GitHub could not say whether the caller is a member).

- `POST /hives/<owner>/<repo>/memory` takes `{add?: {text, by, source}, remove?: string}`, at least one, at most 16 KB (413 above).
  `text` is the preference alone: one line of at most 300 characters; the hub builds `- YYYY-MM-DD (<by>): <text>` (the UTC date).
  `by` is a member of the hive. `source` is `chat` or an `http(s)` URL of at most 300 characters. Neither may hold an invisible
  or control character (Unicode `Cc`, `Cf`, `Cs`, `Zl`, `Zp`: a tab, a zero-width or bidi mark, a tag character). `remove` is a
  whole bullet line of `memory.md` (both sides trimmed, CRLF ignored, `* ` the same as `- `), and may hold such a character, so a
  line written by hand can still be taken out. With both, the new line takes the removed one's place. A session passes that
  line with `hive memory`'s `--replaces-file` or `--line-file`.
- `200 {added?, removed?}`: committed to the default branch. `200 {already}`: a line says the same thing (case, spacing, date and
  name aside), so nothing is written, not even the remove. A missing `memory.md` is created with the seed header first.
- 400: a bad body, text, source or name; text or source the scrubber would redact (refused, never stored redacted); `remove`
  matching no bullet line or more than one, or an entry that goes on below its first line (the next line is not blank, a top-level bullet or a heading, or an indented line follows a blank one; a nested bullet counts as
  its own): a member edits that entry in git. 409: the file would grow past 8000 characters (a remove, or a replace that does not
  grow it, is never refused for size), or kept changing under both attempts. 429: at most 6 changes a hive and 3 a caller in any
  24 hours, counted in memory (a restart forgets them); a refused or failed write does not count. 502: GitHub could not say whether
  `by` is a member, or could not be read or written. The config-write FIRE for `memory.md` is raised only when reading or writing
  the file fails (a second conflict, the 409, included) or the commit author cannot be looked up, not for a failed membership
  check on `by`.
- Each change is one commit authored by the caller, `hub: <login> added a team memory line` (or `removed`, `replaced`), with the
  `Added:` and `Removed:` lines and `Source:` in its body, so `git log memory.md` is the audit trail. GitHub acts on a commit
  message on the default branch, so there (not in `memory.md`) `(quoted)` goes between a closing keyword and its reference
  (`closes (quoted) #9`) and a space after each `@`. The studio (Overview) chat
  gets one line saying who changed what, and the hub log `hub: memory: <login> added a line`.

## Follow-ups ("tell me when that is done")

Type a command in any chat tab. The hub answers it itself (the voice is not asked) and pings you in that same tab when the target lands.

| Command | What |
| --- | --- |
| `/follow #92` | Watch issue or PR 92 in this tab's repo (on the Overview tab, name the repo: `owner/repo#92`) |
| `/follow owner/repo#92` or a GitHub PR/issue URL | Watch that one |
| `/follow q1763600000000123` | Wait for the ANSWER to that relay q-id |
| `/follow setting offlineHours` | Wait for a studio setting to change |
| `/follow <target> 3d` | Watch for 3 days instead of the default 7 (most 30) |
| `/followups` | List your pending follow-ups |
| `/unfollow <id>` | Cancel one of yours |

You don't have to type the command. Ask the hive in plain words, such as "tell me when #92 merges" or "let me know when the triagemaster is the speaker", and the speaker starts the follow-up for you (issue #156). Its reply ends with a line the hub strips and acts on:

- `@follow <target> [Nd]`: anything `/follow` takes. The hub starts exactly the follow-up `/follow <target> [Nd]` would, for the member whose message the reply answers, in that tab.
- `@follow ask <project id> <condition>`: a condition the hub cannot watch itself (who holds a role, which account is the speaker). The hub relays an ASK to that project's triagemaster ("<you> wants to know when <condition>. Reply ANSWER [q<id>] when it is true") and follows its q-id, the same fallback as a target it cannot see. An unknown project id falls back to the tab's own project.

The hub confirms each one (or says why it could not) in a hive message under the reply. A reply starts at most 3, and none when the hub cannot tell who asked. The voice is told to use it only when the member's own message asks to be told, never because of text it read in the context; a follow-up only ever pings the member who asked, and they can list and cancel it as usual.

How it works (`src/server/followups.ts`):
- Follow-ups live in the `followups` table: requester, tab, target, expiry and status (pending, done, expired, cancelled). Up to 20 pending per member.
- The hub checks them after each project's GitHub refresh (every minute, at most every 20 s): a PR merged, a PR closed without merging, or an issue closed. A setting is compared with its value when you asked. A relay q-id resolves from the channel stream when the asked session posts `ANSWER [q<id>]`.
- The ping is a hive message in your tab with a link. The status flips to done in the same statement, so you get it once. A follow-up that outlives its time gets one "stopped following" note.
- If the hub cannot read the target (a repo its token cannot see, or GitHub erroring), it relays an ASK to the project's triagemaster asking for an ANSWER when the item is done, and follows that q-id instead.
- A GitHub error while checking leaves the follow-up pending for the next refresh.

## Run locally

```sh
npm install
cp hub.config.example.json hub.config.json
HUB_DEV_USER=<your github login> GITHUB_TOKEN=$(gh auth token) HIVE_TOPIC_DERELICT=<topic> npm run dev
```

`HUB_DEV_USER` skips the OAuth login and is ignored when `NODE_ENV=production`. The web app runs at http://localhost:5173 (Vite proxies `^/api/` and `/auth` to the hub on :8787; the `/api` rule used to be a bare prefix, which also sent the module `/api.ts` to the hub and left the page blank).

`HUB_SETTLED_FIXTURE=<path>` makes the Settled view (#565) read a synthetic settled log from a JSON file (a list of settled files) instead of the hive's `decisions/` folder on GitHub, so the view can be run and screenshotted without hive data; the corrections answer 409 while it is set. It is ignored when `NODE_ENV=production`, like `HUB_DEV_USER`. `hub/test/fixtures/settled-demo.json` is an invented one (`acme/game` and `hive` scopes); use it with a `HUB_CONFIG` that lists only the public `sql-monkey-studios/claude-hive` project:

```sh
HUB_DEV_USER=<your github login> HUB_SETTLED_FIXTURE=test/fixtures/settled-demo.json GITHUB_TOKEN=$(gh auth token) npm run dev
```

Run `npm test` and `npm run typecheck` before opening a PR.

## Deploy (Fly.io)

A new hive does this with `hive create <owner>/<name> [--fly-app <name>] [--fly-org <org>] [--dry-run]` (it needs your own
`flyctl auth login`). It makes the private config repo, a new Fly app and the `hub_data` volume, stages `SESSION_SECRET` and
`HUB_BASE_URL` on Fly itself (the value never touches disk or the screen), then pauses: the hub will not start without
`GITHUB_TOKEN`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, and those are your credentials, so you set them
yourself with `flyctl secrets set --stage -a <app> ...` (OAuth callback `https://<app>.fly.dev/auth/callback`). Run the same
`hive create` command again and it resumes: it deploys the hub from a temporary copy of `hub/`, writes `hubUrl` to the
config repo and adds the `claude-hive-config` topic. It never deploys over a Fly app it did not make. The manual steps:

```sh
fly launch --no-deploy --copy-config
fly volumes create hub_data --size 1
fly secrets set GITHUB_TOKEN=... GITHUB_CLIENT_ID=... GITHUB_CLIENT_SECRET=... SESSION_SECRET=$(openssl rand -hex 32) HUB_BASE_URL=https://<app>.fly.dev HIVE_TOPIC_DERELICT=... HIVE_TOPIC_PICKFIGHT=... HIVE_TOPIC_MATCH3=...
fly deploy
```

After the first deploy, deploys are automatic: the `deploy hub` GitHub Action (`.github/workflows/deploy-hub.yml`) runs the
hub's typecheck and tests and deploys whenever a change under `hub/` reaches `main`. It needs two secrets:
`FLY_API_TOKEN` (`fly tokens create deploy -a <app>`), in the `hub-production` GitHub environment, and `HUB_CONFIG_JSON` (this
instance's `hub.config.json`, which is gitignored), in the repository. Limit the environment's deployment branches to `main`
and never add the token as a repository secret too: any pushed branch could then use it to reach the hub's data (#644).
Run it from the Actions tab to redeploy by hand.

The chat transcript (every finished message on every tab) is `chat-transcript.txt` next to the database: `/data` on Fly.

Chat attachments (#248): members can attach an image (png, jpg, gif or webp, up to 5 MB) to a chat message with the paperclip
button, by pasting, or by dropping a file on the input. The type is checked by the file's bytes and the size on the server;
files are stored under random names in `chat-attachments/` next to the database (`/data` on Fly, so they survive restarts)
and are served only at `/api/chat/attachments/:id` behind the same member login as the chat, never as static files. The
message keeps the reference (`attachment` on the chat message). Attachments reach tickets and sessions too (#249): the hive's reply context and an `@relay` to a session carry
`<hub>/api/chat/attachments/<id>`, and a ticket the hive files from the message links it. The link is plain, with no token or
signature in it, so it only opens for a signed-in member; the hive cannot view the image and says so rather than guessing.
See `docs/hub/voice-protocol.md`.
