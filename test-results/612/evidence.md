# Issue #612: evidence (2026-12-22, node v20.20.2)

Red before the skill edit: the new guard test failed (1 failed, 91 skipped).

## core: npm run typecheck
```

> claude-hive-core@2.0.0-alpha.0 typecheck
> tsc -p tsconfig.json --noEmit

exit=0
```

## core: npm test
```
   ✓ the launcher (plugin-member/bin/decide-confirm.mjs) > with no release, or one that fails or lacks decide-confirm, a decide-looking call asks (deny where an ask may not stop the member) 304ms

 Test Files  49 passed (49)
      Tests  1352 passed (1352)
   Start at  16:56:46
   Duration  5.32s (transform 2.59s, setup 0ms, collect 8.25s, tests 8.08s, environment 13ms, prepare 5.37s)

exit=0
```

## core: npm run build
```

> claude-hive-core@2.0.0-alpha.0 build
> tsc -p tsconfig.json

exit=0
```
