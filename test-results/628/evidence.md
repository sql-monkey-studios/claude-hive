# #628 verification

Code at 0371d44. Surface: local (fake GitHub in vitest), plus read-only queries against sql-monkey-studios/claude-hive.

| Criterion | Proof | Verdict |
|---|---|---|
| After a base change, a PR is merged only on checks that started after it | core/test/merge.test.ts, the two `#628` blocks: old green checks are not merged (the PR is closed and reopened); a re-run of an old run, a head-only run and a skipped run do not stand in; new checks merge | PASS (fake GitHub) |
| A test reproduces it | "passed again after a retarget, green checks from before it do not merge it" (failed before the change) | PASS |
| Typecheck, full core suite, build | below | PASS |
| The GraphQL queries are accepted by GitHub | below (read-only) | PASS |
| Close and reopen against real GitHub | not run; the first retargeted PR after release proves it | not exercised |

    $ cd core && npm run typecheck        # exit 0
    $ npx vitest run
     Test Files  50 passed (50)
          Tests  1525 passed (1525)
    $ npm run build                       # exit 0

    projectQuery errors: none | open PR checks: 6 | sample: {"__typename":"CheckRun","name":"hub","status":"COMPLETED","conclusion":"SUCCESS","startedAt":"2026-12-23T02:54:08Z","completedAt":"2026-12-23T02:54:42Z","checkSuite":{"createdAt":"2026-12-23T02:53:53Z","workflowRun":{"event":"pull_request","workflow":{"databaseId":430983875}}}}
    closed-PR query errors: none | closed PRs: 10

GitHub facts the design rests on, read from this repo: check suite 138086931380 was created 2026-12-22T16:27:29Z and its
re-run job started 16:41:24Z, in the same suite. So a suite's time, unlike a job's, says which event a run tests.
