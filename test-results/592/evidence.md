# Issue #592: evidence (2026-12-22)

Image: ubuntu-latest = ubuntu-26.04, mkdir (uutils coreutils) 0.10.0.

## mkdir race (https://github.com/sql-monkey-studios/claude-hive/actions/runs/51174053958)
```
mkdir: both callers succeeded in 725 of 2000 races
noclobber: both callers succeeded in 0 of 2000 races
```

## voice.sh looped before the fix (https://github.com/sql-monkey-studios/claude-hive/actions/runs/51168212449)
26 of 1574 runs failed. All 26 kept scratch folders logged two stub processes on one slot number.
```
rounds=46 width=1 failed_runs=1
rounds=45 width=6 failed_runs=1
rounds=46 width=1 failed_runs=0
rounds=46 width=1 failed_runs=1
rounds=46 width=1 failed_runs=0
rounds=44 width=6 failed_runs=6
rounds=46 width=1 failed_runs=0
rounds=45 width=6 failed_runs=5
rounds=45 width=6 failed_runs=5
rounds=45 width=6 failed_runs=7
```

## voice.sh looped with the fix (https://github.com/sql-monkey-studios/claude-hive/actions/runs/51174982156)
0 of 810 runs failed (width 6 only, the setting that failed most before).
```
rounds=27 width=6 failed_runs=0
rounds=27 width=6 failed_runs=0
rounds=27 width=6 failed_runs=0
rounds=27 width=6 failed_runs=0
rounds=27 width=6 failed_runs=0
```

## The new check, red then green (macOS, Node 20)
```
old mkdir claim:  FAIL racy mkdir (issue #592): two stub runs take two slots: got '1', want '2'
                  voice: 1 failed, 100 passed
noclobber claim:  voice: 101 checks passed
```
