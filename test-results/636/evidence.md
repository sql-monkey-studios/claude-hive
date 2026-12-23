# claude-hive#636 evidence

macOS, Node 20, this branch before its rebase. `<tmp>` is a throwaway folder.

## Core checks (from `core/`)
```
npm run typecheck   -> tsc --noEmit, exit 0
npm test            -> Test Files 51 passed (51), Tests 1541 passed (1541)
npm run build       -> tsc, exit 0
```

## The new tests against the old source (67348b5 `core/src`, plus the fake Io's `killTree`)
```
Test Files  4 failed (4)
Tests       15 failed | 140 passed (155)
```
Failing: the daemon stop and drop cases, the reused-pid case, the drill case, the leftover-pass cases, the pass-end case
and every `io-tree.test.ts` case.

## Built core on real processes
A script outside the repo, signalling only processes it started. Every process is in its own group, as `claude` and its
tool shells are. In case 1 all but the runner ignore SIGTERM.
```
--- 1. daemon stop: stopAll on a real runner -> claude -> tool shell -> command
before        71769:alive 71770:alive 71771:alive 71772:alive
after stopAll 71769:gone 71770:gone 71771:gone 71772:gone
--- 2. a new runner finds an orphaned pass (hub not reachable, so it has no work);
---    home folder with spaces and a non-ASCII letter, start message with newlines and 6000 characters
before 72238:alive
log: session alice: ended a leftover pass (pid 72238) before starting
after 72238:gone
```

## Verdicts
| Criterion | Verdict |
|---|---|
| Stopping or restarting the daemon ends the pass's whole process tree (unix) | PASS |
| Same on Windows (`taskkill /T`, PowerShell process list) | decided by the CI `windows` job (`windows-daemons.sh` runs `core/test/io-tree.test.ts`) |
| Never two passes for one account on one machine | PASS (unit tests and case 2) |
| A test reproduces the orphan and passes with the fix | PASS |
