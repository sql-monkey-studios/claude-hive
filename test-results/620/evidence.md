# Evidence: the merge gate merges only the reviewed head

Local, node 20 on macOS, 2026-12-22.

## Reproduction on the old gate (V1, V2)

New tests in `core/test/merge.test.ts` run against the old `merge.ts`: 27 failed, 26 passed. Among them:

```
x a head committed before the label but pushed after the review is stale
    expected { kind: 'merge' } to match object { kind: 'stale' }
x an author cannot pass their own PR, with a findings comment of their own naming the head
x an author cannot pass their own PR, with no findings comment
x the triagemaster's own PR passes with its findings comment, and not without
```

The parser tests (V4) were written before `reviewedHead` but first run after it.

## Final run (V1 to V6)

- `npm --prefix core test`: 49 files, 1388 tests passed
- `npm --prefix core run typecheck`: exit 0
- `npm --prefix core run build`: exit 0

## Real GitHub answers, read only (V7)

The built `githubReads` and `judge` against two merged PRs. The "Head:" line was added to the real comment in memory only.
The merger account was set to each PR's author.

```
#621 author tommykneeland reviewPassed {"at":"2026-12-22T22:26:43Z","by":"tommykneeland"}
#621 newestReview {"head":null,"at":"2026-12-22T22:26:42Z"}
#621 judge with its head: {"kind":"merge","sha":"39c430d204d68e8f2a4924c5b2aa0b147a1290e9"}
#621 judge with another head: {"kind":"stale","sha":"39c430d204d68e8f2a4924c5b2aa0b147a1290e9","why":"the review by tommykneeland is of bbbbbbbb, not of head 39c430d2"}
#615 author sam-mule-schantz reviewPassed {"at":"2026-12-22T21:44:13Z","by":"tkneeland"}
#615 newestReview {"head":null,"at":"2026-12-22T21:44:12Z"}
#615 judge with its head: {"kind":"merge","sha":"35d1531861ab513862553061f868ca6d3844124c"}
#615 judge with another head: {"kind":"stale","sha":"35d1531861ab513862553061f868ca6d3844124c","why":"the review by tkneeland is of bbbbbbbb, not of head 35d15318"}
```

## Not yet proven (V8)

The first PR merged by the release that carries this change: its `[HIVE-REVIEW]` comment's `Head:` equals the merged head.
