# Proof for #626

Run in `core/` on the branch with `origin/main` merged in.

## `npx tsc --noEmit` and `npx vitest run`

```
tsc exit 0
 Test Files  50 passed (50)
      Tests  1467 passed (1467)
```

## `npx vitest run test/merge.test.ts`

```
 Test Files  1 passed (1)
      Tests  123 passed (123)
```

## The same tests against the merger as it was before this PR (`c0a5d51`)

```
 Test Files  1 failed (1)
      Tests  39 failed | 84 passed (123)
```

## Against real GitHub, read-only

The built merger ran one pass over the open PRs of claude-hive and match3, with every write refused and every
`review-passed` label taken off the input. It added a missing branch, and on match3 a protected feature branch.

```
tkneeland/claude-hive prs 3 bases main,no-such-branch-626 merged [] asked [] errors []
tkneeland/match3 prs 7 bases main,no-such-branch-626,261-spark-upgrade merged [] asked [] errors []
```

The REST `pulls?state=open&base=` read was run by hand and listed the open PRs. Deleting a ref that does not exist
answered `gh: Reference does not exist (HTTP 422)`, the text the merger treats as done.

Not exercised against real GitHub: retargeting a PR, deleting a real branch, posting the notices, and the exact text of a
refused delete (only its `HTTP 422` is relied on). The first stacked merge after release is the live proof.
