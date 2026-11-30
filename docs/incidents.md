# Hive incident log

One line per incident (hive.md rule 31). Newest family last. Dates are when the incident was seen or filed (ET dates
match the issue). Every fix PR carries a regression test or drill that reproduces the incident; tests live in
`template/tools/agents/tests/` (or `tests/`, `hub/test/` where noted). A repeat in a family gets a p1 root-cause
ticket, not another patch (rule 31), and is added here citing every earlier row.

| Date | Symptom | Root cause | Fix PR | Test or drill |
|---|---|---|---|---|
| **Review gate and automerge** (#12, #78, #118: root-cause fix was the positive `review-passed` gate) | | | | |
| 2026-10-22 | #12: auto-merger merged a green PR while the reviewer pass was still running; 4 bugs shipped | gate was negative (`review-blocked` added only after findings), so unreviewed looked like passed | none (positive `review-passed` gate already in template; closed 11-26) | `tests/conflict-risk.sh` |
| 2026-11-21 | #78: automerge merged a conflict-risk PR the TM should merge by hand | guard read only the PR's labels (the label sat on the issue) and counted the author's own `review-passed` | #112 | `tests/conflict-risk.sh` |
| 2026-11-27 | #118: TM-authored conflict-risk PRs could never merge (deadlock) | #112's no-self-pass rule had no TM exception | #139 | `tests/conflict-risk.sh` |
| 2026-11-29 | #217: a push after `review-passed` still merged (automerge, ship); automerge merged hive-file edits when the file read failed | label presence was the whole check, merges were not bound to a head, the hive-file gate read failure counted as "not a hive edit" | #221 | `tests/automerge-gates.sh` |
| 2026-11-29 | #218: the stack merger (claude-hive, studio repo) merged on weaker rules: ticket-only conflict-risk, TM's own pass with no findings comment, zero checks, hive-file edits | `hive-automerge-stack.sh` was a bespoke jq copy of the gate | #221 | `tests/automerge-gates.sh`, `tests/watchdog-stack.sh` |
| **TM liveness** (#58 queue epic, then #77, #129, #154, #155, #185, #214, #215: eight incidents, #185 is the root-cause ticket; #214 and #215 are the red-team #191 findings on it) | | | | |
| 2026-11-21 | #77: peers ASKed why a live TM's beacon was stale | beacon resends hourly (change-only gate), rule 27 judged stale at 30 min | #111 | `tests/pace-governor.sh` |
| 2026-11-27 | #129: silent TM kept the role 75 min | viability used the beacon staleness (60+15 min); no free liveness signal | #146 | `tests/beacon-channel.sh`, `tests/voice.sh`, `hub/test/voice.test.ts` |
| 2026-11-27 | #154: silent TM held the role up to 6h, nobody triaged or reviewed | `hive_viable` only checked a beacon under `offline_hours` | #163 | `tests/silent-tm.sh` |
| 2026-11-27 | #155: TM beacon went silent at the 70% daily send cap; peers read it as down | HELLO/USAGE dropped at the cap with no other liveness signal | #161 | `tests/msg-quota.sh` |
| 2026-11-29 | #185: hub and machines named different TMs (offline machine shown as TM) | hub `triagemaster()` and scripts' `hive_viable` were two different rules | #190 | `tests/tm-liveness.sh` + `tm-liveness-vectors.json`, `hub/test/tmliveness.test.ts`, `tests/hive-failover.sh` |
| 2026-11-29 | #214: a lower account that lost its hub relay but kept ntfy elected itself while the hub and a higher account agreed someone else held TM (two triagemasters) | the holder with a fresh relay sent no channel TICK, its beacons were hub-only, and a stale-relay machine ran the local rule on an aged `peer-ticks.txt` | #223 | `tests/tm-split-brain.sh`, `tm-liveness-vectors.json` (#214 cases), `hub/test/tmliveness.test.ts` |
| 2026-11-29 | #215: a crash-looping headless `claude -p` (exits at once) kept the TM lease and role; nothing triaged or merged | the tick proved only the bash watcher and a wrapper-refreshed `.tm-pass-start`, never that claude ran | #223 | `tests/tm-dead-session.sh`, `hub/test/health.test.ts`, `hub/test/parse.test.ts` |
| 2026-11-29 | #227: on Windows a crash-looping `claude -p` kept the TM lease; `hive-keepalive.ps1` never wrote `.tm-pass-short` / `.tm-pass-start`, so the #215 fix (bash wrapper only) never saw it | the pass bookkeeping lived inline in `hive-at-headless.sh`, so the ps1 path had no copy of it | this PR | `tests/tm-dead-session.sh` (section 8: shared `hive-pass.sh`) |
| **Stalls and idle machines** | | | | |
| 2026-11-27 | #123: stalled PRs, ASKs and workers found only when the owner asked | stalls were reported nowhere unprompted | #170 | `tests/stalls.sh` |
| 2026-11-29 | #184: machines idled: stale data read ON_PACE, no weekly BEHIND, 0 workers when AHEAD, ready count ignored the stack | pace governor had no UNKNOWN state, no weekly BEHIND, no worker floor, per-repo ready count | #189 | `tests/pace-governor.sh`, `tests/pace.sh`, `hub/test/pace.test.ts` |
| 2026-11-29 | #216: a headless-only machine sat at 0 workers with ready tickets (red-team #191) | the pace floor's ready count was refreshed only by an interactive status line; the beacon, supervisor and watchdog never ran the refresh, so it aged out to 0 | #222 | `tests/pace-ready-headless.sh` |
| **Machine safety** | | | | |
| 2026-11-29 | #226: on Windows a CRLF checkout broke every daemon, the only trace a line in `*-supervisor.err` (red-team #191) | install.sh only printed the .gitattributes advice, and the Windows scripts and hive-join.sh never checked hive-env.sh for CR | this PR | `tests/crlf-gitattributes.sh` |
| 2026-11-28 | #176: 25 bash stack-overflow crashes, then the Mac froze and needed a reboot | runaway recursion in process-tree walkers | #187 | `tests/tree-depth.sh`, `tests/selftest.sh` |
| 2026-11-29 | #175: daemon switched a shared checkout to `main` under a working session | daemons (automerge, `hive-stack.sh checkout`, watchdog) ran git in a checkout they did not own | #186 | `tests/checkout-safety.sh` |
| 2026-11-29 | #208: every hive install into pickfight failed its agent_scripts_stay_portable scenario | `hive-install-watchdog.sh` (and `hive-install-macos.sh`) called osascript with no `command -v` guard; the hive had no copy of the games' portability rules | #210 | `tests/portable.sh` |
| 2026-11-29 | pickfight #1349: the hive reinstall failed pickfight's doc_paths_point_at_real_files_803 scenario | `docs/agents/hive.md` cited claude-hive's own `docs/incidents.md` and `docs/hub/voice-protocol.md`, which a game does not have | this PR | `tests/doc-paths.sh` |
| **Hub** | | | | |
| 2026-11-29 | #219: a crash-looping daemon (merger, voice runner) backed off up to 30 min with the hub light green (red-team #191) | `HealthFacts.backoff` was typed but nothing filled it: the supervisor wrote only a status file and the beacon did not carry it | #222 | `hub/test/health.test.ts`, `hub/test/parse.test.ts`, `tests/beacon-backoff.sh` |
| 2026-11-29 | #92: hub Hive settings (reset-day spend, offline hours, ready tickets) could not be edited by a studio member, while the triagemaster order could | settings, limits and auto-file were gated on one hardcoded studio owner, the order and stack on any member; fixed on main by #117 and #130 (every roster member), still no test on the web side | #117, #130 (test #194) | `hub/test/settings-web.test.ts`, `hub/test/studio.test.ts` |
| **Triage** | | | | |
| 2026-11-29 | #205: wake loop on derelict, `UNTRIAGED` fired on every poll for ~14 issues labelled high/medium/low | the watcher and `hive-tm-check.sh` each kept their own copy of the priority-label list and the untriaged rule, so a label migration (#132, #197) could fix one and leave the other | #212 | `template/tools/agents/tests/untriaged.sh` |
