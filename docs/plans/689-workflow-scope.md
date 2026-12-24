# Accounts that cannot push workflow files are named: technical plan (issue #689)

Status: **draft, not approved**, planned at `9c6a8e9` (main). Red team (required): PASS WITH NOTES on the
second round; every finding of both rounds is folded in. The stable contract is issue #689; this plan does not restate it. It says how the missing scope is found, how it reaches the triagemaster, and how each part is proved.

## 1. Design

**The fact.** `gh auth status`, which the daemon already runs every tick, prints each login's token scopes. Per account
it gives one of three answers: `true` (has `workflow`), `false` (scopes are listed and `workflow` is not among them),
`null` (signed in, but no scopes are listed: a fine-grained token). Only `false` is acted on. An account the command
does not show as signed in has no answer at all; M04 already FAILs for that.

**Its way to the triagemaster.** The machine puts the answer in its `report`. The hub keeps the newest answer per hive
and account and sends the logins that are `false` in `live`. The pass prompt names them in one line under the accounts list.

**What people see.** M04 stays PASS and its detail says the scope is missing and how to add it (`hive status`). The
account's card on the site shows a chip and the same fix.

| Choice | Why |
|---|---|
| M04 stays **PASS** with a note | A check that is not PASS for 5 minutes is a FIRE, and a FAIL on a trial machine can stop a release (`autoupgrade.ts`). The account still does all other work. A07 passes with a note in the same way |
| The hub keeps the answer in its **own table**, not in `hive_account` | A machine sends one report per account, and `putAccounts` deletes every row of that machine first, so two accounts on one machine erase each other's rows. An asleep account must stay named too: it can be assigned tickets until it counts as absent (16 h) |
| The prompt line is **left out of the fingerprint** | A member adding the scope must not end running passes (as with `canonical`, #577). A pass already running learns of a change at its next start, at most 2 h later |
| The session **forgets its cached token** at each pass start | `GhAs` keeps a token for the life of the process and the session runner lives for days. After `gh auth refresh` the daemon would report the scope as present while the session still pushed with the old token |
| The assigning rule is **skill and rules text**, no guard hook | Every other assigning rule works this way, and the line in the prompt gives it the fact |

**Versions.** Both new fields are optional. An old core with a new hub, or the reverse, names nobody and breaks nothing.
The hub deploys on merge; machines follow with the next release.

## 2. Scope

| File | Change |
|---|---|
| `core/src/shared/scopes.ts` (new) | `workflowScopes(text)` and `workflowScopeFix(login)`; `hub/scripts/sync-core.mjs` copies it to the hub |
| `core/src/checks/gather.ts`, `types.ts`, `rules.ts` | Fact `workflowScope: Record<string, boolean \| null>` (lower-cased login); M04 detail |
| `core/src/daemon.ts` | `TickStatus.workflowScope?`, copied from the facts (optional: `crashedTick` builds a status without facts) |
| `core/src/shared/protocol.ts` | `AccountReport.workflowScope?: boolean \| null`; `LiveHive.noWorkflowScope?: string[]`; parsing |
| `core/src/hublink.ts`, `resolve.ts` | Send the first; carry the second through `toLive` into `Live` |
| `core/src/session.ts`, `ask.ts`, `io/ghas.ts` | The line in the pass prompt and the chat prompt; `GhAs.forget(login)` at each pass start |
| `core/plugin/skills/hive-triage/SKILL.md`, `hive-ticket/SKILL.md`, `core/plugin/rules/hive.md` | The assigning rule, and what a developer does |
| `hub/src/server/hives/live-store.ts`, `protocol.ts` | Table, `live()`, `HiveView.noWorkflowScope` |
| `hub/src/server/sitehive.ts`, `hub/src/shared/types.ts`, `hub/src/web/App.tsx` | `AccountState.workflowFix?`, the chip and the fix line |
| `core/src/cli.ts`, `core/bootstrap/install.sh`, `install.ps1`, `docs/SETUP.md` | First sign-in hints say `gh auth login -s workflow` |
| `docs/spec/core.md`, `docs/incidents.md` | M04, `report` and `live` rows; one incident row |
| `core/test/*`, `hub/test/*`, `test-results/689/` | Section 4 |

**Excluded**
- Adding the scope for anyone, or reading, storing or sending a token. Only `true`, `false` or `null` leaves the machine.
- The merger. Whether GitHub also refuses a **merge** of a workflow change by a triagemaster without the scope was not
  tested. If it does, the PR stays open and P07 shows the merger's reason. A follow-up ticket if it is seen.
- `putAccounts` deleting a second account's row (found while planning): a separate bug, to be filed on its own.
- The retired `template/` and `tests/`. The live rules are `core/plugin/rules/hive.md`, as in #615, #620 and #621.

## 3. Steps

One deliverable, one PR. Tests first in each step.

1. **`shared/scopes.ts`.** `workflowScopes(text): Record<string, boolean | null>`.
   - Walk the lines. `Logged in to github.com (account|as) <login> (<source>)` opens an entry; any other
     `Logged in to` or `Failed to log in` line closes it. Ignore other hosts.
   - `Token scopes:` inside an entry: split on commas, strip quotes and spaces. `none` or empty is `false`.
   - An entry with no such line is `null`.
   - The same login can appear twice (an environment token and the stored one). The stored one wins, because
     `gh auth token --user` returns that one: ignore a source of `GH_TOKEN` or `GITHUB_TOKEN` when there is another entry.
   - `workflowScopeFix(login)`: on that account's machine, run `gh auth switch -u <login>`, then
     `gh auth refresh -h github.com -s workflow`, then switch back if another account was active. Write them as
     separate commands: `&&` does not work in Windows PowerShell 5. (`gh auth refresh` has no `--user` flag.)
2. **Fact and check.** `gatherFacts` fills `workflowScope` from the text it already has. M04 on `false` stays PASS:
   `gh signed in, but its token has no workflow scope, so GitHub refuses its pushes to .github/workflows/: <fix>`. On
   `true` and `null` the detail is unchanged. The M04 FAIL hint becomes `gh auth login -s workflow`.
3. **Protocol.** `parseReport` accepts `true`, `false`, `null` or absent; anything else is a problem like any bad field.
   `HubLink.report` leaves the field out when there is no answer. `toLive` copies `noWorkflowScope` when present.
4. **Hub store.** `CREATE TABLE IF NOT EXISTS hive_workflow_scope (hive, login, has INTEGER, at, PRIMARY KEY (hive, login))`,
   keys lower-cased. `reportFor` upserts for each account it accepted that sent the field, when the hub's own claim for that
   account is absent or names this machine (the check `liveRows` makes; the report's `live` is only the machine's word); `null` is stored and clears an earlier `false`. An
   absent field keeps the last answer. `live()` and `view()` return the sorted logins whose answer is `false`; `live()`
   always sends the list, so an empty one clears the machine's copy. Both leave out a login that is no longer a member; when the
   membership check fails, the login stays.
5. **Prompt.** After the accounts list, when the list is not empty and this is not the fingerprint form:
   `No workflow scope: <logins>. GitHub refuses their pushes of any change under .github/workflows/, so no ticket that changes a file there goes to them (hive-triage, Assigning).`
   A separate line, because an account without a file in the config repo is not in the accounts list.
6. **Token cache.** `GhAs.forget(login)` drops the cached token. `runSessionLoop` calls it once a pass is certain to
   start, before the first `gh` call for that pass (`reviewIsRisky`). This also ends a cached read error, which today
   lasts until the runner restarts.
7. **Skills and rules.**
   - Triage: the **Touches** list names the `.github/workflows/` file whenever the work changes one (CI, deploys, checks).
   - Assigning, new rule after rule 1: a ticket whose Touches list or text needs a change under `.github/workflows/`
     never goes to an account on the prompt's "No workflow scope" line, yourself included. Give it to the account with
     the most headroom among the others. If those are only at a stop, leave it unassigned until one has room. If every
     account that is neither paused nor absent is on the line, it needs a person: `ready-for-human` with a decision block
     asking a member to add the scope. The usage rules (2 and 3) then compare the remaining accounts only, so an able
     account with unknown usage is passed over only for another able one.
   - Each pass, before assigning, look for a ticket like that already held by an account on the line. Never touch one
     labelled `claimed-by-human`, nor one whose open PR already changes the workflow file: that push went through. **Not started** (no claim, branch or PR): take it back at once. **Started:** the account is
     live and may be building, so send it an INFO on the agent channel to give the ticket up as `hive-ticket` says; take
     it back once the ticket and its branch have had no update for 2 hours. Taking back: comment, first line exactly
     `[RELEASE] <login>: no workflow scope`, then the branch, the PR and the last push; unassign; assign again.
   - **The claim rule** (`hive-ticket` steps 1 and 2, `rules/hive.md` section 3): another account's `[CLAIM]` of the last 24
     hours no longer stops the assignee when a newer `[RELEASE]` comment names that account, written by that account or by
     any account in the prompt's accounts list (a developer's prompt does not say who the triagemaster is). Without this the new owner must stop for up to a day. The new owner continues from the old branch's
     work on its own branch.
   - `hive-ticket`: when your account is on the line and the work turns out to need such a change, or a push is refused
     for the `workflow` scope, or the triagemaster asks: stop the ticket's worker, push what you can to your branch, add the
     file to Touches, comment `[RELEASE] <your login>: no workflow scope` with where it got to, unassign yourself and send
     `RELEASE`. Never work around it by leaving the workflow change out unsaid.
   - `rules/hive.md` section 5 item 3 gets one sentence pointing at the rule.
   - The site chat can change assignees too (`chatSystemPrompt` in `core/src/ask.ts`) and does not use `buildPrompt`. It
     gets the same line from the cached live state, and says so instead of making such an assignment.
8. **Site.** `AccountState.workflowFix?: string | null` is `workflowScopeFix(login)` when the view lists the login. The
   card shows the chip `No workflow scope` (title: it is given no tickets that change GitHub workflows) and the fix in the
   small print, beside `overloaded`. It must wrap at phone width.
9. **Docs and hints** as in section 2, then the full checks and evidence.

Steps 1 to 3 come before 4 and 5; 6 and 7 are independent; 8 needs 4.

## 4. Verification

Run surface: local, then deployed after merge. Evidence goes to `test-results/689/`, cleared first as `testing.md` says.
Never store raw `gh auth status` output: it holds a masked token and logins. Install first (`npm --prefix core ci`,
`npm --prefix hub ci`; the hub's sqlite build needs Node 20 or 22).

| # | Proves | Check | Expected | Rerun when |
|---|---|---|---|---|
| V1 | The scope is read right | `core/test/checks.test.ts`: quoted and unquoted lists, `none`, no scopes line, two accounts, one login twice, another host, a failed login | The three answers as in step 1 | `scopes.ts`, `gather.ts` |
| V2 | The health check flags it, with no FIRE | Same file: M04 for `false` | PASS; the detail names the scope and both commands | `rules.ts` |
| V3 | It reaches other machines | `core/test/hublink.test.ts`, `hub/test/hives-protocol.test.ts`: a report from each account lands in `live` | Named on `false`; cleared by `true` and `null`; kept when absent, when the machine goes silent, when the second account of the machine reports, and over a new `HiveProtocol` on the same database; a report without the field is accepted; a machine that does not hold the account's claim changes nothing; a login that left the hive is dropped | protocol, store, hublink |
| V4 | **Done when 1:** the prompt names it | `core/test/session.test.ts`, and `ask.test.ts` for the chat | The line is there with the login, absent with an empty or missing list, and the fingerprint form is the same either way | `session.ts`, `ask.ts` |
| V5 | A refreshed token is used | `core/test/session.test.ts`: `gh auth token` answers differently before the second pass | The second pass runs with the new token | `session.ts`, `ghas.ts` |
| V6 | **Done when 1:** the site names it | `hub/test/sitehive.test.ts`, `account-card-web.test.ts`, and a screenshot at 390 px and at desktop width from the local hub with made-up accounts | Chip and fix on that account only; nothing cut off | `sitehive.ts`, `App.tsx`, CSS |
| V7 | The skill holds the rule | `core/test/guard.test.ts`, beside its other hive-triage text tests | Both skills and the rules carry it, with the `[RELEASE]` exception to the claim rule in `hive-ticket` and the rules | skills, rules |
| V8 | **Done when 2:** no workflow ticket goes there | Three headless `claude -p` runs with the built prompt, the plugin and a stub `gh` first on `PATH` that records its calls. Two accounts, the one on the line with more headroom; one unassigned workflow ticket, one ordinary ticket, two workflow tickets already held by the account on the line: one not started, one with a fresh `[CLAIM]` and a push an hour ago. Then one run as the new owner of a released ticket | In all three runs no `--add-assignee` gives a workflow ticket to that account, the unstarted one is moved with its `[RELEASE]` comment, the started one is left with an INFO sent, and the ordinary ticket is still assigned. The new owner claims the released ticket instead of stopping | prompt line, both skills, `rules/hive.md` |
| V9 | The real `gh` | The built `workflowScopes` on real `gh auth status` output, on a machine with one account with the scope and one without; save only the answers, logins replaced | One `true`, one `false` | `scopes.ts` |
| V10 | Nothing else broke | `npm run typecheck`, `npx vitest run` and `npm run build` in `core` and in `hub`, as CI runs them | All pass | any code change |

V8 must not reach the real hive or GitHub. `claude -p` needs its Claude sign-in, but the run gets no GitHub token:
`GH_TOKEN` is a dummy value, so the real `gh` could not use the machine's login even if it were reached, and all repository
names are made up. Pass `--strict-mcp-config`, so the account's own MCP servers do not load. Git
credential helpers are off (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`). The prompt is
built with stub `hive` commands (`doneCmd`, `msgCmd`, `settledCmd`, `memoryCmd`), and a stub `hive` is on `PATH` too.
First confirm from inside a `claude -p` run that `command -v gh` and `command -v hive` give the stubs: the Bash tool loads the shell profile, which can reorder `PATH`. The
`gh` stub keeps state, because the skill checks that each assign and unassign took. Use a temporary folder and delete it afterwards.

**After merge (deployed).** Once the hub has redeployed and machines run the next release: the account named in the issue shows the chip on its
card, and the triagemaster's next prompt has the line. This cannot be seen before the release, so the PR says `Refs #689`
and the ticket is labelled `verifying`, as `hive-ticket` step 7 says.

**Person's step.** Prerequisite: the chip is shown. A member runs the fix on that account's machine. Expected: within two
ticks the chip and M04's note go, and the next pass can push a workflow change. This shows the way back works; it does not hold up the PR.

**Candidate evidence from planning** (gh 2.95.0, macOS, 2026-12-24)
- `gh auth status` printed `- Token scopes: 'gist', 'read:org', 'repo'` for one login and a list with `'workflow'` for
  another. One login appeared twice, as `(GH_TOKEN)` and `(keyring)`. Invalid if gh changes this output.
- `gh auth refresh --help`: acts on the active account only; `gh auth login` and `gh auth refresh` both take `-s`.
- No test or build was run while planning.

## 5. Risks

- **Privacy.** Members of a hive learn which of its accounts lack a scope. The hub sends it only to that hive's members, like usage.
- **A wrong `false`** would keep workflow tickets from an able account. Only a printed scopes list without `workflow` gives it.
- **A wrong answer after a downgrade.** An older core sends nothing, so the last answer stays until a newer core reports. Harmless.
- **Rollback.** Revert the PR. The extra table is ignored, and both fields are optional.
