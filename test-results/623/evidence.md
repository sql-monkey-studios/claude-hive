# Evidence: hive-review reads a pinned diff

| Check | Result |
|---|---|
| `npm --prefix core test` | PASS: 50 files, 1399 tests |
| `npm --prefix core run typecheck` | PASS |
| `npm --prefix core run build` | PASS |
| The skill's two `sh` blocks, from the hive folder, against merged PR 622 with real `gh` | PASS: `HEAD` printed the PR's head, the 12 changed files listed, ended in `SAME` |

`core/test/review-skill.test.ts` runs the same blocks against a throwaway repo with a neighbouring PR branch: open and
merged PRs, a left-over review worktree, a rename, a file name git would quote, and a list that differs.

Not verified: the blocks on Windows (Git Bash), and a squash- or rebase-merged PR.
