<!-- atlas-v3:testing:start -->
# Testing and proof of work

This document is the authoritative repository policy for verification commands,
acceptance evidence, and `PASS`, `FAIL`, `BLOCKED`, and `SKIPPED` verdict
semantics.

Run surface: **local + deployed**.

Read this guide while planning acceptance criteria, Definition of Done,
fixtures, and verification. Resolve the applicable commands and evidence rules
into each execution packet; implementation workers execute that packet without
rereading this guide.

## Commands

| Check | Command | Coverage | When | Status |
|---|---|---|---|---|
| typecheck | `npm --prefix hub run typecheck` | Hub TypeScript (web and server) | During implementation on hub changes and before PR | verified |
| test | `npm --prefix hub test` | Hub unit and server tests (vitest) | During implementation on hub changes and before PR | verified |
| build | `npm --prefix hub run build` | Hub production build | Before PR on hub changes | verified |
| scripts | `bash template/tools/agents/tests/all.sh` | Hive bash scripts, offline with gh stubbed | Run the affected test file during implementation; the full suite (about 15 min) before PR | inferred |
| root-tests | `for t in tests/*.sh; do bash "$t" \|\| exit 1; done` | Installer and template tests | Before PR on install.sh or template layout changes | inferred |
| dev | `npm --prefix hub run dev` | Local hub run surface | Manual checks of hub UI changes | inferred |

`verified` means the command ran successfully here. `inferred` means configuration names it but setup did not execute it. `unavailable` is an explicit gap.

## Evidence policy

- Repository-local proof-artifact root: `test-results`.
- Clear the entire proof-artifact root before capturing evidence for each work
  package. It intentionally contains only the latest work package's evidence.
- For UI screenshots and videos, use one directory per test name beneath the
  proof-artifact root. Rerunning a test replaces that test directory.
- Visual/browser behavior: screenshot for hub UI changes; video only when motion, timing, or a multi-step interaction cannot be proved by a still image.
- Integration and non-UI behavior: captured test output from the commands above when an artifact is needed beyond the command result.
- External integration: real-target smoke result on the deployed hub for deploy changes.
- Sensitive data: never store ntfy topics, Discord or GitHub tokens, or hub secrets; sanitize logs before storage.
- Any screenshot, video, test report, captured output, or other artifact cited as
  `PASS` evidence is saved beneath `test-results` and committed
  on the feature branch. The PR links to the committed path; it never describes
  an uncommitted local file as attached evidence.
- Screenshot is the default visual proof. Add video only when motion, timing, or
  a multi-step interaction is material and a still image cannot prove it. Do not
  require screenshots or video when the repository has no UI/browser surface.
- Failure-only diagnostics not cited as `PASS` evidence, such as large traces,
  may remain uncommitted when repository policy says so.
- A blocked or skipped check records the attempted command and raw failure.
- `BLOCKED`, `SKIPPED`, ambiguity, and worker self-report are never `PASS`.

Run formatting before lint review, avoid unrelated reformatting, and rerun
affected tests after automatic fixes. Give every real integration seam at least
one criterion against the real dependency. Name test accounts, seed data,
confirmation flows, and cleanup. Human-gated criteria name the prerequisite,
human action, expected result, and post-action check. Runnable work must be
startable and exercisable by a fresh context using committed instructions.

Use `PASS` when evidence proves the criterion, `FAIL` when observable behavior is
incorrect, `BLOCKED` when it cannot be observed or exercised, and `SKIPPED` only
for an approved exception with the attempted command and reason. Sanitize every
retained artifact before storage or sharing.
<!-- atlas-v3:testing:end -->

## Desktop call recorder (`game-recorder/`)

| Check | Command | Coverage | When | Status |
|---|---|---|---|---|
| recorder tests | `bash game-recorder/tests/run.sh` | The addon's GDScript in headless Godot 4.6, with a fake recorder and a fake hub on 127.0.0.1 | During implementation on game-recorder changes and before PR | verified |
| native check | `bash game-recorder/bench/export.sh macos`, then `game-recorder/bench/build/macos/call-recorder-bench.app/Contents/MacOS/call-recorder-bench --rendering-driver opengl3 -- check`, and again with `opengl3_angle` | The library in a window: segments, gaps, a resize, the main-thread cost, and the read-back route on ANGLE with an AMD card (about 80 s a run; needs a desktop and the library built in `addon/call_recorder/bin`). With `--headless`, only loading and the system's encoder, as CI runs it | When `native/`, `bench/check.gd` or how the addon hands over the picture changes | verified on macOS |
| sample export | `bash game-recorder/sample/export.sh macos\|windows\|linux\|web` | The sample game exports with no `ERROR` line; macOS, Windows and Linux need their library built in `addon/call_recorder/bin` | When the addon, the sample or a preset changes; CI runs all four | verified |

Automated tests and agent runs never point a test or a sample at the real hub: the sample takes
`-- hub=http://127.0.0.1:<port>`, and its bench uploads only to itself. The plan's check V2 is a person's live call: the
person running V2 starts the sample without `hub=`, and the sample then uses the real hub.
