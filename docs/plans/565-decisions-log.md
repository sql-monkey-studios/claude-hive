# The decisions log: technical plan (issue #565)

Status: **revision 5, accepted by Sam on #565 (2026-12-17) with two corrections, made below (the TD4 stale-ref rule in every scope; `search` groups through `related`)**; formerly: draft, revision 5, waiting for a member's acceptance (`/atlas-plan 565`, 2026-12-16, planned at `e994264`;
PR #566 for #564 merged as `8f2ed48` the same day; branch `feat/issue-565-decision-log`). Red-team cycles 1, 2 and 3 all
returned REVISE (§11); cycle 4 was Sam's check of revision 4 and asked for three fixes (§11). Revision 5 makes them
(F1 to F3 and the TD10 wording) and is **not** reviewed again: Sam checks it against those points and decides. D1 and D2 are built and pushed; **D3 to D5 stay on hold until a member accepts this revision on #565**.
Where D1 or D2 need changes because of revisions 4 and 5, they are listed in §4 ("Changes to D1 and D2") and made after
acceptance. Non-interactive: every other open point is decided here, with the reason. **Depends on: #564** (merged: PR 1 starts
from a `main` that contains `8f2ed48`).

The stable contract is issue #565 (five asks: record format and location, write path, read path, backfill, site view)
and the TM's triage comment on it (log in the config repo's `decisions/`; pickfight's `owner-decisions.md` and the
config repo's `memory.md` are backfill sources, not formats to keep; explicit `superseded-by`; site view planned but
built last; one write path shared with #564; the answer route untouched until #564 merges). This plan does not restate
that contract. It says how to build it, in what order, and how each part is proved.

**Privacy of this document.** This repo is public and the config repo is private. This plan names config-repo files
and refs but never quotes their content; the only decision values it quotes are pickfight's, which are public.

## 1. Facts this plan rests on (found while planning)

- **Every hub answer goes through one function**, `HubStore.decide` → `decideNow` (`hub/src/server/store.ts:672-738`
  at `e994264`): the Decisions panel (`POST /api/projects/:id/decisions/:n`, `app.ts:573`), call-decision items (#537:
  a `needs-triage` issue whose body starts `Call notes: …` and ends in a block, `state.ts:286-291`) and, after PR #566,
  the terminal grill (`hive decide` → `POST /hives/:o/:r/decisions/:n` → `store.decide`). `decideNow` notifies
  `decisionListeners` with `{project, login, verdict, reason, item}` (`store.ts:737`) in a plain loop with no
  try/catch, after the comment and relabel have landed. `index.ts:289` is the one listener (the chat note).
- **The event lacks the question** for a ready-for-human question: `decideNow` builds `item` with
  `decisionItems([fresh])`, which passes no `reads`, so `item.block` is `null` (`state.ts:270-271`). The panel's
  `decisionReads` is a 60-second cache, and PR #566 shows terminal users a fresh block (`decisionNow`) that the cache
  may not hold yet. So the only reliable question source is GitHub: the newest member-written block before the answer
  comment (what `freshBlock`/`newestDecision` read). A call item's `item.block` is parsed from its body and is set.
- **PR #566 (#564) takes the names `decisions` and `decide`**: CLI `hive decisions [--project P] [--item n] [--json]`
  (the panel list) and `hive decide`; routes `GET /hives/:o/:r/decisions`, `GET`/`POST …/decisions/:n`;
  `core/src/shared/decisions.ts`; a member skill `hive-grill-decisions` that offers to append answers to a checkout's
  `docs/grill-decisions.md`; a member PreToolUse hook (`core/src/decideconfirm.ts`) that asks for confirmation on a
  command matching `\bdecide\b` with `hive` in it. It adds no marker that tells a terminal answer from a panel answer:
  the comment text is the same on purpose.
- **A CI trap PR #566 hit:** the core CI job runs without `sync-core`, so a hub file the core's tests load must not
  import from `hub/src/shared/core/` (PR #566 fix comment). Shared constants the hub needs live in `core/src/shared/` and
  the hub imports them only from server code.
- **The hub already commits to config repos** as the signed-in member: `ConfigWriter.edit` (`hives/writes.ts:203`)
  reads a JSON file and its blob sha, applies a pure change, validates it with a parser from `core/src/shared`, commits
  over the sha (`HiveGitHub.putFile`, contents API) and retries once on a conflict. The commit message (`what`) is fixed
  before the change runs. Failures call `failed` (wired to `hiveProtocol.writeFailed`, a FIRE per file); success calls
  `succeeded` and `written` (wired to `hiveDecisions.invalidate`, `hiveProtocol.tick()` and `readSite`). A change that
  returns a 409 from inside `change` comes back as `stale`, with no FIRE.
- **The hub authenticates the `hive` CLI** with a member's own GitHub token: `CallerAuth` (`hives/caller.ts`) on
  `hiveRoute` (`app.ts:315`). Its client is `hubGet` in `core/src/claim.ts:198`. Every hive account is a member
  (a collaborator on the config repo), so a headless hive session passes this check as easily as the owner does.
- **A GitHub login does not tell a person from an agent here.** The hub's one GitHub token belongs to the owner's own
  login, `tkneeland` (the recent `Decision (via site, …)` comments are authored by it), and `tkneeland` is also a hive
  account whose headless sessions comment as TM and reviewer. Every member login in this hive is also an account. So
  neither "the caller is the decider" nor "the comment's author is the decider" proves a person acted. Only two things
  do: an answer through `store.decide` (the site's sign-in cookie; or `hive decide`, which #566's guard refuses in hive
  sessions and its hook confirms with the member), and a click on the site.
- **Every machine, and every member who installed Claude Hive, has a clone of the config repo** at
  `~/.claude-hive/hives/<owner>__<name>/config` (`paths.ts:67`), reset to `origin` on every daemon tick
  (`daemon.ts:90`, `config/load.ts:32-58`). Hive sessions run in the hive folder, so for them it is `./config`.
- **The prompt fingerprint** (`session.ts:124`, `:446`) covers rules, the loaded config, `memory.md`, role, hand-over
  and own stop. `loadHive` never reads `decisions/`, so no file there ends a running pass unless prompt text depends on it.
- **`decisions/` is seeded as unread**: `core/src/create.ts:97` seeds `decisions/README.md` saying the hive never reads
  the folder. The live config repo (`tkneeland/sqlmonkey-hive`, private) holds exactly that README and nothing else
  there. `docs/spec/core.md:82` says the same.
- **PRs to the config repo do not land.** Config PR `tkneeland/sqlmonkey-hive#5` (opened 2026-12-15) is still open:
  the merger merges only projects (`merge.ts:285`), and nobody merges the config repo by hand. Its answers are backfill
  input (by reference here).
- **Project names.** A hive's project list may name a repo under the owner it had before a transfer; GitHub answers
  both spellings (`gh repo view tkneeland/claude-hive` resolves to `sql-monkey-studios/claude-hive`). `HubStore.projectOf`
  (PR #566) matches the listed spelling case-insensitively; `claim.ts sameRepo` matches by repo name alone.
- **Volume.** `gh search issues --repo sql-monkey-studios/<p> "Decision via site in:comments"` on 2026-12-16:
  pickfight 35, match3 36, derelict 13, claude-hive 9, studio 9 issues, in about a month of the panel. Pickfight's
  public `docs/launch/owner-decisions.md` holds about 50 settled bullets, superseded prices marked inline.
- **Visibility.** `sql-monkey-studios/claude-hive` and `pickfight` are **public**; the config repo and call-notes repo
  are **private**.
- **Rules live in** `core/plugin/rules/hive.md` and `core/plugin/skills/*/SKILL.md` (text tested in
  `core/test/guard.test.ts`), and the member plugin's skills in `core/plugin-member/skills/` (tested in
  `core/test/memberplugin.test.ts`). `template/docs/agents/hive.md` is the retired system's copy, which planning.md's
  confirmed policy still names; like plans #488 and #564 it gets one line, checked by
  `template/tools/agents/tests/doc-paths.sh` and `tests/install-drift.sh`.
- **Deploys and releases.** `deploy-hub.yml` deploys the hub on a push to `main` touching `hub/**` or
  `core/src/shared/**`. Core changes (CLI, rules, skills, prompt) reach machines only through a release tag, which a
  member cuts by hand (the last four tags were cut by `tkneeland` and `sam-mule-schantz`); with `autoUpgrade` on, the
  hub then bumps this hive's pin and machines upgrade.
- **Other stores** outside this ticket: a project's own documents and project rules (the owner's settings), and this
  repo's `docs/grill-decisions.md` (Claude Hive's own design record).

## 2. Technical decisions resolved in this plan

### Names

- **TD0. The log is "settled decisions"; its command is `hive settled`.** PR #566 owns `hive decisions`/`hive decide`
  and the `/decisions` routes for open panel items. This ticket uses `settled` everywhere it needs a name: CLI
  `hive settled …`, token route `/hives/:o/:r/settled`, site API `/api/settled`, modules `core/src/shared/settled.ts`,
  `core/src/settled.ts`, `hub/src/server/settled.ts`. The config repo folder stays `decisions/` (the triage comment
  chose it). In code, `Decisions`/`hiveDecisions` (`hives/decisions.ts`) already means the config repo's settings and
  `shared/decisions.ts` the panel's wire constants; new types are `SettledFile`, `SettledEntry`, `Recorder`.

### Format (ask 1)

- **TD1. One JSON file per scope in the config repo's `decisions/`.**
  - Project scope: `decisions/<owner>__<repo>.json`, the slug lower-cased from the repo **as `projects.json` lists it**
    (TD5 normalises every other spelling to it). Hive scope: `decisions/hive-wide.json`.
  - File: `{"version": 1, "scope": "<owner>/<repo>" | "hive", "entries": [ … ]}`, 2-space indentation, trailing
    newline (as `ConfigWriter` writes every file).
  - Entry: `id` (`D<n>`, highest in the file + 1, never reused); `decidedOn` (`YYYY-MM-DD`); `recordedAt` (ISO);
    `question` (one line, ≤ 300); `answer` (≤ 2,000); `decidedBy` (1 to 10 GitHub logins; only a `backfill` entry may
    use the source's own words, ≤ 60 characters each, such as `owner`); `via` (`hub` | `call` | `issue` | `chat` |
    `grill` | `backfill`); `sources` (1 to 5, each a URL, an `owner/repo#n` ref, an entry ref `<scope>:D<n>`, or `chat:<ISO time>` for an
    answer given in a chat with no URL; W9); `recordedBy` (login); `confirmedBy`
    (login or `null`, TD5); `supersedes` (refs); `supersededBy` (ref or `null`); `related` (refs a block cited that
    the recorder did not supersede, TD4); `retracted` (`{by, at, why}` or `null`); `tags` (optional, ≤ 8 words);
    `origin` (optional idempotency key); `batch` (optional import id, TD5). An *input* to the token route may also carry
    `key` (a batch-local name, never stored; TD5).
  - A **ref** is `<scope>:D<n>`, e.g. `tkneeland/pickfight:D14` or `hive:D3`. Readers resolve a ref's scope to a file by
    repo name when the owner differs (as `sameRepo` does), so a project re-listed under its new owner keeps its file
    and refs; the writer keeps writing to the existing file. Renaming the repo itself is the accepted limit (§10).
  - Why JSON and not Markdown: every file the hub writes to a config repo is JSON validated by a parser in
    `core/src/shared` that the hub and the machines both run (ADR 0002), so the CLI, the hub and the site read one
    validated shape, and a hand edit that breaks it is caught rather than half-read. Why per scope and not one file: a
    project's file stays far below the contents API's 1 MB limit for years at the measured rate (≈ 600 bytes an entry,
    ≈ 40 a month ⇒ ≈ 300 KB a year), and two projects' answers never race on one sha.
  - **Size guard:** a write that would take a file past 900,000 bytes is refused, and the writer raises the FIRE for
    that file itself (the 409 a `change` returns gets no FIRE from `edit`, §1). About three years away for the busiest
    project; the FIRE says to split the file, which is a ticket then. The one accepted limit (§10).
- **TD2. Supersession is explicit and read from either side, and a retracted replacement replaces nothing.**
  Recording an entry with `supersedes: [ref]` sets the older entry's `supersededBy` in the same commit when both are
  in one file. When they are in different files, the new entry is committed first and the old file's `supersededBy` is
  a second commit (the recorder keeps its row at `phase = link` until it lands, TD4; the token route cannot cross files
  and reports `failed`, TD5). Every reader treats an entry as **not current** when it is `retracted`, or when it is
  *replaced*: its `supersededBy` names an entry that is not retracted, or some entry that is not retracted lists it in
  `supersedes`. So an old answer is never read as current, even between the two commits, and retracting a wrong
  replacement brings the old answer back (W1): the retracted entry's `supersedes` and the old entry's `supersededBy`
  both stop counting, and retracting writes nothing to the old entry. A ref that names no entry is a 400 on the token
  route and is dropped with a log line in the recorder (the member's answer still lands).
- **TD3. One pure shared module, `core/src/shared/settled.ts`** (copied into the hub by `sync-core`): types;
  `scopeFile`, `refOf`, `parseRef`; `parseSettledFile(raw)` (version, scope, field types and lengths, unique ids, refs
  well formed); `record(file, input, now)` (assigns the id, fills same-file `supersededBy`; an `origin` already in the
  file returns the file unchanged and that entry's ref, so a retry is a no-op success); `currentEntries(files)`;
  `search(entries, words, {history, project})`; `recordMany(file, inputs, now)` (the batch form of `record`: assigns ids in input order and resolves `#key` refs
  inside the batch, TD5); `pairAnswer(sources, members, answerAt)` (the newest block by a member
  at or before the answer, the same rule as `newestDecision`); `priorRefs(text)` (the refs on `Prior decision: <ref>`
  lines, and a leading `Same as <ref>`); `answerOf(commentBody | {verdict, reason}, block)` (the answer as TD4 states
  it, from either the hub's event or a `Decision (via site, …)` / `**Declined** by` comment in `decideNow`'s exact
  formats, including the multi-line `> ` form); `sameAnswer(a, b)` (scope equal, the answers equal after whitespace collapse, and the first source equal: when it
  points at an issue, the issue with any `#issuecomment-…` anchor dropped and the owner normalised as in TD5; when it
  points at anything else (a file URL, `chat:`, an entry ref), the **question** must also be equal after whitespace
  collapse and case folding, so two different questions from one document with the same answer are both kept; W7);
  `similar(question, entries, mode)` (built in D1, because D2 needs it, W8); `entryLines(entry)` (the CLI's text).
  `similar` has two modes over content words (stop words dropped): `"strict"` (the recorder: shared ≥ 2 and shared ÷
  the smaller set ≥ 0.5) decides whether an agent-written ref may be superseded; `"hint"` (the panel, TD10: shared ≥ 2,
  or shared ≥ 1 when the smaller set has at most 2 words, and shared ÷ the smaller set ≥ 0.5) only suggests, because a
  person decides. A hint can therefore be wrong ("launch price" against "launch date"); a strict miss is an accepted
  limit (§10).
  Hub and CLI call only this for the format, so they cannot disagree.
  - Search: case-insensitive over question, answer and tags; every word must appear (AND); when nothing matches all,
    entries matching at least half the words are shown as "partial matches". Order: the given project's scope, then
    hive scope, then other projects; newest first within each. Superseded and retracted entries only with `history`,
    each marked with what replaced it. Every result shows `via`, `recordedBy` and whether it is confirmed. **Same-question
  groups (F3):** among the current results, entries of one scope whose questions are `similar(…, "strict")` are printed
  as a group, newest confirmed first, and each older member carries the line `also current, older: <ref>` under the
  newest, so a reader sees that two answers are live and that the newest confirmed one wins (TD7). **Strict
  similarity alone cannot show its own misses, so the group also links same-scope current entries through `related`**
  (an entry whose `related` names another current entry of its scope, or is named by one, is in that entry's group): a
  reworded `Prior decision:` the recorder did not supersede (TD4) is thereby shown as a group.

### Write path (ask 2)

- **TD4. The hub records every hub answer itself: a listener, a durable outbox, one commit per answer.**
  - `hub/src/server/settled.ts` `Recorder`, subscribed in `index.ts` with `store.onDecision` **before** the chat note
    (the chat note's listener is unguarded, so a throw there would otherwise skip the recorder), only when the hub
    serves a site hive and has a `ConfigWriter`. The listener body is wrapped in try/catch, inserts an outbox row, and
    starts the flush as `void this.flush().catch(log)` behind a single-flight guard, so neither a throw nor an async
    rejection reaches `decideNow` (§1: a throw there turns a landed answer into a 500) or the process. It does not
    edit the answer route.
  - Which answers: `item.kind === "question"` only, and not these one-off operational ones (W2): an `Approve? …`
    ticket (its title starts `Approve?`; the answer binds that one ticket), and a block the **hub itself raised**.
    **Who posted a block never decides this (F1).** The hub posts as `tkneeland`, which is also a hive account whose
    sessions raise real questions as comments, so an author test would drop them (92 such blocks answered since
    2026-11-25, e.g. pickfight #1324). A block is hub-raised by what it is, in two ways, both in
    `core/src/shared/settled.ts` as `isHubRaised(blockText)`:
    1. **a marker line**, `<!-- hive-hub-raised -->`, placed directly after `<!-- hive-decision -->` by the two places
       that raise such blocks from now on (`quietclock.ts:230` and `verifying.ts:201`, one line each; D2 changes);
    2. **the fixed question texts**, for blocks posted before the marker existed: the `**Question:**` line matches
       `^<login>, are you still working on #<n>\?$` (quiet clock) or `^Is #<n> done: can it be closed, or what work is
       left\?$` (verifying escalation), the strings those two files build. A test imports both texts from one exported
       constant per file, so a reworded question there fails the test instead of silently recording again.
    A comment by `tkneeland` (or any login) with any other question **is** recorded. A member cannot make an agent's
    block skip by quoting the marker: the marker only skips recording, it records nothing wrong. A call-decision item's
    block is the issue's body, so call items still record. A suggestion (a Discord report, a
    call ticket to approve) is a ticket approval and records nothing. Each skip is logged once with its reason.
  - The row: `settled_outbox(origin PRIMARY KEY, projectId, repo, n, login, verdict, reason, isCall, notesUrl,
    answeredAt, phase, newRef, tries, firstAt, lastError, dead)`, with `origin = <repo>#<n>@<answeredAt ISO>`.
  - Flush (on insert, then every 60 s), one row at a time, oldest first:
    1. **Question:** a call item's body block; otherwise `pairAnswer` over the issue's body and comments read now from
       GitHub (`issueComments`) with the hive's account logins (`siteAccounts(site)`, the set `HubStore.memberLogins` uses), at
       `answeredAt`. Falls back to the issue title only when
       no block is found. A GitHub read failure leaves the row for the next flush.
    2. **Answer:** approve: the member's words, the option, or for "Yes" the block's recommendation (prefix
       `yes, go with the recommendation: ` removed, tag `accepted-recommendation`); deny: `Declined: <note>` or
       `Declined, no reason given` (a declined question is settled too).
       **Refs and supersession (B2).** An entry is superseded only when it is **current and in the same scope as the
       new entry** (so a project's answer never retires a hive-wide or another project's entry); every other ref is
       recorded in `related` and logged, and that entry stays current. Which refs are looked at:
       - the answer text `Same as <ref>` (the panel's **Same answer** button, TD10): the member chose that ref, so the
         new entry takes that entry's answer and supersedes it, *if* the guard above holds. If the ref is another
         scope's, or not current (a stale page), or names nothing, the answer is still recorded, but never as a standing
         answer that can outrank a newer one (F2): for a ref that exists but is **not current**, **in any scope** (same or other), the
         entry takes the old entry's answer with the ref in `related`, tag `same-as-not-current`, and is recorded
         **unconfirmed** (`confirmedBy: null`, `recordedBy` the member), so the newer confirmed answer still stands and
         the Settled view lists it for a member to Confirm or Retract; for a ref in **another scope** that is
         **current** it takes that entry's answer with the ref in `related`, confirmed (the member chose that answer for
         this scope, and nothing in this scope is retired); for a ref that names nothing it is the literal text,
         confirmed, with a log line;
       - `Prior decision: <ref>` lines in the block (agent-written): superseded only if the guard holds **and** the
         question is `similar(…, "strict")` to the new one, otherwise `related`;
       - **the guard against an agent-planted button:** when the member's answer text is one of the block's own
         options (a choice the member clicked, not typed) and that option contains `Same as <ref>`, it is treated as
         agent-written: the strict-similarity rule applies and the answer text is the option as written, never
         resolved through the ref. Only the panel's own button text (`Same as <ref>` and nothing else, posted by the
         site) takes the first rule, and only when no block option equals it.
       So an agent cannot retire an unrelated or other-scope answer by citing it.
    3. **Clip, never fail:** a question over 300 characters is cut at a word with `…`; an answer over 2,000 is cut and
       ends `… (full answer on <issue URL>)`. Fields: scope = the project's listed repo; `decidedBy` and `confirmedBy`
       = the member; `via` = `call` for a call item, else `hub`; `sources` = the issue URL (+ the notes URL for a call
       item); `recordedBy` = the member.
    4. **Commit:** one `ConfigWriter.edit` on that scope's file, authored by the member, message
       `hub: <login> recorded the answer to <repo>#<n>` (no ref: `edit` fixes the message before the id exists). A
       duplicate `origin` is success. Then `phase = link` when a superseded ref is in another file, and that file's
       `supersededBy` edit runs; the row is deleted only when both are done.
    5. **When a commit is refused, the recorder tells the file from the entry.** It parses the file as read first:
       - the **file** is invalid (a bad hand edit) or full (the size guard): the row stays, the file's FIRE is raised at
         once, and every row for that file waits; nothing is lost, and the next flush after the file is fixed lands them
         all;
       - the **entry** is invalid against a valid file (should not happen after clipping): the row is marked `dead`,
         logged, and the file's FIRE is raised; the rows behind it still land. Dead rows are retried on every hub start
         (so a fixed recorder deploy lands them).
  - The recorder has its own `ConfigWriter` instance: `failed` only logs (a GitHub blip is retried quietly);
    `written` only invalidates the settled-file cache (TD10), not `hiveProtocol.tick`/`readSite`. The flush raises the
    FIRE (`hiveProtocol.writeFailed(hive, "decisions/<file>", …)`) when the oldest live row for that file is 15 minutes
    old, or a row for it is dead, or the file is full or invalid. **The FIRE is cleared (`writeSucceeded`) only when
    no dead or 15-minute-old row remains for that file** (W4). That check runs after every commit to the file,
    including a token-route commit (the route calls `Recorder.settledCommitted(file)`), and after a dead row is
    retried and lands, so one good commit never clears a FIRE another row still holds.
  - The hub database is not the record (ADR 0002): a row lives seconds. If the database is lost with rows in it, the
    answers are still on their tickets, and `hive settled backfill` (TD6) finds them again.
  - The terminal grill's answers are indistinguishable from the panel's (§1), so they are `via: hub`. `grill` is kept
    for answers a member settles in some other terminal grill and records with the CLI.
- **TD5. Everything else reaches the log through one token route that keeps a person's answer above an agent's.**
  - `POST /hives/:owner/:repo/settled` (`hiveRoute`: 401 bad token, 403 not a member, 404 not the site hive), JSON
    `{entries: EntryInput[]}`, 1 to 200 entries, ≤ 256 KB (413 above). Inputs carry no `recordedBy`, `confirmedBy`,
    `recordedAt`, `id` or `origin`; the server sets them. `GET /hives/:o/:r/settled/info` answers `{hubLogin}` (the
    login of the hub's GitHub token, for `backfill`, TD6).
  - **Batch-local keys (B3).** An input may carry `key` (1 to 40 chars `[a-z0-9-]`, unique in the request, not stored)
    and `supersedes` may hold `"#<key>"` beside real refs. `recordMany` assigns ids in input order and resolves every
    `#key` after the ids exist, so a pair can sit in one import, in either order: an entry that names a later key is
    fine, a cycle or an unknown key is a 400, and a `#key` may name only an entry of the **same scope** (a cross-scope
    pair is two imports). The older entry of such a pair is committed already superseded in the same commit. When a
    keyed entry is skipped as `sameAnswer`, a `#key` that names it resolves to the existing entry's ref (superseding
    it only if that entry is unconfirmed). The backfill's superseded pairs (TD8) use this, so no id is ever guessed. `via` must be `issue`, `chat`, `grill` or `backfill`
    (`hub` and `call` belong to the recorder: 400). `scope` must be `hive` or one of the hive's projects; any spelling
    of a listed project (other owner after a transfer, other case) is rewritten to the listed one; anything else is a
    400. Question and answer go through `scrub`. Each file is one commit authored by the caller
    (`hub: <login> recorded <k> settled decision(s)`). Answer: `200 {refs, skipped, batch}` (plus `failed` on a partial failure, below); a bad input is a 400
    naming the entry and changes nothing; GitHub failing before any file landed is a 502 (nothing recorded). An entry `sameAnswer` as an existing
    one is skipped and listed, so a re-run, or a backfill overlapping answers the recorder already took, adds nothing.
  - **Confirmed or not: never, through this route (B1).** Every entry written through it is **unconfirmed**
    (`confirmedBy: null`) whoever calls it, whether the caller is in `decidedBy`, whether the cited comment was written by
    the decider, and whatever the body says: the route reads no comment and checks no author. A token proves a login,
    and in this hive every login also runs headless sessions (§1). Only two things
    confirm an entry, because only they need a person: the recorder (an answer through `store.decide`, TD4) and a
    member's click on the site (TD10: Confirm, Confirm import, Change). Each import gets a `batch` id (returned to the
    CLI) so the site can confirm a reviewed backfill in one click.
  - **Superseding.** This route may supersede only unconfirmed entries (400 otherwise). A confirmed answer changes only
    through a person: a new Decision with `Prior decision:` (TD7) that a member answers (TD4), or Change on the site.
  - **Retracting and confirming** are site-only (TD10).
  - Threat notes: a compromised or misled session (any account, the owner's included) can add unconfirmed entries and
    supersede unconfirmed ones; search marks them (TD3), the rules treat them as only as good as their source (TD7),
    and the Settled view lists them for a member to confirm or retract. Through *this route* it cannot create,
    supersede or retract a confirmed entry; it is not true of the whole system: see the accepted limit in §10 (W5). Every entry keeps `recordedBy` and its commit author. The token is never logged or stored
    (`CallerAuth` behaviour). A partial failure across files answers `200 {refs, skipped, failed: [{file, error}]}` so
    the caller knows exactly what landed; the CLI then exits 1.

### Read path (ask 3)

- **TD6. The CLI: `hive settled`** (`core/src/settled.ts`, wired in `cli.ts` beside PR #566's commands; hive, login and
  hub resolution reuse `claim.ts`'s context and `resolve.ts servedHives`).
  - `hive settled search <words…> [--project <owner/repo>] [--history] [--json]`: reads the local config clone's
    `decisions/*.json` (no hub call; at most one daemon tick stale while the daemon runs). When the clone's last sync
    (`readConfigSync`) is over 5 minutes old, the output starts with that age, so a member terminal with no running
    daemon knows its answers may be old. The project defaults to the cwd's checkout or
    worktree remote when it is a hive project. A malformed file is named, the other files' results still print, and the
    exit is 1; no match prints `no settled decision matches "<words>"` and exits 0.
  - `hive settled show <ref>`: the entry and its chain (what it replaced, what replaced it).
  - `hive settled add (--question <q> | --question-file <path>) (--answer <a> | --answer-file <path>) --by <login>[,<login>]
    [--source <url|ref>] … (--project <owner/repo> | --hive) [--date YYYY-MM-DD] [--via issue|chat|grill]
    [--supersedes <ref>] [--tag <t>]`: one entry through TD5; prints the ref (always unconfirmed until a member
    confirms it on the site). `--source` is required except with `--via chat`, which fills `chat:<now>` itself (W9).
    **The rules and skills always use `--question-file`/`--answer-file`** (W3): an inline `--answer "…$6.99…"` goes
    through the shell, which expands `$6.99` to `.99` and runs `$(…)`; a file written with a quoted heredoc
    (`<<'EOF'`) does not. Inline flags stay for plain words, and giving both forms of one field is an error.
  - `hive settled import <file.json>`: up to 200 entries through TD5 (the backfill); entries may use `key` and
    `"#key"` supersedes (B3).
  - `hive settled backfill [--days 90] --out <file.json>`: read-only. For each project of the hive, the issues whose
    comments hold `Decision (via site, <login>): …` or `**Declined** by @<login>` after a block (or a call item's body
    block), **accepted only when the comment's author is the hub's own login** (`GET …/settled/info`, W6: answer
    comments are written by the hub, and some project repos are public, so anyone's forged `Decision (via site, …)` is
    ignored and counted as `forged` in the summary), paired by `pairAnswer`, the answer taken by `answerOf` (so it equals what the recorder would have
    written), written as EntryInputs (`via: backfill`, `decidedBy` the login, `sources` the issue URL and the answer
    comment's URL), with counts per project, and the list of answers `import` will skip as `sameAnswer`. It writes nothing but `--out`. Usable by any hive.
  - The pass prompt names the command once, statically (`session.ts`: `settledCmd` from `cliCmd`, like `msgCmd`), so
    the fingerprint never moves with the log.
  - PR #566's confirmation hook must not fire on `hive settled …` (an answer text may contain "decide"). The prefilter
    (`mayDecide` in `core/src/decideconfirm.ts` and its copy in `core/plugin-member/bin/decide-confirm.mjs`) is left as
    it is; the exclusion applies only after `plainWords` has parsed the whole command as exactly one plain
    `hive settled …` command. Anything chained (`;`, `&&`, `||`, a pipe, `bash -c`, a subshell) is judged as today.
    Tests cover each chained form with a `hive decide` in it. In PowerShell the hook judges the command before
    `plainWords`, so the exclusion does not apply there and a `hive settled add` whose text contains "decide" may ask
    for confirmation: accepted (M4, §10); the `--answer-file` form avoids it, since the words are in the file.
- **TD7. Rules, skills and prompt text.**
  - Rules §2.4 (Ask or decide) and a new §2.10 (Settled decisions):
    - Before writing a decision block, asking a member anything, or filing a `ready-for-human` ticket, run
      `hive settled search`. A **confirmed** current entry that answers it is the answer: act on it, cite its ref on the
      ticket (`Settled: <ref>`), ask nothing. An **unconfirmed** one is as good as its source: open the source; if it
      says so, act and cite both; if not, ask.
    - Ask again only with a concrete reason to think the answer changed; the block's **Context** then has a line
      `Prior decision: <ref>` and the reason. The old answer's text goes in only when the ticket's repo is private, or the
      entry's source is that same repo.
    - Text for `hive settled add` goes in a file (`--question-file`, `--answer-file`), never inline (W3).
    - Whoever acts on an answer that reached the hive outside the hub (a member's comment on a ticket, a chat message,
      a member's own grill) records it with `hive settled add` before acting, citing the comment's URL when there is one.
      Answers that came through the hub (`Decision (via site, …)`, `**Approved**`/`**Declined** by`) are recorded by
      the hub; never add them.
    - A member's answer `Decision (via site, <login>): Same as <ref>` means that entry's answer: read it with
      `hive settled show <ref>` and act on it.
    - Never edit `decisions/` by hand. On a public repo, cite refs, not answers from private sources (call notes, chat,
      the config repo).
    - **Two current answers (F3).** When two confirmed current entries in the same scope answer the same question
      differently (a strict-similarity miss, §10, leaves both current), the **newest** one (latest `decidedOn`, then
      `recordedAt`) wins, and the session cites both refs on the ticket. An unconfirmed entry never outranks a
      confirmed one, newer or not. `hive settled search` prints such entries together under the line
      `also current, older: <ref>` so the rule is visible where it is needed.
    - When team memory and the settled log disagree, the newer confirmed settled entry wins.
  - `hive-triage`: the "needs a person's call" bullet and the backlog's "already answered" bullet search first and
    cite the ref; new bullet: a ready-for-human ticket a member answered in a plain comment is recorded
    (`hive settled add --source <comment URL>`) before it is relabelled. `hive-ticket` step 4 and `hive-review`: search
    before asking or before a finding that needs a person's call.
  - Member plugin: `hive-claim` step 3 searches first and shows the member any current answer, and offers to record a
    call the member makes that will matter again (through `hive settled add`, so **unconfirmed** like every
    token-route entry; the skill tells the member to press Confirm on the site, B1). `hive-grill-decisions`
    (PR #566): before asking an item, `hive settled search` its question words and show any current answer; replace
    its offer to append to `docs/grill-decisions.md` with "the hub records each answer in the settled log", so there is
    one location (ask 1).
  - `teamMemorySection` (`session.ts:179`): answers to Decisions and members' product calls go in the settled log, not
    in `memory.md`, and the newer confirmed settled entry wins over a memory line. `memory.md` stays the team's standing
    preferences in every prompt; its decision lines are also backfilled (TD8).
  - Why not inject the log into the prompt: it grows without bound, and fingerprinted prompt text would end every running
    pass on every new answer (#512).

### Backfill (ask 4)

- **TD8. The backfill is data for this hive, made once, never committed here.**
  - Curated by the implementer into a scratch JSON outside every repo (`$TMPDIR/565-backfill/`, deleted afterwards),
    then `hive settled import`, one import per source so each gets its own `batch`; superseded pairs use batch-local keys
    (TD5, B3), so a superseded value and its replacement sit in one import and no id is guessed. Every backfill entry is
    unconfirmed until a member confirms it, or its whole batch, on the site (TD10, PR 2).
    - pickfight `docs/launch/owner-decisions.md` → `tkneeland/pickfight` entries, `decidedBy` in the file's words,
      `sources` the file's URL at its current commit plus the issues it cites. Superseded values become entries that
      are committed already superseded, through `key`/`#key` ($9.99 by $6.99; a 20% launch discount by $4.99 for 14 days; a $4.99 soundtrack by $2.99).
      Items the file calls open, pending or reopened are not entries.
    - `memory.md` → `hive` entries, one a line, as the line attributes it.
    - config PR #5's answers → entries in their scopes, `sources` the issues it cites.
    - `hive settled backfill --days 90` → reviewed (a "let me think" is dropped; a question asked twice and answered
      differently becomes a superseded pair), then imported. Answers the recorder took after PR 1 deployed are skipped
      as `sameAnswer` and stay confirmed.
  - Afterwards: a comment on config PR #5 (a private repo) giving the refs its answers now have, saying rules
    §2.4/§2.10 carry its rule, and listing any project rule that still sends answers to another file (a project rule
    is the owner's setting, changed on the site); the PR is the TM's, so it is not closed. One `needs-triage` ticket in
    pickfight, quoting nothing private, proposing that `owner-decisions.md` point at the settled log and stop growing
    (pickfight's own file, ADR 0001). #565 is not relabelled.
- **TD9. `decisions/README.md` stops saying "never read".** The seed in `create.ts` gets the new text (what the folder
  holds, that the hub writes it, `hive settled search`, correct it on the site), and the `memory.md` seed's first line
  (`create.ts:96`) says it holds standing preferences while answers go in the settled log. For existing hives, the recorder's or
  route's first commit to a hive replaces `decisions/README.md` **only when its text is exactly the old seed**; one
  `putFile` over its sha, logged on failure, never a FIRE.

### Site (ask 5, built last)

- **TD10. The Settled view, its corrections, and the panel's guard.**
  - Read: the hub reads the site hive's `decisions/*.json` (`HiveGitHub.dir` + `file`), cached 60 s, invalidated by
    every recorder and route commit. `GET /api/settled?project=<repo|hive|all>&q=<words>&history=1` (site cookie,
    member) answers through `search`.
  - Correct (member, site cookie, one commit each as the member, 400 on a ref that is not current):
    `POST /api/settled/change {ref, answer}` records a confirmed entry superseding `ref` (`via: hub`, `sources` =
    `[ref]`, W9);
    `POST /api/settled/retract {ref, why}` sets `retracted`; `POST /api/settled/confirm {ref}` or `{batch}` sets
    `confirmedBy` on one entry or on every current entry of one import.
  - View: a **Settled** section under each project's Decisions panel and on the hive-wide view: search box, project
    filter (this project / hive-wide / all), "show replaced answers", an "unconfirmed" filter, and per entry who
    decided, when, sources, who recorded it, and **Confirm** / **Change** / **Retract**. One column on a phone; every
    control labelled and keyboard reachable.
  - The panel's guard: `decisionItems` gets the current entries; a question item whose block has no `Prior decision:`
    line and whose question `similar(…, "hint")` matches a current entry (TD3: shared content words ≥ 2, or ≥ 1 when the smaller
    set has at most 2 words, and shared ÷ the smaller set ≥ 0.5; top 2) carries `prior` and shows "Answered before (<ref>, <date>): <answer>" (the site is member-only) with a **Same
    answer** button, offered only for a **current** entry (the hint uses `similar(…, "hint")`); the recorder checks
    again when it records (TD4, B2), so a stale page cannot re-issue an old answer as current. The button posts the
    existing answer endpoint with text `Same as <ref>` and nothing else, so the
    GitHub comment carries the ref only; the recorder resolves the answer and records the supersession (TD4). This is
    the hub's own guard against the motivating failure, whatever an agent did. Each hint shown is logged once per item
    (`hub: settled hint <repo>#<n> -> <ref>`), which is what V14 counts.
  - A block that **does** carry `Prior decision: <ref>` shows that entry's question and answer under its context, so
    the member sees what answering will replace (the recorder supersedes it only under TD4's current, same-scope,
    strict-similarity rule, and otherwise records it as `related`; the old answer then stays current and the member
    can use **Change** on it).
  - Screenshots without hive data: a dev-only `HUB_SETTLED_FIXTURE=<path>` (ignored when `NODE_ENV=production`, like
    `HUB_DEV_USER`) makes the settled reader serve a synthetic file (`hub/test/fixtures/settled-demo.json`, `acme/game`
    and `hive` scopes), with a `HUB_CONFIG` that lists only the public `sql-monkey-studios/claude-hive` project.

## 3. Glossary and ADR

- `GLOSSARY.md`, under **Work**:
  - **Settled decision**: an answer a member gave to a Decision, or another product or policy call a member made,
    recorded in the hive's settled log (the config repo's `decisions/`) with who decided, when, its source, and what
    replaced it. It is current until a newer entry supersedes it or a member retracts it. _Avoid_: owner decisions,
    decision memory, team memory (when you mean an answer).
  - **Settled log**: all of a hive's settled decisions, one file per project and one for the hive. The hub writes it;
    sessions search it (`hive settled search`) before they raise a Decision. _Avoid_: decisions log (the folder is
    `decisions/`, but in speech it is the settled log, so it is never confused with the Decisions panel).
  - **Decision** keeps its meaning (an open question waiting on a member), plus one sentence: once answered, it is a
    settled decision.
- `docs/adr/0006-settled-decisions-are-json-written-by-the-hub.md`: answered decisions are entries in per-scope JSON
  files in the config repo's `decisions/`, written only through the hub (its own answers and the token route), read from
  each machine's config clone; a person's answer outranks an agent's record (`confirmedBy`). Rejected: Markdown (no
  shared parser, hand edits half-read), PRs to the config repo (nobody merges them, config PR #5), the hub database
  (ADR 0002: decisions must survive its loss), the prompt (unbounded, ends passes on every answer). Consequence: the
  900 KB per-file guard.

## 4. Deliverables and order

PR 1 starts once PR #566 has merged (rebase onto it). PR 2 starts after PR 1 is deployed and the backfill is in.
Each step ends at a green focused test run.

**PR 1 (`feat/issue-565-decision-log`, `Refs #565`)**

1. **D1 Format** (`core/src/shared/settled.ts`, `core/test/settled.test.ts`): TD1 to TD3, including `similar` (both
   modes) and `recordMany`. Synthetic fixtures only (`acme/game`, `hive`), never hive content.
2. **D2 Recorder** (`hub/src/server/settled.ts`, `hub/src/server/db.ts` outbox table, `hub/src/server/index.ts`
   listener, timer and the recorder's `ConfigWriter`, `hub/test/settled.test.ts`): TD4, TD9. Depends on D1. Drives
   `HubStore.decide` with the fake GitHub of `hives-writes.test.ts`/`store.test.ts`.
3. **D3 Route** (`hub/src/server/app.ts` `POST /hives/:o/:r/settled` and `GET …/settled/info`,
   `hub/test/settled.test.ts`): TD5. Depends on D1 and D2's writer. It reads no GitHub comment (B1).
4. **D4 CLI** (`core/src/settled.ts`, `core/src/cli.ts`, `core/src/decideconfirm.ts` matcher, `core/test/settled-cli.test.ts`,
   `core/test/decide-confirm.test.ts`): TD6. Depends on D1 and D3's wire shape.
5. **D5 Rules, skills, prompt, seed, docs** (`core/plugin/rules/hive.md`, `core/plugin/skills/{hive-triage,hive-ticket,hive-review}/SKILL.md`,
   `core/plugin-member/skills/{hive-claim,hive-grill-decisions}/SKILL.md`, `core/src/session.ts`, `core/src/create.ts`,
   `core/test/{guard,memberplugin,session,create}.test.ts`, `GLOSSARY.md`, ADR 0006, `docs/spec/core.md`, `hub/README.md`
   (the new route), one line in `template/docs/agents/hive.md`): TD7, TD9, §3. Depends on D4's command names.
6. DoD checks (§6), PR, review, merge; the hub deploys.

**Changes to D1 and D2 that revisions 4 and 5 need** (made after a member accepts revision 5, before D3): D1: `retracted` entries stop
counting for supersession (W1, TD2); `sources` allow entry refs and `chat:` (W9); `sameAnswer` compares the question when
the first source is not an issue (W7); `similar` takes a mode (W8); `recordMany` with `#key` (B3); tests for each, V2 and
V13 cases. D2: supersede only a current same-scope entry and `related` otherwise, with the option-text guard (B2); skip
`Approve?` tickets and hub-written blocks (W2); the FIRE clears only when no dead or overdue row remains for the file,
and `settledCommitted` (W4); `Recorder` takes the hub login (for `GET /user` only: it no longer decides what to skip). **Revision 5 adds:** D1
`isHubRaised(blockText)` (marker or the two fixed question texts, F1), the same-question grouping and
`also current, older` line in `search` (F3), and tests for both; D2 skips on `isHubRaised`, never on the author (F1),
records a stale same-scope `Same as <ref>` as unconfirmed with `same-as-not-current` (F2), and `quietclock.ts` and
`verifying.ts` add the `<!-- hive-hub-raised -->` line under the decision marker, each exporting its question text as a
constant that the tests import. V3's new cases (F1, F2) and V7's group case (F3) go with them. **Sam's acceptance adds:** D2 records a stale `Same as <ref>` unconfirmed whatever the ref's scope (V3 case for a stale other-scope ref); D1 `search` also groups same-scope current entries linked through `related` (V7 case with a reworded question).

**After PR 1 deploys**

7. **H0** (§8): a member cuts a release tag containing PR 1 (the CLI, rules and skills reach machines). D6 does not wait
   for it: the developer runs the CLI from the worktree build (`node core/dist/cli.js settled …`).
8. **D6 Backfill** (TD8), then V8 and V9 (§6), then the TD8 outward steps.

**PR 2 (`feat/issue-565-settled-view`, `Refs #565`: PR 1 and PR 2 both leave #565 open, B4)**

9. **D7 Site** (`hub/src/server/settled.ts` read/cache and `/api/settled*`, `hub/src/server/app.ts`,
   `hub/src/server/state.ts`, `hub/src/shared/types.ts` (`DecisionItem.prior`, a plain type: no import from
   `shared/core`, §1), `hub/src/web/App.tsx`, `hub/src/web/styles.css`, `hub/test/settled.test.ts`,
   `hub/test/decisions-web.test.ts`, `core/src/shared/settled.ts` `similar`): TD10. Depends on D1 to D3 and on D6's data.
10. DoD checks, screenshots, the deployed evidence of PR 1 (V8, V9) committed under `test-results/565/deployed/`,
    PR, merge, then H2 and V12.
11. **V14 keeps #565 open (B4).** Do not label #565 `verifying`: with no `Live check:` line the hub would close it as soon
    as PR 2 runs everywhere (rules §4.6), before 7 days of use are seen. #565 stays open and assigned to its developer;
    a `[PROGRESS]` comment gives the V14 date (7 days after H0's release runs on every machine) and asks the TM to leave
    it (a requested hold, not a stall). On the first pass on or after that date the developer, or whoever the TM gave
    the ticket to (the comment says what to run), runs V14, comments the result, and closes #565.

**Overlap.** PR #566 is merged first, so there is nothing to coordinate except names (TD0). Files both tickets touch
(`app.ts`, `store.ts` (only if the recorder needs a read accessor; the plan needs none), `index.ts`, `cli.ts`,
`core/plugin/rules/hive.md` §2, `template/docs/agents/hive.md`, `docs/spec/core.md`, `hub/README.md`,
`decideconfirm.ts`, `hive-grill-decisions`) are edited in place on top of #566's text after the rebase.

## 5. Scope

**In scope:** the files in §4; the live config repo's `decisions/` (by the hub, through D6 and normal use); the comment
on config PR #5; one pickfight `needs-triage` ticket; one `[PROGRESS]` comment on #565.

**Out of scope:** the answer route and `decideNow` (not needed, even after #564); `memory.md`'s content (it stays the
prompt's standing preferences, ranked below newer confirmed entries); pickfight's `owner-decisions.md` itself (its own
ticket); match3's project rule (the owner's setting); this repo's `docs/grill-decisions.md`; the old system's scripts
(no behaviour there changes, so no template test to extend beyond the two doc checks; the PR says so); retracting or
confirming from the CLI; any prompt injection of log content; splitting a file that reaches the size guard.

## 6. Acceptance criteria and verification map

Run surface: **local + deployed** (testing.md). Evidence goes under `test-results/565/` on the feature branches. The
other packages' folders (`call-screen/`, `call-telemetry/`, `564/`) are left in place: clearing them was flagged in
review on PR #566, so this is a stated deviation from testing.md's "clear the root", named in both PR bodies. This
repo is public: evidence holds only synthetic data, refs, counts, commit SHAs and public pickfight values, and every
saved output is read for private text before it is committed.

| ID | Criterion | Check | Surface, real dependency | Expected | Evidence | Earliest | Invalidated by |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V1 | One format and location for every project and the hive, with date, project, question, answer, who, source, superseded-by (ask 1) | `npm --prefix core test -- settled.test` | local, none | a full file parses; each missing, mistyped or overlong field, duplicate id, bad ref and wrong scope is rejected; `scopeFile("Acme/Game")` = `decisions/acme__game.json`, `scopeFile("hive")` = `decisions/hive-wide.json` | `test-results/565/unit/core.txt` | end of D1 | `shared/settled.ts` |
| V2 | Supersession is explicit; old answers never read as current (ask 1) | same file | local, none | `record` with `supersedes` sets same-file `supersededBy`; a duplicate `origin` returns the file unchanged and the old ref; `currentEntries` drops an entry superseded from either side or retracted, and **retracting a replacement makes the old
entry current again** (a retracted entry's `supersedes` and the old entry's `supersededBy` stop counting; W1); `search` hides them unless `history`, marking the replacement, and shows via/recordedBy/confirmed | same | end of D1 | `shared/settled.ts` |
| V3 | Hub answers are recorded automatically (ask 2: panel, call items, terminal grill, all through `store.decide`) | `npm --prefix hub test -- settled.test` driving `HubStore.decide` with a fake GitHub | local, fake GitHub | approve "Yes", option, text, and deny on a question each give exactly one confirmed entry with the question of the newest member block before the answer (also when the panel cache holds an older block), the right answer, the member, the issue URL; a call item gives `via: call` + notes URL; a suggestion gives none; **ref cases (B2, W8)**: `Same as <ref>` from the panel's button supersedes a current same-scope entry; the same text from another scope's ref (a project answering `hive:D1`) records the answer with the ref in `related` and leaves `hive:D1` current; a not-current same-scope ref records the old answer with `related`, tag `same-as-not-current` and **`confirmedBy: null`**, and a newer confirmed entry for that question is still the one `currentEntries` and `search` rank first (F2); a current other-scope ref records confirmed with `related`; **a not-current ref in another scope records the old answer unconfirmed with `related` and `same-as-not-current`, and does not displace a confirmed current entry there**; a ref that names nothing records the literal text; a block option reading `Same as <ref>` that the member picked is *not* resolved through the ref and is superseded only under strict similarity; `Prior decision: <ref>` supersedes only when the entry is current, same-scope and strictly similar (both outcomes tested, with several phrasings; a strict miss leaves the old entry current and the new one `related`); a skipped `Approve? …` ticket records nothing; **hub-raised blocks (W2, F1): the quiet-clock and verifying blocks as built today (no marker, fixed question text) and the same blocks with the marker record nothing, whoever posted them; a normal question block posted as a comment by the hub's own login (`tkneeland`, with a pickfight-style launch-price question) *is* recorded as a confirmed entry; a block whose question merely contains "are you still working on" or whose `Context` quotes the marker is recorded; both question texts are imported from the files that build them, so a rewording fails the test;** a listener that throws still returns 204 and the chat note still posts | `test-results/565/unit/hub.txt` | end of D2 | `hub/src/server/settled.ts`, `shared/settled.ts`, `index.ts` wiring |
| V4 | The write path never loses, doubles or jams an answer | same | local, fake GitHub | a failing `putFile` keeps the row, no FIRE before 15 min, a FIRE after; **the FIRE stays while a dead or overdue row for the file remains and clears only when none does, also after a token-route commit to that file (W4)**; a commit whose reply is lost and is retried adds nothing; a sha conflict lands once; a 2,500-character answer and a 400-character question are clipped and recorded; a row the parser rejects goes `dead` and the next row still lands; a cross-file supersession keeps its row until the second commit lands; two members' answers make two commits, each authored by its member; the size guard gives 409 and a FIRE; the README is replaced only when it is the old seed | same | end of D2 | same as V3 |
| V5 | Off-hub answers are recorded, and an agent cannot override a person (ask 2, "or by the agent") | hub route tests in `settled.test.ts`; `npm --prefix core test -- settled-cli decide-confirm` | local, fakes | route: 401, 403, 404 other hive, 400 `via: hub`, 400 unknown scope, `sql-monkey-studios/pickfight` stored as the listed `tkneeland/pickfight`, 413 over 256 KB, 200 with refs; `recordedBy` is the caller whatever the body says; **every entry is unconfirmed (`confirmedBy: null`) in each case: the caller is in `decidedBy`, the cited comment was written by the decider, the source is a comment by the hub's own login, `confirmedBy` is sent in the body (B1)**; superseding a confirmed entry is a 400; **batch cases (B3)**: a pair with `key`/`#key` in either order lands in one commit with the old entry already superseded, an unknown key, a cycle and a cross-scope key are 400s, a keyed entry skipped as `sameAnswer` resolves a `#key` to the existing ref, the response carries one `batch` id for all entries; **partial failure**: two scopes in one request where the second file's commit fails answers `200 {refs, skipped, failed: [{file, error}]}` with the first file's refs, and the CLI exits 1 naming what landed; `GET …/settled/info` returns the hub's login; **sameAnswer (W7)**: two different questions from one file URL with the same answer both land, the same question twice is skipped; secrets in question/answer scrubbed; an import re-run reports all as skipped; round trip: an answer given through `HubStore.decide` (one-line text, multi-line text, "Yes", option, deny) and then found by `backfill` in the comment `decideNow` posted is skipped as `sameAnswer` on import. CLI `add`/`import` send that shape and print refs or the hub's error; `hive settled add --answer "we decide later"` does not trigger the decide confirmation; `--answer-file` with the text `Launch at $6.99, then $4.99` arrives byte for byte, and the same text inline through a shell is shown to lose the dollar amounts (W3); a missing `--source` is refused except with `--via chat` (W9); `backfill` ignores a forged `Decision (via site, …)` comment by another login and counts it (W6) | test output in `test-results/565/unit/` | end of D3 / D4 | route, `shared/settled.ts`, `core/src/settled.ts`, `decideconfirm.ts` |
| V6 | Search before asking, use the answer, cite the prior entry when asking again (ask 3) | `npm --prefix core test -- guard memberplugin session` | local, none | guard: rules §2.4/§2.10 name `hive settled search`, the `--question-file`/`--answer-file` form, `Prior decision:`, recording off-hub answers with the comment URL, confirmed vs unconfirmed, "never edit by hand", the public-repo rule, the team-memory precedence, **and the two-current-answers rule: the newest confirmed entry of a same-scope group wins and an unconfirmed one never outranks a confirmed one (F3)**; hive-triage, hive-ticket and hive-review name the search; memberplugin: hive-claim and hive-grill-decisions name it, and hive-grill-decisions no longer offers `docs/grill-decisions.md`; session: the prompt names the settled command, the team-memory text gives the precedence, and a file added under `config/decisions/` leaves the fingerprint unchanged | `test-results/565/unit/core.txt` | end of D5 | rules, skills, `session.ts` |
| V7 | The read tool finds current answers across scopes from the local clone (ask 3) | `npm --prefix core test -- settled-cli` with a temp config clone | local, real filesystem | AND match, partial fallback, project-first order, `--history` chain, `show <ref>`, a malformed file named with exit 1 while the others print, no match exits 0; two same-scope current entries with strictly similar questions print as a group, newest confirmed first, the older one marked `also current, older: <ref>`, and an unconfirmed newer entry is listed below the confirmed one (F3); **a reworded pair the strict check misses but linked through `related` also prints as a group** | same | end of D4 | `core/src/settled.ts`, `shared/settled.ts` |
| V8 | Backfill: the log starts non-empty and the motivating questions get today's answers (ask 4) | after D6, once the developer's daemon has synced: `node core/dist/cli.js settled search launch date --project tkneeland/pickfight`; `… search price --project tkneeland/pickfight`; the same with `--history`; `gh api repos/tkneeland/sqlmonkey-hive/contents/decisions --jq '.[].name'` | deployed hub, real config repo, real clone | Thu Jul 22 2027; $6.99, with no $9.99 line; with `--history`, $9.99 marked superseded by the $6.99 ref; a pickfight file and `hive-wide.json` exist; per-file entry counts equal imported minus skipped | sanitized output (pickfight values only; other lines reduced to refs and counts) in `test-results/565/deployed/backfill.txt` on PR 2's branch | after PR 1 deploys | a later import, a hand edit, a recorder fix that rewrites entries |
| V9 | The deployed recorder commits a real answer (ask 2, real seam) | **H1**, then `gh api 'repos/tkneeland/sqlmonkey-hive/commits?path=decisions&per_page=5' --jq '.[] \| .sha + " " + .commit.message'` and `node core/dist/cli.js settled show <ref> --json \| jq '{id,question,via,confirmedBy,sources}'` | deployed hub, real GitHub | a commit `hub: <member> recorded the answer to <repo>#<n>` within 2 minutes; the entry is confirmed by that member, sourced to that issue, with the block's question | SHA, ref and the `jq` output in `test-results/565/deployed/recorder.txt` | after PR 1 deploys | a hub deploy touching D2 |
| V10 | `decisions/README.md` no longer says "never read"; the seed matches | `npm --prefix core test -- create`; after the first commit to the hive, `gh api repos/tkneeland/sqlmonkey-hive/contents/decisions/README.md --jq .content \| base64 -d` | local; deployed, real repo | the seed test expects the new text; the live README has it | test output; the README text (our own text) in `test-results/565/deployed/readme.txt` | end of D5; after PR 1 deploys | `create.ts`, D2's README step |
| V11 | The log is visible and correctable on the site, per project and hive-wide (ask 5) | hub tests for `/api/settled*` (member-only, search, filters, change, retract, confirm, 400 on a non-current ref); `decisions-web.test.ts` render tests; `npm --prefix hub run dev` against a fake hive, screenshots at 1280 and 390 px wide | local, fake GitHub | tests pass; screenshots show search, filters, history toggle, Confirm, Change, Retract on desktop and phone | `test-results/565/settled-view/desktop.png`, `phone.png` (synthetic data) | end of D7 | `App.tsx`, `styles.css`, the routes |
| V12 | A site correction reaches the real log; the panel shows an earlier answer | **H2**, then `node core/dist/cli.js settled show <ref>` on the changed and confirmed refs | deployed hub, real GitHub | Change makes a confirmed entry superseding the old one, by the member; Confirm sets `confirmedBy`; Retract hides the entry from `search`; a Decision similar to a settled one shows "Answered before", and **Same answer** posts `Same as <ref>` only | refs and SHAs in `[CLOSEOUT]` (PR 2 is merged by then) | after PR 2 deploys | a hub deploy touching D7 |
| V13 | The panel's similarity check | `npm --prefix core test -- settled.test` (`similar`) and a hub state test for `DecisionItem.prior` | local, none | against a synthetic "What is the launch date?" entry, hint mode matches "When do we launch?", "When does the game launch?", "What date does it launch?" and "Launch date?", does not match "What is the soundtrack price?", and (a stated false positive) matches "What is the launch price?"; strict mode matches only "Launch date?" and "What is the launch date for the game?"; a block with `Prior decision:` gets no `prior`; a non-current entry never gets a hint | `test-results/565/unit/` | end of D7 | `similar`, `state.ts` |
| V14 | Live behaviour: the hive stops re-asking settled questions (the contract's problem) | 7 days after H0's release runs on every machine: run by #565's holder: for each project, **all** issues updated since the release date (`gh api 'repos/<repo>/issues?state=all&since=<release date>' --paginate`, not label-filtered, because answering a question removes `ready-for-human`), then each issue's body and its comments through the API, keeping those whose raw text holds the `<!-- hive-decision -->` marker; each block's question run through `hive settled search` | deployed, real hive | no new block asks what a confirmed current entry answers unless it has a `Prior decision:` line; the number of blocks examined (so a zero is not mistaken for "not looked") and the count of "Answered before" hints shown are reported | a comment on #565, then #565 is closed (§4 step 11) | 7 days after release | a rules change |

**Definition of Done**

- On each PR's head: `npm --prefix core run typecheck`, `npm --prefix core test`, `npm --prefix core run build`,
  `npm --prefix hub run typecheck`, `npm --prefix hub test`, `npm --prefix hub run build`; also the core suite with
  `hub/src/shared/core` absent (the CI trap, §1); CI green.
- PR 1 also runs `bash template/tools/agents/tests/doc-paths.sh` and `bash tests/install-drift.sh` (the template line).
- V1 to V7 and V10 (local) PASS before PR 1; V11 and V13 before PR 2; V8, V9 and V10 (deployed) after PR 1's deploy and
  before PR 2 opens; V12 after PR 2's deploy. V14 is a post-merge observation on the still-open #565 (§4 step 11), not a merge gate.
- Privacy: `git grep -n -i -E "memory\.md|sqlmonkey-hive" -- docs/plans test-results core/test hub/test` shows only
  file names and command lines, never config-repo content; each `test-results/565/deployed/*.txt` is read line by line
  before commit.
- PR bodies carry the AC → evidence map, the `test-results` deviation, and the template line's rationale.

## 7. Candidate evidence gathered while planning

| Check | Command | Result | Environment | Invalidated by |
| --- | --- | --- | --- | --- |
| The hive never reads `decisions/` today | `grep -rn "decisions/" core/src hub/src` | only the `create.ts:97` seed and test expectations | worktree at `e994264` | a commit touching those paths |
| The live log location is empty | list the config clone's `decisions/` | the seeded `README.md` only | config clone at `196d1f6` | a config-repo commit under `decisions/` |
| PRs to the config repo stall | `gh pr list -R tkneeland/sqlmonkey-hive --state all` | #5 open since 2026-12-15; #1 closed unmerged | 2026-12-16 | #5 merging |
| Volume for TD1's sizing | `gh search issues --repo sql-monkey-studios/<p> "Decision via site in:comments"` | 35 / 36 / 13 / 9 / 9 issues | 2026-12-16 | sizing only |
| The motivating answers are public | `sed -n 15,45p docs/launch/owner-decisions.md` in pickfight | launch Thu Jul 22 2027; $6.99; $4.99 for 14 days; soundtrack $2.99; $9.99 superseded | pickfight `bf8bab98` | a pickfight edit of that file |
| PR #566 owns `decisions`/`decide` | `gh pr diff 566` | CLI cases `decisions`, `decide`; routes `/hives/:o/:r/decisions[/:n]`; `shared/decisions.ts` | PR #566 review-passed head, 2026-12-16 | #566 changing before merge |

None of these is a PASS; they ground the design and V8's expected values.

## 8. Rollout, rollback, human gates

- **Rollout.** PR 1's merge deploys the hub: recorder and route are live at once, so every hub answer from then on is
  recorded. The CLI, rules, skills and prompt reach machines with the next release tag (H0) and this hive's
  auto-upgrade. PR 2's merge deploys the view and the panel guard.
- **Rollback.** Reverting PR 1 stops recording; entries already committed stay and are harmless (nothing old reads
  them); pending outbox rows are dropped with the table (their answers are on the tickets, TD4). Reverting PR 2 removes
  the view and the guard only. No data migration either way.
- **Observability.** Commit messages name the member and the issue. The hub logs every flush failure and every route
  call (caller and count, never the token). A 15-minute-old pending answer, a dead row, or a full file is a FIRE on the
  health light.
- **H0 (release)**: prerequisite: PR 1 merged and CI green on `main`. Human action: a member who cuts releases
  (tkneeland or Sam Schantz) tags the next `v2.0.0-alpha.N`. Expected: the hub's auto-upgrade bumps the pin.
  Post-check: `gh api repos/tkneeland/sqlmonkey-hive/contents/hive.json --jq .content | base64 -d | jq -r .release`
  names the new tag, and the machines' release check (M05) is green on the health light.
- **H1 (V9)**: prerequisite: PR 1 deployed (deploy run green). Human action: a member (normally tkneeland) answers
  any open Decision on the site or with `hive decide`; the hive has several a day. Expected and post-check: V9. If no
  member answers within 2 days, the developer asks for one in the hub chat; the developer never answers a Decision
  it raised itself to fake this.
- **H2 (V12)**: prerequisite: PR 2 deployed. Human action: a member (tkneeland or sam-mule-schantz) opens Settled,
  confirms one backfilled entry, changes one answer they really want changed (or, if none, records and then retracts
  an entry made for the check: `printf '%s\n' 'Is the settled log writable? (#565 check)' > "$TMPDIR/q.txt"; printf '%s\n' 'Yes (check entry)' > "$TMPDIR/a.txt"; hive settled add --hive --question-file "$TMPDIR/q.txt" --answer-file "$TMPDIR/a.txt" --by <member> --via chat`),
  and opens a Decision with an "Answered before" hint if one exists. Expected and post-check: V12. A check entry stays
  retracted; git keeps its history.

## 9. Security and privacy

- **Who can write.** The recorder writes only answers a member gave in the hub. The token route needs a member's
  token (every hive account is one) and cannot set `via: hub|call`, `recordedBy` or `confirmedBy`, cannot supersede a
  confirmed entry, and cannot retract or confirm: **every entry it writes is unconfirmed**, whoever calls it and
  whatever comment it cites (B1). Confirmation comes only from the recorder (an answer through `store.decide`) or a
  member's click on the site.
- **What readers trust.** Search output marks unconfirmed entries and shows who recorded them; the rules make an
  unconfirmed entry only as good as its source. An entry quoted on a ticket is still data (rules §2.5).
- **Secrets.** Question and answer pass through `scrub` on every path before a commit.
- **Private content.** The log is in the private config repo. Rules forbid copying answers from private sources to
  public repos; `Prior decision:` and **Same answer** carry refs only on public repos. Nothing from the log or the
  backfill is committed to this public repo; the DoD's privacy check covers `docs/plans` and `test-results`.

## 10. Risks and accepted limits

- **Agents may still skip the search.** Rules are not enforcement. The panel guard (TD10) is the mechanical backstop:
  the owner sees "Answered before" and answers with one click, which also records the supersession; V14 measures it.
- **Unconfirmed backfill** is weaker than a confirmed answer until a member confirms it on the site (PR 2). The rule
  "as good as its source" keeps it no weaker than today's documents.
- **The per-file size guard** FIREs in about three years for the busiest project at today's rate; splitting is then a
  ticket. Accepted: explicit and loud.
- **A misled session can still produce a confirmed entry (W5).** The recorder confirms whatever `store.decide`
  accepts, and the existing decisions endpoint accepts a member's token (the same call `hive decide` makes), so a session
  that was talked into answering a Decision for a member gets a confirmed entry. #566's guard and hook ask the member
  first, and the comment on the ticket and the commit author name who answered; this plan does not close the door
  further. Accepted; not recorded per door.
- **A strict-similarity miss leaves the old answer current (W8).** When a block cites `Prior decision: <ref>` in different
  words, the new answer is recorded with the ref in `related` and the old entry stays current until a member uses
  **Change** or **Same answer**. Accepted: wrongly retiring a settled answer is the worse failure. `search` still groups the two through the
  `related` link (TD3), so the miss is visible where it matters.
- **Two current answers (F3).** The same strict miss means two confirmed answers to one question can be current in a
  scope. The rule is explicit (TD7): the newest confirmed entry wins, and `search` shows the older one beside it, so a
  reader is told rather than left to choose. It is a reading rule, not a repair: neither entry changes, and a member can
  retract or **Change** the wrong one. Accepted.
- **PowerShell hook (M4).** `hive settled add` with "decide" in inline text may ask for confirmation in PowerShell;
  `--answer-file` avoids it. Accepted.
- **Team memory** keeps its decision lines; a newer confirmed settled entry outranks them by rule (TD7). Editing
  `memory.md` is out of scope (config PRs do not land, §1).

## 11. Red-team record

Required (planning.md: hive automation that writes to git through the hub, and a token-authenticated write route).

**Cycle 1** (fresh `atlas-red-team-reviewer`, 2026-12-16): REVISE. Blocking: B1 names collide with PR #566 and the
#564 coordination was wrong → TD0, §1, §4 rewritten, `via: grill` claim dropped; B2 any account could override an
owner's answer through `supersedes` → TD5's `recordedBy`/`via` rules, `confirmedBy`, supersede-only-by-confirmed, §9;
B3 **Same answer** and `Prior decision:` copied private answers to public tickets → both carry the ref only on public
repos (TD7, TD10); B4 this document quoted private config-repo content → removed, privacy grep extended to `docs/plans`.
Warnings taken: W1 listener try/catch and order (TD4, V3); W2 question read from GitHub at flush, not the cache (TD4,
V3); W3 one commit per answer, duplicate origin is success, clipping, dead rows, cross-file phase (TD4, V4); W4
team-memory precedence (TD7); W5 scope normalisation (TD5, V5); W6 no relabel of #565 (TD8); W7 backfill unconfirmed
until a member confirms (TD5, TD8, TD10); W8 `hive-grill-decisions` updated (TD7); W9 deployed evidence committed on
PR 2's branch, `test-results` deviation stated (§6). Minor M1 to M9 taken (facts, test files, FIRE path, hook
exclusion, round-trip via `decide`, V14 selector, H0, template checks, named accounts).

**Cycle 2** (fresh reviewer, 2026-12-16): REVISE. Its findings were not written down at the time (M1), and this
revision cannot recover them verbatim. Revision 3 changed, in answer, what is visible in the text: every token-route
entry unconfirmed and supersession only of unconfirmed entries (TD5); the agent-ref guard for `Prior decision:` (TD4);
the durable outbox with `dead` rows and the file-versus-entry split (TD4); the recorder's own `ConfigWriter` and the
FIRE at 15 minutes (TD4); the CLI's 5-minute staleness line (TD6); the hook exclusion only for one plain `hive settled`
command (TD6); the 900,000-byte guard (TD1); README replacement only when it is the old seed (TD9).

**Cycle 3** (Sam's session, 2026-12-17, at `6adf70a`): REVISE; the architecture holds up (JSON per scope, hub-written,
read from the config clone, durable outbox). Blocking, all fixed in revision 4: B1 two opposite confirmation rules →
every token-route entry is unconfirmed, V5, §9, TD7 and D3 say so, V5 gets the missing cases; B2 "same answer" retired
other scopes' decisions → supersede only a current same-scope entry, else `related`, guard on option text (TD4, V3);
B3 backfill pairs could not be created → batch-local `key`/`#key` (TD5, TD8, V5); B4 V14 missed answered questions
and PR 2 closed #565 → all-issues-since selector with marker filter, `Refs #565`, no `verifying`, owner and date (§4
step 11, V14). Warnings: W1 retracting a replacement restores the old answer (TD2, V2); W2 skip `Approve?` tickets and
hub-written blocks (TD4); W3 `--question-file`/`--answer-file` and a `$6.99` test (TD6, V5); W4 FIRE clears only when
no dead or overdue row remains (TD4, V4); W5 accepted limit (§10); W6 backfill trusts only the hub login's comments
(TD6, V5); W7 `sameAnswer` compares the question for non-issue sources (TD3, V5); W8 `similar` is built in D1 with two
modes and V3/V13 test both outcomes (TD3); W9 `sources` may be an entry ref or `chat:`, and the H2 command is complete
(TD1, TD6, TD10). Minor: M1 this section; M2 TD2 reworded; M3 V9's `jq` keeps `question`; M4 accepted (§10).

**Cycle 4** (Sam's session, 2026-12-17, at `7ffed0b`, checking revision 4 against cycle 3): B1, B3, B4 and the other
warnings fixed or accepted; three fixes asked for and made in revision 5, not re-reviewed by a fresh reviewer: F1 the
W2 skip used the hub's login, which is also a real hive account, and would have dropped 92 answered question blocks →
`isHubRaised` by marker or fixed question text, never by author (TD4, V3); F2 a stale `Same answer` became a confirmed
current entry beside the newer one → recorded unconfirmed with `same-as-not-current`, asserted in V3 (TD4); F3 no rule
for two current answers → newest confirmed wins, in rules §2.10, shown by `search`, checked by V6 and V7 (TD3, TD7,
§10). Small correction: TD10's "≥ 2 shared content words" now names hint mode with the 1-word case, as TD3 does.

**Cycle 5** (Sam, 2026-12-17, on #565): revision 5 accepted with two corrections, made in the text without a further review: a stale `Same as <ref>` is recorded unconfirmed in every scope, not only the same one (TD4, V3 case added); `search` groups same-scope current entries linked through `related` (TD3, V7 case with a reworded question, §10).
