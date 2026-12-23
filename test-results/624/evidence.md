# Evidence for #624: a retarget drops review-passed

Source proven: the commit before this evidence commit, on main at the time of the run (0 commits behind). Local macOS, node 20.

| Criterion | Verdict | Evidence |
|---|---|---|
| A `review-passed` given while the PR targeted another base no longer counts after a retarget: not merged, label taken off, reason said on the PR | PASS | `core/test/merge.test.ts`, "merge gate: a retarget drops review-passed (#624)" |
| The tests reproduce the bug | PASS | With `core/src/merge.ts` from origin/main, 12 of them fail (below) |
| The gate reads the retarget from real GitHub events | PASS for `base_ref_changed` | Below, against PR #286 |
| `automatic_base_change_succeeded` read from a real event | BLOCKED | No PR with that event was found in the org; the name rests on GitHub's event list and a stubbed test |
| Typecheck, build and tests | PASS | Below |

## Without the fix

```
   × merge gate: a retarget drops review-passed (#624) > #624: base_ref_changed after a review made against another base: not merged, review-passed removed, the PR told why 9ms
   × merge gate: a retarget drops review-passed (#624) > #624: automatic_base_change_succeeded after a review made against another base: not merged, review-passed removed, the PR told why 1ms
   × merge gate: a retarget drops review-passed (#624) > #624: editing a comment posted before the retarget is not a new review 3ms
   × merge gate: a retarget drops review-passed (#624) > #624: a retarget between the review comment and the label is stale 1ms
   × merge gate: a retarget drops review-passed (#624) > #624: a retarget in the same second as the review comment is stale 1ms
   × merge gate: a retarget drops review-passed (#624) > #624: a retarget at a date that cannot be read is stale 2ms
   × merge gate: a retarget drops review-passed (#624) > #624: a retarget once before the review and again after it is stale 1ms
   × merge gate: a retarget drops review-passed (#624) > #624: a PR stacked on a branch merged in this same pass is not merged in that pass 1ms
   × merge gate: a retarget drops review-passed (#624) > #624: it waits also when gh reported a failure, which can come after the merge 1ms
   × merge gate: a retarget drops review-passed (#624) > #624: it waits when the refused parent's state cannot be read 1ms
   × merge gate: a retarget drops review-passed (#624) > #624: a retarget after the gate read the events, seen just before the merge, is not merged 1ms
   × merge gate: a retarget drops review-passed (#624) > #624: a base branch that cannot be read just before the merge is not merged 1ms
 Test Files  1 failed (1)
      Tests  12 failed | 61 passed (73)
```

## With the fix: typecheck (no errors), build, then `npm --prefix core test`

```
> tsc -p tsconfig.json --noEmit

 Test Files  50 passed (50)
      Tests  1417 passed (1417)
```

## The built gate reads against claude-hive PR #286 (read-only)

```
reviewPassed(): {"ok":true,"value":{"at":"2026-12-02T01:00:36Z","by":"tommykneeland","retargetedAt":"2026-12-02T01:00:31Z"}}
newestReview(): {"ok":true,"value":null}
```
