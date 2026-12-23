# Desktop call recorder for studio games: technical plan (issue #640)

Status: **built.** Planned at `f616519`, 2026-12-23; the code of steps 2 to 8 is on the ticket's branch. Measurements
from both systems are in §1. Still open: a run on a PC with only integrated graphics, and the live call check (V2).

The contract is issue #640. The hub's side and the consent rules come from `docs/hub/call-recorder.md` ("Screen
recording (#536)") and `docs/plans/536-call-telemetry.md` Part II. This plan does not restate them.

## 1. The choice

**A small native extension (GDExtension) that copies the picture without blocking and encodes H.264 MP4 with the
system's own encoder:** AVFoundation/VideoToolbox on macOS, Media Foundation on Windows. Consent, segments, upload and
retries are GDScript, as in match3's `CallScreen.gd`. **The hub needs no code change**, no more disk and no bigger machine.

| Candidate | Result | Verdict |
| --- | --- | --- |
| **System encoder in an extension** | 0.23 to 0.57 ms on the main thread per captured frame (15 a second); about 0.7 to 2.6% of one core on the encoder thread; 215 KB library (arm64); 500 to 524 kbit/s | **chosen** |
| Bundled encoder (libvpx, x264) | For the same 12 s clip: VP9 1.7 s CPU, x264 1.7 s, VP8 16.8 s, against 0.08 s for VideoToolbox. Still needs the same native readback, adds a library per platform, and x264 is GPL | rejected |
| JPEG frames | 21 to 73 KB a frame at 854x480: 19 to 65 MB a minute at 15 fps, against the hub's 6 MB segment limit. It fits only at about 1 to 4 fps. Turning it into video would put an encoder on the hub's 2 shared CPUs and 512 MB. Uses Godot's blocking readback | rejected |

### Measurements with the committed bench (W0, 2026-12-23)

`game-recorder/bench/` at `9268553`: 1600x900 window, Compatibility renderer, 3 runs of 8 s for each line. "Per capture" is
the recorder's main-thread time for each captured frame, the worst of the light and heavy loads shown.

| System, driver, graphics | Extension, mean | Extension, p99 | Extension, worst after warm-up | `get_image()`, mean | Result |
| --- | --- | --- | --- | --- | --- |
| Windows, OpenGL, GTX 1650 Ti, software H.264 | 0.42 to 0.49 ms | 0.58 to 0.62 ms | 0.65 ms | 1.49 to 2.21 ms | PASS |
| Windows, OpenGL, GTX 1650 Ti, hardware H.264 | 0.45 to 0.52 ms | 0.68 to 0.76 ms | 0.84 ms | - | PASS |
| macOS, OpenGL, Apple M1, software | 0.30 to 0.35 ms | 0.57 to 0.63 ms | 0.90 ms | 0.95 to 1.26 ms | PASS |
| macOS, ANGLE, Apple M1, software | 0.29 to 0.38 ms | 0.53 to 0.81 ms | 0.91 ms | 7.50 to 11.53 ms | PASS |

- Windows 10.0.26300, i7-10750H, Godot 4.6.2, run by a member's session; full tables on issue #640. No frames were dropped.
  Encoder thread: 0.8 to 1.6% of one core.
- **Warm-up.** The worst capture while warming up was 38 to 49 ms on Windows, against under 1 ms afterwards. That is the
  first-start cost TD4 expects: it is paid once, when the tester ticks the box.
- **Windows files put `moov` after `mdat`** (macOS puts it first). The hub serves every segment with `Range`, which is
  what a browser needs to read the index at the end. Playing one in a browser is part of V2.
- Integrated graphics (Intel UHD on the same laptop, chosen by Windows' per-program setting), later that day: all four
  limit rows pass (`test-results/640/windows/results-integrated.txt`).

### AMD cards under ANGLE (#659)

The numbers above hold for the cards they were taken on. On an AMD card under ANGLE, mapping the pixel buffer makes the main
thread wait for everything the card has queued, so a large window looked like a slow computer. There the recorder now reads
through shared memory; the cause, the choice and these measurements are in
[`659-recorder-large-window.md`](659-recorder-large-window.md) (AMD Radeon Pro 5300M, ms on the main thread per capture,
from its scratch build; the built code's own runs are in `test-results/659/`):

| Window, load | Per capture, pixel buffer (1.0.0) | Per capture, shared memory (1.1.0) | Worst, shared memory | Worker's lock |
| --- | --- | --- | --- | --- |
| 640x360, none | 3.77 | 0.26 | 68.0 (first start) | 1.97 |
| 1280x720, none | 9.30 | 0.22 | 0.5 | 6.97 |
| 3584x1958, none | 4.83 | 0.28 | 1.2 | 6.29 |
| 3584x1958, load 400 | 23.13 | 0.34 | 1.3 | 0.53 |
| 3584x1958, load 900 | 52.60 | 0.31 | 1.4 | 0.53 |

### Measurements on macOS with the spike (candidate evidence)

MacBook, Apple M1, macOS 26.6.2, Godot 4.6.2, Compatibility renderer, 1600x900 window, vsync off, recording 854x480 at
15 fps and 500 kbit/s. Every run used the same exported release app: three runs of 6 s per cell, shown as the range of the
three. "Per capture" is all the recorder's main-thread time divided by the number of captured frames, for both methods.

| Driver, GPU load | Mean frame, no recording | Mean frame, extension | Extension, per capture (worst) | Godot `get_image()`, per capture (worst) |
| --- | --- | --- | --- | --- |
| OpenGL, light | 10.2 to 11.0 ms | 10.9 to 11.0 ms | 0.23 to 0.26 ms (1.1) | 0.90 to 1.01 ms (1.9) |
| OpenGL, heavy | 15.5 to 15.8 ms | 13.9 to 15.5 ms | 0.24 to 0.29 ms (1.2) | 0.92 to 1.24 ms (2.0) |
| ANGLE, light | 14.9 to 17.0 ms | 14.8 to 16.4 ms | 0.48 to 0.57 ms (2.2) | **5.75 to 7.75 ms (35.6)** |
| ANGLE, heavy | 21.4 to 22.9 ms | 16.6 to 21.9 ms | 0.33 to 0.54 ms (2.1) | **12.4 to 12.9 ms (18.5)** |

- Frame time varies more between runs than between modes, so this shows no measurable slowdown. It does not prove there is none.
- Waiting two frames before calling `get_image()` did not help on ANGLE (7.9 and 13.1 ms).
- Runs capped at 60 fps had an uneven baseline (p99 41 to 96 ms with **no** recording), so they prove nothing about 60 fps
  pacing. V3 must repeat that check with a steady baseline.
- **Hitches.** Earlier runs showed one capture of 60 to 84 ms at the first start on each driver (TD4). One of the six ANGLE
  extension runs here had a single 151 ms frame that was not inside the recorder's calls; its cause is unknown. V3 looks for both.
- No frames were dropped. The recorded pictures were viewed on both drivers: right way up, right colours.
- These numbers are the spike's; the committed bench's are above.
- Invalidated by: a Godot upgrade, a change of renderer or driver, or a change to size, frame rate or readback code.

### Checks with the built addon (2026-12-23)

- **V8: PASS on a simulated 3 Mbit/s uplink.** An upload did not raise the median ping and raised the p99 by 10.7 ms;
  segments held past the cap were sent and stored (`test-results/640/v8/`).
- **V3: BLOCKED on this Mac.** With recording off and the sample capped at 60 fps, the p99 was 58 to 93 ms, so no run had
  the steady baseline V3 asks for (`test-results/640/v3-macos/`). The plan's rule applies: another machine is used.
- **V3: BLOCKED on Windows too, by the same rule.** The p99 with recording off was 24.5 to 25.1 ms against the 20 ms
  allowed. Off and on did not differ: mean 16.67 ms both, p99 24.93 and 25.01 ms, no frame over 33 ms in 18005 frames
  each (`test-results/640/windows/v3.txt`). The rule stands as written; these numbers are what is known.
- **Windows record and upload** worked, and a frame's clock matched the hub's time for it to within 0.1 s
  (`test-results/640/windows/`).

## 2. Facts this rests on

- **F1.** All three games use Godot 4.6 and the Compatibility renderer, so `RenderingDevice`'s async readback does not
  exist for them.
- **F2. PickFight and Derelict set `gl_compatibility/driver.macos="opengl3_angle"`**; match3 uses the default. On ANGLE,
  calling the macOS OpenGL framework crashes the game. Loading every GL function through the `eglGetProcAddress` that Godot's own
  binary exports works, and is present in the release template for arm64 and x86_64.
- **F3. The Windows release template does not export `eglGetProcAddress`.** Windows uses native OpenGL by default and
  ANGLE only for some devices or as a fallback. There the recorder reports "not available" (TD5).
- **F4.** `ViewportTexture.get_rid()` gives native handle 0 and a black video. The handle must come from
  `RenderingServer.viewport_get_texture(viewport_rid)`.
- **F5.** Derelict renders at 640x360 with `stretch/mode="viewport"`, so the source size is the viewport texture's size, not
  the window's. Godot 4.6's `get_texture().get_size()` does not give that size under stretch mode `canvas_items` (it applies
  the stretch scale once more), so the addon takes the root's visible rect times its stretch scale.
- **F6.** The macOS encoder's file starts with `ftyp`, has `moov` before `mdat`, and a key frame every 2 s. The hub already
  types it as MP4 and serves it with `Range`.
- **F7.** An ad-hoc-signed universal export with the library passes `codesign --verify --deep --strict` and runs; Godot adds
  the `disable-library-validation` entitlement itself. PickFight already ships two extensions this way.
- **F8.** Godot's `HTTPRequest` has no upload speed limit.
- **F9.** The hub takes one segment every 20 s per client (burst 4), refuses an `at` over 10 minutes old, and takes a segment
  that began before the close for 3 minutes after it.
- **F10.** The hive picks its own releases by `^v\d+\.\d+\.\d+`, so a tag `call-recorder-v1.0.0` is ignored by it.

## 3. Technical decisions

- **TD1. Where it lives: `game-recorder/` in this repo.** `addon/call_recorder/` (GDScript and the `.gdextension` file),
  `native/` (C++/Objective-C++), `sample/` (the Godot project), `tests/`, `README.md` (the "add this to a game" guide).
  This does not break ADR 0001: that is about hive tooling, and a game team chooses to add this library. A game pins a version
  and a sha256 in a fetch script, like PickFight's `tools/fetch_sentry.sh`. Binaries never enter git.
- **TD2. The native class is small:** `start(folder, w, h, fps, kbps) -> bool`, `capture(texture_handle, src_w, src_h)`,
  `poll() -> Array`, `stop()`, `stats()`. It names and rotates its own files; `poll` hands back finished segments as
  `{path, at, dur, bytes, error}`.
  - **GL loading.** `start` asks the running game, not the project setting, which driver is active (the adapter's API version string names
    ANGLE), loads functions the matching way, and answers false if any is missing or in doubt. The wrong choice crashes.
  - Capture runs on `RenderingServer.frame_post_draw`: scale on the GPU with a blit, read into one of three pixel buffers (on an AMD
    card under ANGLE, shared memory instead, #659), add a fence. `poll()` never waits: it takes a buffer only once its fence has passed. No free buffer means a dropped frame.
  - All changed GL state is put back. The copy keeps the picture's shape: fit within 854x480, even width and height.
  - Encoding and file writing are on one worker thread with a queue of 4 frames; a full queue drops the frame.
  - Frame times are real elapsed times, so dropped frames never shift the clock.
  - Windows: `IMFSinkWriter`, H.264 in MP4, with hardware encoders off at first (the small picture is cheap in software, and
    it leaves the player's streaming encoder alone). W0 measures both.
  - Only thread models where the main thread renders are supported; otherwise `start` answers false.
- **TD3. Segments.** 60 s, 15 fps, 500 kbit/s, no audio track. A timer on the worker thread ends each segment, not the drawing
  signal, because Godot stops drawing a minimized window. The worker opens the next file before closing the last. `at` is the wall
  clock at the segment's first frame; `dur` runs to its last frame plus one frame interval. With no frame for 2 s the
  segment is closed, and the next frame opens a new one, so minimized time is a gap. A file over 6 MB is dropped.
- **TD3a. Files** go in `user://call_recorder/<random id>/`, one folder per running game, so two copies on one computer never touch
  each other's. The folder's time stamp is refreshed every minute. At **game** start, folders untouched for an hour (a crash) are deleted.
- **TD3b. What happens to footage:**

  | Event | Current segment | Waiting segments | Hold |
  | --- | --- | --- | --- |
  | Stop, or the box unticked | finished and uploaded | uploaded | kept until the round or call ends |
  | The call ends or the tester leaves it | finished and uploaded | uploaded | released |
  | 404 or 410 | deleted | deleted | released |
  | 507 | deleted | deleted | released |
  | Too slow (TD6) | finished and uploaded | uploaded | kept |
  | The game quits | deleted | deleted | - |

  While segments remain after a call, the badge area says "uploading, N left", so a tester knows not to quit yet.
  Each file is deleted once uploaded or given up on. Stop means "record no more", as in match3; a tester who wants footage gone asks
  a member, who deletes it at once.
- **TD4. The first-start hitch** is taken when the tester ticks the box, by a warm-up that copies and encodes a **blank texture the addon
  makes itself**, and deletes the file at once. The game's picture is never passed to `capture` before both consents exist.
- **TD5. Not available** (macOS older than the library supports, ANGLE on Windows, no Media Foundation as on Windows N, headless server, web, Linux): the box is disabled with
  "screen recording isn't available on this computer". Game state still works. A missing library makes Godot print errors, so
  Linux gets a small stub library, and the README tells a game to exclude the `.gdextension` from its web export. CI exports the
  sample for both and fails on any `ERROR` line.
- **TD6. The slow-machine fallback.** Each 5 s window is "over" if capture averages more than 2 ms per captured frame, if over 20% of
  captures are dropped, or if a GPU timer query around the scaling copy averages more than 2 ms (skipped where the
  driver has none). One window over: go to 7 fps. The next also over: stop the video with "screen recording stopped: this computer
  is too slow". It never goes back up in that session. A slow game alone does not trigger it.
  - **GPU timer, as built.** Desktop OpenGL only. On ANGLE it is not used: on the Metal backend of an Apple M1 the query
    around the copy read the game's own GPU time (0.4 ms idle, 27 to 29 ms under the bench's heavy load, with or without a
    flush around it), which would stop the video for a busy game. On macOS's own OpenGL it reads 0 there, so it never counts.
    Still open: reading `gpu_us` and `gpu_timed` (the stats line of `-- check`) on integrated graphics, under a heavy game,
    for the same fault.
  - **Encoder CPU.** Not judged (the limit stays 0), decided after W0. An encoder that cannot keep up fills its queue of 4
    frames, and the dropped frames already count against the 20% rule. A CPU limit would measure less: on Windows
    `encoder_cpu_us` counts the recorder's own thread only, not Media Foundation's. W0's encoder thread used under 2% of one core.
- **TD7. Upload.** A thread sends HTTP/1.1 over `StreamPeerTLS` (certificate checked) in 4 KB pieces, at most 1 Mbit/s. That is twice
  the video rate, so a backlog clears. `sentAt` is taken just before the headers go out. One upload at a time.
  The hub can answer before the body is sent, so the client checks for an answer between pieces and stops sending when one arrives.
  Timeouts: 10 s to connect, 90 s in all.
- **TD8. Holding for a round, and the queue.** The game may call `hold_uploads(true)`. During a hold at most 2 finished segments wait;
  when a third is ready, the oldest is sent at the limited speed. A session's first segment is always sent at once: the call notes only link
  sessions that have a stored segment when they are filed. With or without a hold, at most 4 segments wait in all (the oldest is dropped)
  and one older than 9 minutes is dropped. The hold is released when the call ends. The worst case then is one in flight, two waiting and the
  current one: about 2 minutes at full size, inside the hub's 3-minute grace with room for one retry. Several testers behind one
  router share the hub's rate limit and may still lose their last segment; the docs say so.
- **TD9. Answers and retries follow match3's `CallScreen.gd`** (`decide`, back-off 5 to 60 s, drop after 2 minutes of failing,
  `Retry-After`, 404/410 stop and block until the call ends, 507 stop but game state continues). A held segment's 2 minutes
  start at its first try.
- **TD10. Consent and marks.** The addon supplies the exact label "Also record the game screen (only the game, no sound)", an
  unticked state that is never saved, and a `● REC` badge with Stop (the dot is drawn, not a glyph).
  The badge is on by default; a game may hide it only if it shows its own mark and Stop button. A ring marks the pointer while
  recording (not while the mouse is captured, #659), because the system pointer is not in the picture. Recording needs both
  a confirmed call and the ticked box. The box is cleared when the call ends. Each start makes a new random 32-hex session id.
- **TD11. The game's API:** `CallRecorder` node with `available()`, `set_consent(bool)`, `call_confirmed(code, player)`,
  `call_ended()`, `stop()`, `hold_uploads(bool)`, and signals `recording_changed`, `status_changed`. It logs `seq`, `at`, status and
  action, never the code or session id.

## 4. Steps

1. **W0: measure Windows (gate, human).** Build the spike's Windows half and a double-click bench; CI builds it and uploads it as
   an artifact. A member with a Windows PC and a real GPU runs it, and one run is on a PC with only integrated graphics. It prints the §1 table for no recording, `get_image()`, and the
   extension with software and hardware H.264, with the encoder's CPU time. Add the results to §1.
   - **Pass:** mean at most 1 ms per captured frame, 99% of captures under 3 ms, no measurable frame-time change, and the file
     plays and seeks in a browser (where its `moov` sits is recorded). Go on.
   - **Fail:** stop and bring the numbers back; do not switch method silently.
   - A CI runner has no real GPU, so its frame times do not count.
2. **Native library:** macOS (universal, minimum 11.0) and Windows (x86_64), with `godot-cpp` pinned by commit.
3. **Addon in GDScript:** state and consent, segments, answers, throttled upload, hold, fallback. Every outside part (clock, native
   recorder, transport) can be faked.
4. **Offline tests** in headless Godot, with a fake recorder and a local fake hub.
5. **Sample game:** draws a large wall clock, has the code field, box, badge and a "hold" switch, and a bench mode.
6. **CI:** `.github/workflows/game-recorder.yml`, on `game-recorder/**` only: tests on Linux, builds on macOS and Windows,
   sample exports for all four targets. A `call-recorder-v*` tag publishes the zip and its sha256, not marked as the latest release.
7. **Hub test:** one test that a real desktop MP4 (a few KB, sample picture only) is stored, joined and served with `Range`.
   `call-screen.ts` changes only if this finds a fault.
8. **Docs:** `docs/hub/call-recorder.md` (desktop games), `game-recorder/README.md`, `README.md`, and glossary entries for
   "recording session" and "segment".
9. **Live checks** V2 and V3 on both systems, then the PR.

Steps 3 and 4 do not depend on W0. Step 2's Windows half does.

**In scope:** `game-recorder/**`, the new workflow, `docs/hub/call-recorder.md`, `docs/agents/testing.md` (the new test command), `hub/test/`, `README.md`, `GLOSSARY.md`,
this plan, `test-results/`.
**Not in scope:** changes in game repos (match3#409, pickfight#1412, derelict#790). PickFight's ticket measures online delay
with a host and two joiners; this plan measures round-trip time (V8). Also out: the browser recorder, Linux recording, sound,
a hub player page, notarization, hive rules.

## 5. Verification

Run surface: local and deployed hub. Evidence goes in `test-results/640/`, with no call codes, tokens or real call footage.

| ID | Done-when item | Check | Expected | Redo if |
| --- | --- | --- | --- | --- |
| V1 | Method and measurements from both systems | §1, plus W0 | macOS rerun with the committed bench; Windows added; W0 passes | see §1 |
| V2 | Sample records and uploads on both, within a second (**human-gated**) | In a real call, run the exported sample on each system for 3 minutes, saying the clock aloud each minute. Open the notes link at those times in Chrome, and once each in Safari and Firefox | the clock in the video is within 1 s of the spoken time; seeking works; footage is deleted afterwards | native, segment or upload code |
| V3 | Frame time cost, not felt at 60 fps | Sample bench on each system with a steady 60 fps baseline: 5 runs each of 60 s, off and on, OpenGL, and ANGLE on macOS, across a segment change and an upload | mean and p99 rise by at most 0.5 ms and 2 ms; no added frame over 33 ms after warm-up. "Steady" means p99 under 20 ms with recording off; without that the result is `BLOCKED`, and another machine is used | capture, encoder or upload code |
| V4 | Offline tests | `bash game-recorder/tests/run.sh` (headless Godot), in CI | segments and `at`/`dur`; retry and back-off; 404, 410, 413, 429, 507; box unticked at start, after a call and after restart; the game's texture is never captured without both consents; every row of TD3b; minimized window; 410 and 507 sent before the body is read; hold and its cap; first segment sent during a hold; queue cap and 9-minute age; a call ending with a full hold, one upload in flight and one retry; Stop during a hold; GL loader refused; speed limit; badge visible whenever recording; 7 fps then stop; not-available cases | addon code |
| V5 | Hub takes the file | `npm --prefix hub test`, `run typecheck` and `run build` | pass | hub or encoder settings |
| V6 | Only the game, no sound | `ffprobe` on a segment; another window placed over the sample while recording | one video stream; the other window is absent | capture code |
| V8 | Uploads do not cause lag | Ping the hub every 100 ms for 2 minutes on a link limited to 3 Mbit/s up, with and without an upload | median rises by at most 10 ms and p99 by at most 30 ms; a held round sends only the first segment until the cap is reached; the over-cap case is measured too | upload code |
| V7 | Docs cover desktop | read `docs/hub/call-recorder.md`; follow the README guide in an empty project | the empty project records | API changes |

**Human prerequisites.** W0, V2 and V3 need a member with a Windows PC with a GPU. V2 needs a real call: a member runs the recorder and
says the times; afterwards delete the footage from the manage page and confirm its link answers 404.

## 6. Risks, rollout and security

- **Windows** was the main risk, so W0 came first. Integrated-only graphics is still unmeasured.
- **Macs with two graphics chips** (Derelict's stalls) cannot be tested on this M1; derelict#790 tests one before shipping.
- **A Godot upgrade** could stop exporting `eglGetProcAddress`. `start` then answers false and the box is disabled; the README says to
  rerun the bench after an upgrade.
- **Rollout:** merging changes nothing for players; each game opts in through its own ticket. **Rollback:** a game pins the previous
  version or leaves the library out. The hub does not redeploy unless `hub/**` changes; a test-only change there does
  trigger a harmless deploy.
- **Security:** the library reads only the game's own texture and needs no screen-recording permission. It uploads only to the
  configured hub over checked TLS. Games pin the sha256 of a binary built in public CI. `godot-cpp` is MIT; its notice ships in the zip.
- **Cost:** none added. The existing limits (2 GB a call, 8 GB in all) still apply.

## 7. Red-team

Required: uploads run during online play and send footage over the network (`docs/agents/planning.md`).

- **Cycle 1: FAIL**, two blockers, both fixed above: the warm-up could have captured the game before consent (TD4), and waiting
  footage was both deleted and uploaded on stop (TD3b). All 12 advisories were taken: per-capture numbers, minimized
  window, early hub answers, a lag check (V8), badge on by default, Linux and web exports, a committed bench, GPU cost, pointer ring,
  two copies of a game, Windows file layout, hub build.
- **Cycle 2** (a second fresh reviewer): **PASS**, no blockers. All 12 of its advisories were then folded in (TD2, TD3b, TD5, TD6, TD8, V3, V4,
  V8). Those last edits were not reviewed again.
