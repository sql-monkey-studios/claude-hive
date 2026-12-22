# Team memory a session can write: technical plan (ticket #596)

Status: **approved: the recommendations in section 0 (OD1 to OD5) were taken, recorded on issue #596** (`/atlas-plan 596`, 2026-12-22, planned at `89c39e1` on
`fix/issue-596-team-memory-route`). Red team (required): PASS WITH NOTES, no blocking findings; its warnings W1 to W7
and minor notes are folded in below (OD5, OD2's reservation and per-login cap, `--in` always printed, `editText`'s
outcome, the rollout note, normalised line matching, the 413, V8 made required). The stable contract is issue #596. This plan does not restate it; it says how to
build it, in what order, and how each part of "Done when" is proved.

## 0. Decisions this plan needs from the owner before `/atlas-implement`

| ID | Question | Recommended | Why it needs a person |
| --- | --- | --- | --- |
| OD1 | The ticket offers two routes: the merger merges a config-repo PR that only touches `memory.md`, or the hub writes the line as it does for settled decisions. Which one? | **The hub writes it** (a new token route, `hive memory`). ADR 0006 already rejected config-repo PRs because nobody merges them (config PR #5, the same PR this ticket cites). The merger watches project repos only. Teaching it a second repo, a second gate and a "memory.md only" diff check is more git automation than one JSON-free write through the existing `ConfigWriter`, which already commits as the member, retries on conflict and raises a FIRE when GitHub refuses. | It picks between the two routes the ticket names, and it adds a new ADR (0007). |
| OD2 | Every `memory.md` change ends every running pass on every machine of the hive (the prompt fingerprint, #512). Should the hub cap how often memory changes? | **Yes: at most 6 changes per hive and 3 per calling login in any rolling 24 hours** (`MEMORY_CHANGES_PER_DAY`, `MEMORY_CHANGES_PER_LOGIN_PER_DAY`), counted in the hub's memory (a restart forgets the count). A slot is reserved before the write and given back when the write is refused or fails, so two requests at once cannot both take the last slot. The next change over either cap answers 429 with when one is allowed again. A remove counts like an add. | It is a new limit on what members' sessions may do. |
| OD3 | Who may be named as the person who said it (`--by`)? | **A member of the hive** (a collaborator on the config repo, the same check the route's caller passes). This keeps out outsiders and testers who are not collaborators; it cannot tell a person from a hive account that is also a collaborator. | It narrows "a dev gives feedback" to members. |
| OD4 | How is a stale line removed or changed? | **By its whole text.** `hive memory remove --line-file <f>` (the file holds the whole line) deletes one bullet line; `hive memory add … --replaces-file <f>` swaps one for a new one in a single commit (so one pass ending, not two). Matching trims both sides, ignores CRLF and treats `- ` and `* ` bullets alike. A line that matches no bullet line, or more than one, is a 400 that names the problem. Only bullet lines can be removed: the heading and intro text stay. | It decides the editing surface; substring or numbered matching were the alternatives. |
| OD5 | A session can now put text into every other session's prompt with no member seeing it first (team memory is "Follow them", unlike the settled log, where an agent's entry stays unconfirmed and out of the prompt, ADR 0006). How is that kept honest? | **A required `--source` and a visible notice, no confirmation step.** `add` needs `--source <URL>` (the member's comment, issue or chat message the feedback came from), or `--source chat` when it came in a chat with no link, as `hive settled add --via chat` allows. The source goes into the commit message, not the line. Each committed change posts one line to the hub's studio chat (`hive: <caller> added a team memory line for <by>: "<line>" (source …)`), so members see it and can undo it with `hive memory remove`. A confirmation step was rejected: it would bring back the problem this ticket fixes (a change nobody completes). | It accepts an agent-written prompt change without a person's approval, which ADR 0007 must say and justify. |

If the owner rejects a recommendation, the affected steps below change; nothing else depends on these five. OD1 decides
the shape of everything else.

## 1. Repository facts this plan rests on (found while planning)

- **The prompt today** (`core/src/session.ts` `teamMemorySection`, line 185) tells a session to open "a small PR to the
  config repo … that you carry through to merged". Section 1, item 2 of the rules (`core/plugin/rules/hive.md`) forbids
  a session from merging anything and from pushing to a default branch. The config repo's seed (`core/src/create.ts:97`)
  says the same "small PR to this repo", and so does the cap note in `memoryText` ("remove stale lines in the PR that adds one").
- **The settled route is the precedent** (#565, ADR 0006): `core/src/settled.ts addCmd` → `hubRequest(ctx, "POST",
  "/settled")` (`core/src/claim.ts:203`) → `hub/src/server/app.ts:427` behind `hiveRoute` → `Recorder.importEntries`
  → `ConfigWriter.edit`.
- **`hiveRoute`** (`app.ts:352`) authenticates `Authorization: GitHub <token>` through `CallerAuth.authenticate`
  (`hub/src/server/hives/caller.ts`), which checks that the login is a collaborator on the site hive's config repo
  (401 / 403 / 503), and answers 404 for any hive other than the site hive.
- **`ConfigWriter.edit`** (`hub/src/server/hives/writes.ts:217`) only handles JSON: it parses the current file with
  `json()` and writes `JSON.stringify(...)`. `memory.md` is Markdown, so the writer needs a text variant. The retry loop
  (read sha → change → put over sha → retry once on conflict), the noreply author and the FIRE on a GitHub failure
  (`failed` → `hiveProtocol.writeFailed`, cleared by `succeeded`) are what this work reuses.
- **The site's writer** (`hiveWriter`, `hub/src/server/index.ts:119`) calls `written(h)` after a commit, which re-reads
  the site. (The settled Recorder builds its own `ConfigWriter`, `settled.ts:144`; this work uses `hiveWriter`, whose
  FIRE hooks are the site's config-write FIRE.) Machines sync their config clone on every daemon tick
  (`core/src/daemon.ts:89-91`), and the next prompt build reads the new `memory.md` (`session.ts:322`), which ends the
  running pass (#385, #512).
- **Sessions cannot write the config repo today**: the guard refuses git writes in `./config` and pushes to a default
  branch (`core/src/plugin/guard.ts:57,135,141`). The route is a new ability for sessions, not a shortcut around one
  they had. Chat-ask sessions run with a command allowlist (`core/src/ask.ts:55-86`) that does not include
  `hive memory`, and this plan keeps it that way.
- **Shared code**: `core/src/shared/*.ts` is copied into `hub/src/shared/core/` by `hub/scripts/sync-core.mjs`
  (pretest, pretypecheck, prebuild). A shared file may import nothing (`core/test/shared.test.ts`). `scrub()` lives in
  `core/src/shared/scrub.ts` (hub: `hub/src/server/scrub.ts`).
- **Existing line format** in tests and the seed: `- 2026-12-07 (Bob): reviews go to Alice first.`
- **Deploys**: the claude-hive hub deploys from `main` when `hub/**` or `core/src/shared/**` changes
  (`deploy-hub.yml`). Machines get the core when the hive pins a release. So the hub route can be live before any
  machine's CLI knows the command. A newer CLI against an older hub gets 404, which the CLI must explain.
- **`node_modules` is absent** in both `core/` and `hub/` in this worktree: verification starts with `npm ci`.
- `docs/agents/testing.md` lists hub commands only; the core commands below come from `core/package.json` and
  `.github/workflows/ci.yml` (job `core`: typecheck, `vitest run`, build).

## 2. Design

### 2.1 The interface a session uses

```
hive memory add (--text <t> | --text-file <f>) --by <login> --source <url|chat> [--replaces-file <f>] [--in <owner/repo>]
hive memory remove --line-file <f> [--in <owner/repo>]
```

- `--text` is the preference only. The hub builds the line: `- YYYY-MM-DD (<by>): <text>` (the date is the hub's UTC
  date). A session never writes the date or the dash.
- `--text-file` exists for text with `$`, quotes or backticks, the same way `hive settled add` takes `--answer-file`
  (one trailing newline dropped).
- `--in` picks the hive on a machine that serves several (the `context()` flag `--hive`, renamed as `settled` does).
- Exit 0 when the line landed (or was already there), 1 otherwise, with one line that says what happened and that
  nothing was changed on a refusal. The line `added: - 2026-12-22 (alice): …` is printed back so the session can cite it.

### 2.2 The hub route

`POST /hives/:owner/:repo/memory`, behind `hiveRoute`, body limit 16 KB (`MAX_DECIDE_BODY_BYTES`), body:

```
{ add?: { text: string, by: string, source: string }, remove?: string }   // at least one
```

`source` is `chat` or an `http(s)://` URL of at most 300 characters, scrubbed like the text.

| Answer | When |
| --- | --- |
| 200 `{ added?: string, removed?: string, already?: string }` | committed; or `already` when a bullet line with the same text (case and whitespace folded, ignoring date and name) is in the file, and then nothing is written. With `already` and a `remove`, nothing is written either: a session should not lose a line by repeating one. |
| 400 | not JSON; neither `add` nor `remove`; `text` empty, more than 300 characters (`MEMORY_LINE_MAX`), more than one line, or changed by `scrub()` (a secret or a sensitive identifier: refused, never stored redacted); `by` not a GitHub login or not a member of the hive (OD3); `remove` matching no bullet line, or more than one. |
| 409 | the file after the change would pass `TEAM_MEMORY_MAX_CHARS` (8000, counted the way `memoryText` counts: trimmed) **and** is longer than it was. The message says to replace a stale line with `--replaces-file`. A remove, or a replace that leaves the file no longer than before, is never refused for size, even on a file already over the cap. Also: `memory.md` kept changing (two conflicts). |
| 413 | the body passed 16 KB (`bodyLimit`). |
| 429 | OD2's caps. The message names which cap and when the next change is allowed. |
| 502 | GitHub could not be read or written. This raises the config-write FIRE for `memory.md`, through `ConfigWriter` like every other config write. |
| 401 / 403 / 404 / 503 | from `hiveRoute`, unchanged. 404 also when the hub was built without the memory dependency. |

The commit is authored by the caller (noreply address, as `ConfigWriter.author` does). Its subject is
`hub: <caller> added a team memory line` / `removed a team memory line` / `replaced a team memory line`, and its body
holds the added and removed lines and `Source: <source>`, so `git log memory.md` is the whole audit trail. When the file
does not exist, it is created with the seed header (`TEAM_MEMORY_SEED`) and then the line. The file's own line endings
are kept. A refused or failed write gives its rate-limit slot back (OD2). Each committed change posts OD5's line to the
studio chat (`voice.post`, author `hive`, tab `studio`); a failure to post is logged and never fails the request.

`ConfigWriter.editText` returns `WriteResult<void>` like `edit`; `TeamMemory` learns what landed (the dated line,
`added`/`removed`/`already`) from the outcome its change closure records on the last call (the one whose text was
committed, after a conflict retry). A test pins this: after a conflict, the reply names the line from the second read.

### 2.3 Where the code goes

- **`core/src/shared/memory.ts`** (new, imports nothing): `TEAM_MEMORY_FILE`, `TEAM_MEMORY_MAX_CHARS`,
  `MEMORY_LINE_MAX`, `MEMORY_CHANGES_PER_DAY`, `TEAM_MEMORY_SEED` (the seed text, moved from `create.ts`),
  `memoryLine(date, by, text)`, and the pure `changeMemory(cur: string | undefined, change, date)`, which returns the
  new text plus `added` / `removed` / `already`, or a refusal `{status: 400 | 409, error}`. The text checks (one line,
  length, the size cap, the exact-match remove) live here so the CLI can check before it calls and the hub checks
  again. `scrub()` is applied by the hub (a shared file cannot import it); the CLI may also check with
  `core/src/shared/scrub.ts` before calling.
- **`core/src/session.ts`**: import `TEAM_MEMORY_FILE` and `TEAM_MEMORY_MAX_CHARS` from the shared module and keep
  exporting them (tests import them from `session.js`). Rewrite the last paragraph of `teamMemorySection` and the cap
  note in `memoryText` (§2.4).
- **`core/src/memory.ts`** (new): `memoryCommand(io, p, args, o)`, built like `settled.ts` (its own small argument
  parser, or the same pattern; `context()` with `needProject = false`; `hubRequest(…, "POST", "/memory", body)`;
  refusals mapped to lines the way `settled.ts refusal()` does, including the 404 "an older hub release" line and the
  429 line).
- **`core/src/cli.ts`**: `case "memory"`, the header comment, and the usage line.
- **`core/src/create.ts`**: seed `memory.md` from `TEAM_MEMORY_SEED`. The new text says lines are added with
  `hive memory add` (through the hub), not by PR.
- **`hub/src/server/hives/writes.ts`**: `ConfigWriter.editText(hive, login, path, change: (cur: string | undefined)
  => WriteResult<string>, what)`. It shares the retry, author and FIRE code with `edit`: factor a private loop that
  takes a `(text | undefined) → WriteResult<string>` step; `edit` becomes the JSON wrapper around it. `edit`'s
  behaviour does not change (the existing `hives-writes.test.ts` must stay green unchanged).
- **`hub/src/server/memory.ts`** (new): `class TeamMemory { write(login, body): Promise<{status, body}> }` with deps
  `{ hive, writer: Pick<ConfigWriter, "editText">, membership, notify(line), log?, now? }`. It parses the body, scrubs,
  checks `by`'s membership, reserves a rate-limit slot, and calls `writer.editText(hive, login, TEAM_MEMORY_FILE, (cur) =>
  changeMemory(cur, …), what)`.
- **`hub/src/server/app.ts`**: `AppDeps.memory?: Pick<TeamMemory, "write">` and the route next to the settled route.
- **`hub/src/server/index.ts`**: build `TeamMemory` with `hiveWriter` when `hiveWriter && siteName` (the same
  condition as the other site writes), `membership: hiveMembership`, and `notify` posting to the studio chat through
  `voice.post({author: "hive", text, tab: "studio", status: "done", replyTo: null, host: null, redacted: false})`;
  pass it to `createApp`.

### 2.4 What the prompt and the rules say

`teamMemorySection`'s last paragraph becomes (wording may be tightened; the tested phrases are in bold):

> To add a line: when a member gives feedback that applies to the whole team, write the preference to a file under
> `./work/<your login>/` with a quoted heredoc (`<<'EOF'`) and run **`hive memory add --in ${hive} --text-file <f> --by
> <who said it> --source <the comment's URL, or chat>`**. The hub adds the dated line to `memory.md` on the config
> repo's default branch for you and tells the team in the studio chat: **never open a PR to the config repo** and never
> edit `./config`. To change a stale line, add its replacement with **`--replaces-file <f>`** (the file holds the whole old line); to drop
> one, **`hive memory remove --in ${hive} --line-file <f>`**. Each change ends every running pass in the hive
> and the hub allows only a few a day, so change it rarely, and as the last step of your pass. Do not keep a private
> copy that contradicts it.

`${hive}` is the section's own `hive` argument, so `--in` is always printed (it never changes, so it does not move the
fingerprint).

The cap note in `memoryText` changes "remove stale lines in the PR that adds one" to "replace or remove stale lines
with `hive memory`".

`core/plugin/rules/hive.md`, section 2, item 10: one bullet after "When team memory and the settled log disagree…":
"Change team memory only with `hive memory` (the prompt's Team memory section says how), never by a PR or a commit to
the config repo." This keeps a rule a session can find even in a pass whose `memory.md` is empty (no section is
printed then).

### 2.5 Docs and terms

- **`docs/adr/0007-team-memory-is-written-by-the-hub.md`** (new): team memory lines reach `memory.md` only through the
  hub's token route, authored by the calling member; we rejected config-repo PRs (nobody merges them, config PR #5,
  same as ADR 0006) and merger-merged memory PRs (a second repo and gate for the merger); the cap and the rate limit
  exist because every change ends every pass (#512).
- **`GLOSSARY.md`**: new term **Team memory**: the hive's standing preferences, one dated line each, in the config
  repo's `memory.md`, carried in every session's prompt; changed only through `hive memory`. _Avoid_: settled decision
  (an answer goes in the settled log), memory PR.
- ADR 0007 also says why memory takes no confirmation when ADR 0006's token-route entries stay unconfirmed (OD5): a
  required source, the commit author, the chat notice and `hive memory remove` stand in for it, and a confirmation step
  is the dead end this ticket removes.
- **`docs/spec/core.md`**: a new row 24 `memory` after row 23 `settled`, and the config-repo layout lists `memory.md`
  with "written by the hub (`hive memory`)".
- **`hub/README.md`**: a section "Team memory: the token route (#596)" after the settled token route, with the body,
  the answers in §2.2 and the commit message.

## 3. Ordered steps

1. **Shared module** (`core/src/shared/memory.ts`) and its unit tests (`core/test/memory.test.ts`, pure part),
   test-first. No dependencies.
2. **`ConfigWriter.editText`** and its tests in `hub/test/hives-writes.test.ts`. Depends on nothing in step 1.
3. **Hub `TeamMemory` + route + wiring** (`hub/src/server/memory.ts`, `app.ts`, `index.ts`) and
   `hub/test/memory.test.ts`. Depends on 1 and 2.
4. **Core CLI** (`core/src/memory.ts`, `cli.ts`) and its tests in `core/test/memory.test.ts` (CLI part, with the fake
   Io and the hub stubbed the way `core/test/settled-cli.test.ts` does). Depends on 1.
5. **Prompt, rules, seed** (`session.ts`, `core/plugin/rules/hive.md`, `create.ts`) and the test updates in
   `session.test.ts`, `guard.test.ts`, `create.test.ts`. Depends on 1 (shared constants) and 4 (the command it names).
6. **Docs** (ADR 0007, GLOSSARY, `docs/spec/core.md`, `hub/README.md`).
7. **Full verification** (§5), evidence into `test-results/596/`, PR.

Steps 2 and 4 can run in parallel after step 1. Steps 3 and 5 touch different packages and can also run in parallel.

## 4. Scope

**In scope:** `core/src/shared/memory.ts` (new), `core/src/memory.ts` (new), `core/src/cli.ts`, `core/src/session.ts`,
`core/src/create.ts`, `core/plugin/rules/hive.md`, `core/test/memory.test.ts` (new), `core/test/session.test.ts`,
`core/test/guard.test.ts`, `core/test/create.test.ts`, `hub/src/server/hives/writes.ts`, `hub/src/server/memory.ts`
(new), `hub/src/server/app.ts`, `hub/src/server/index.ts`, `hub/test/hives-writes.test.ts`, `hub/test/memory.test.ts`
(new), `docs/adr/0007-team-memory-is-written-by-the-hub.md` (new), `GLOSSARY.md`, `docs/spec/core.md`,
`hub/README.md`, `test-results/596/**`.

**Out of scope:** the merger and every `template/` script (OD1 keeps them out); a hub UI for team memory; the member
plugin (`core/plugin-member`: a person can still edit `memory.md` in git); migrating or reformatting existing
`memory.md` files; config PR #5 in `tkneeland/sqlmonkey-hive` (after release, a session or member can re-add its line
with `hive memory add` and close the PR, a follow-up note on the ticket); `template/docs/agents/hive.md` (the old
system's rules never had the team memory section).

## 5. Acceptance coverage and verification map

Run surface: local (vitest with the fake Io and a fake GitHub) plus one optional deployed smoke. Evidence root:
`test-results/596/` (clear it first; commit the captured outputs on the branch).

Setup (once, from the worktree root): `npm --prefix core ci && npm --prefix hub ci`.

| # | Criterion (ticket "Done when") | Check | Command | Real dependency | Expected | Evidence | Earliest checkpoint | Invalidated by |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| V1 | A route a session can complete gets a `memory.md` line onto the config repo's default branch | Hub route test: a member's token posts `{add}`; the fake GitHub contents API receives one PUT of `memory.md` with the old text plus `- <today> (<by>): <text>`, over the old sha, authored by the caller, message `hub: <caller> added a team memory line`; `written` is called. Also: a missing file is created with the seed; a conflict on the first PUT retries once from a fresh read and keeps the other writer's line. | `npm --prefix hub test -- memory hives-writes` | fake GitHub (a fake config repo behind the real `HiveGitHub`, as `settled.test.ts:1091` does, or `fileWithSha`/`putFile` fakes as `hives-writes.test.ts` does); the real contents API only in V8 | all pass | `test-results/596/hub-memory.txt` | after step 3 | any change to `memory.ts`, `writes.ts`, `app.ts` route, or the shared module |
| V2 | …with no person running a command | The same route test proves the commit lands with nothing but the session's call (no PR, no merge, no approval step). CLI test: `hive memory add --text-file … --by mia --source <url>` sends exactly `POST https://hub.example/hives/<hive>/memory {add: {text, by, source}}`; a missing `--source` is refused before any call with the machine account's `Authorization` and prints `added: - …`; a 404 says an older hub release and nothing changed; 400/409/413/429/502 each print the hub's reason and "nothing was changed", exit 1. | `npm --prefix core test -- memory` | fake Io, hub stubbed | all pass | `test-results/596/core-memory.txt` | after step 4 | changes to `core/src/memory.ts`, `cli.ts`, `claim.ts hubRequest` |
| V3 | Stale lines can be changed without a PR | Route tests: `remove` of a whole line deletes only it, also when the file has CRLF endings, trailing spaces or a `* ` bullet (endings kept); `add` + `remove` (`--replaces-file`) is one commit; a remove that matches no line or two lines is a 400 and no PUT; the heading cannot be removed; a duplicate add answers `already` and no PUT. | as V1 | fake GitHub | all pass | as V1 | after step 3 | as V1 |
| V4 | Adds stay bounded and visible (the fingerprint and OD5 concerns) | Route tests: multiline, over-300, empty, scrubbed text, a missing or non-URL `source` and a non-member `by` are 400 with no PUT; a body over 16 KB is 413; a result over 8000 characters that grows the file is 409 and no PUT, while a remove or a shrinking replace on an oversize file still lands; the 7th change per hive and the 4th per login in 24 hours are 429, two concurrent requests for the last slot give one 200 and one 429, a refused or failed write frees its slot, and the window frees after 24 hours (injected `now`); the commit body carries `Source:` and both lines; each committed change calls the chat notice once, a refusal never, a notice that throws does not fail the request; 401/403/other-hive 404 as for the settled route; a GitHub 5xx is 502 and calls `failed` (the FIRE). | as V1 | fake GitHub | all pass | as V1 | after step 3 | as V1, and any change to `hiveRoute` or `CallerAuth` |
| V5 | The prompt describes that route | `session.test.ts`: the team memory section contains `hive memory add --in <hive>`, `--by`, `--source`, `--replaces-file`, `hive memory remove --in <hive>`, `./work/<your login>/`, and "never open a PR to the config repo"; it no longer contains "carry through to merged" or "small PR"; the oversize note names `hive memory` and not "the PR". `guard.test.ts`: `hive.md` section 2 item 10 has the "only with `hive memory`" bullet. `create.test.ts`: the seed names `hive memory add` and no PR. | `npm --prefix core test -- session guard create` | none | all pass | `test-results/596/core-prompt.txt` | after step 5 | any edit to `teamMemorySection`, `memoryText`, `hive.md` §2.10, `TEAM_MEMORY_SEED` |
| V6 | A test covers it (no regressions) | Full suites, typecheck and builds. | `npm --prefix core run typecheck && npm --prefix core test && npm --prefix core run build`; `npm --prefix hub run typecheck && npm --prefix hub test && npm --prefix hub run build` | none | all green | `test-results/596/full.txt` (tail of each run) | before the PR | any code change after the run |
| V7 | Shared-module rule | `core/test/shared.test.ts` stays green (the new shared file imports nothing), and the hub's sync copies it. | part of V6 | none | pass | as V6 | after step 1 | edits to `core/src/shared/memory.ts` |
| V8 | Real-target smoke against the real GitHub contents API (required by `testing.md` for the real seam; human-gated) | See §6. | — | the deployed hub and the real config repo | one line lands, then is replaced away | ticket comment with the commit URLs (no tokens), saved also as `test-results/596/deployed-smoke.txt` in a follow-up commit or on the ticket | after the hub deploy (and, for the CLI path, a release that carries the CLI) | any later change to the route or `editText` |

No bash script under `template/` changes, so `template/tools/agents/tests/all.sh` and `tests/*.sh` are not required.
The hive-rules policy row ("change to hive rules → update `template/docs/agents/hive.md`") does not apply: the rules
this work changes are the core plugin's `core/plugin/rules/hive.md`, not the old template's. Say so in the PR.

## 6. Human-gated and post-merge checks

- **V8 deployed smoke.** Prerequisite: this PR merged and the hub deployed (`deploy-hub.yml` for the claude-hive hub;
  other hives' hubs on their next deploy or upgrade). The hub-side seam can be smoked before any release by `curl`ing
  the route with a member's `gh auth token` (never stored or logged); the CLI path needs a release with the new core
  pinned on one machine. Cost the owner weighs: each change ends every running pass in that hive and uses OD2 slots,
  so the smoke is two changes (an add, then a remove), run when few passes are running. Action (the owner names who
  runs it): write the text to a file under `./work/<login>/` and `hive memory add --in <hive> --text-file <f> --by
  <a member> --source chat`, then write the printed line to a file and run `hive memory remove --in <hive> --line-file <f>`. Expected: two commits
  on the config repo's default branch authored by the caller, a chat notice for each, `memory.md` ends as it began.
  Post-action check: `gh api 'repos/<hive>/commits?path=memory.md' --jq '.[0:2][] | .commit.message'` shows
  `removed…` then `added…` with `Source: chat`. V8 may be `SKIPPED` only as an exception the owner approves on the
  ticket, recording the reason; until then the ticket's closeout lists it as `BLOCKED` on the deploy.
- **OD1 to OD5** are owner decisions (§0).

## 7. Repository considerations (from `docs/agents/planning.md`)

- **Red team: required.** The route commits to a config repo's default branch as a member, through member-token
  authentication, and is hive automation that handles git.
- **Security and privilege.** For a member at a terminal the route grants nothing new (a collaborator can push to the
  config repo). For a session it is new: the guard stops sessions writing `./config` or pushing to a default branch
  (§1), and this route lets a session change text every other session's prompt tells it to follow. The threat is a
  prompt-injected or mistaken session adding an instruction-shaped line. Guards: the caller must be a member
  (`hiveRoute`); one line of at most 300 characters; `scrub()` refuses secrets and sensitive identifiers (the config
  repo is private but cloned to every machine); a required source; per-hive and per-login caps (OD2); the commit is
  authored by the caller with the lines and source in its body; every change is announced in the studio chat (OD5),
  and any member or session can undo it with `hive memory remove`. `by` must be a member, but a session can still name
  the wrong member; the commit author and source make that traceable. Chat-ask sessions cannot run the command
  (their allowlist, `core/src/ask.ts`).
- **Rollout and rollback.** The claude-hive hub route ships on merge; a CLI that reaches a machine before its hub has
  the route gets a clear 404 line ("an older hub release") and changes nothing. Other hives run their own hubs: a hive
  that pins the new core before redeploying its hub gets that 404, which is no worse than today but leaves #596 open
  there. The PR body and the release notes say: "adding a team memory line needs this release's hub deployed". Rollback
  is reverting the PR: the prompt goes back to the old (broken) text, and lines already added stay valid Markdown in
  the same format.
- **Observability.** A refused GitHub write is the existing config-write FIRE for `memory.md`; each committed change is
  in the commit log (subject, lines, source), the studio chat, and the hub log
  (`hub: memory: <login> added/removed/replaced a line`).
- **Hub UI:** none, so no screenshot.

## 8. Candidate evidence from planning

None run. Dependencies were not installed in this worktree during planning, so no baseline test run was recorded. The
implementer starts with `npm ci` in both packages and a baseline run of `npm --prefix core test` and
`npm --prefix hub test` before step 1, to tell a pre-existing failure from a new one.
