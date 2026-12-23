# The call recorder must not give up on a large window: technical plan (issue #659)

Status: **built.** Planned at `456dd29`, 2026-12-23, on the Mac from the issue; the runs of §5 on the built code are in
`test-results/659/`. The contract is issue #659; the recorder's own plan is [`640-desktop-call-recorder.md`](640-desktop-call-recorder.md) (TD and F numbers below are its). No decision is left
for a member.

## 1. The cause

**The window's size is not the cause. On an AMD graphics card under ANGLE, `glMapBufferRange` in `collect()` makes the main
thread wait until the graphics card has finished everything queued, the current frame included.** A large window only makes
that wait longer. The fence before it is right, and does not help.

Measured by timing each step of `capture()` and `poll()` in a scratch build (Godot 4.6.2, 854x480 at 15 fps, 90 captures a
line, ms on the main thread for each captured frame):

| Driver, window, shader load | Frame | Per capture | Of which the map | All other steps |
| --- | --- | --- | --- | --- |
| ANGLE, 640x360, none | 16.7 | 3.42 | 3.07 | 0.31 |
| ANGLE, 1280x720, none | 16.7 | 16.56 | 16.10 | 0.40 |
| ANGLE, 3584x1958, none | 16.7 | 6.31 | 5.88 | 0.39 |
| ANGLE, 3584x1958, load 400 | 24.1 | **23.13** | 22.50 | 0.6 |
| ANGLE, 3584x1958, load 900 | 58.8 | **52.60** | 51.93 | 0.7 |
| macOS OpenGL, 640x360 to 3584x1958, none and load 60 | 8.6 to 10.2 | 0.29 to 0.49 | 0.003 to 0.006 | 0.3 to 0.5 |

**Why only AMD.** ANGLE at the commit Godot 4.6.2 reports (`aaebda1c5a40`), `src/libANGLE/renderer/metal/`:

- `DisplayMtl.mm:1257` turns on `alwaysUseManagedStorageModeForBuffers` for AMD only. Such a buffer has one copy on the card
  and one in main memory.
- `mtl_resources.mm`, `Buffer::mapWithOpt`: mapping one that the card wrote adds a `synchronizeResource` to the **current**
  command buffer, submits it and waits for it (`ensureResourceReadyForCPU`). No usage hint avoids it (`getStorageModeForUsage`),
  and no OpenGL ES call asks for that copy earlier.
- Other cards get shared memory and do not wait, which is why the M1 passed W0.

So a higher limit is the wrong fix: the limit is right, and the recorder really does cost the game up to a whole frame, 15 times a
second. PickFight and Derelict both use ANGLE on macOS (F2).

## 2. Decisions

- **D1. On ANGLE with an AMD card, draw the small picture into an IOSurface and read it on the worker thread.** An IOSurface is
  memory that the card and any thread can both use. The main thread scales the picture into it, adds the fence, and later hands it
  over; the worker's `IOSurfaceLock` does the waiting. ANGLE offers this as `EGL_ANGLE_iosurface_client_buffer`. No pixel buffer, no
  `glReadPixels` and no map on this route.
- **D2. Every other computer keeps today's route.** It is measured there, and no Apple silicon Mac or Windows PC is at hand to
  measure a new one. The AMD test is the adapter's vendor text (`RenderingServer.get_video_adapter_vendor()` contains `AMD`;
  here it is `Google Inc. (AMD)`) together with the ANGLE driver, the same condition ANGLE itself uses.
- **D3. If any step of the new route is refused at `start`, the recorder uses today's route**, never "not available".
- **D4. The limits of TD6 stay as they are** (2 ms, 20%, one window to 7 fps, two to stop).
- **D5. The addon shows the tester why a recording ended by itself.** A line in the badge's corner for 10 s: too slow, could
  not be written, the call ended, the limit was reached, or it could not start again after the warm-up. It uses the same texts as `status_changed`, which is still sent. Not
  shown for the tester's own Stop or untick, nor for a warm-up that is refused (the box's own screen is open then). With
  `show_badge = false` it is hidden too, as "uploading, N left" is; the README says such a game must show `status_changed`
  during play. The recording has stopped by then, so the line is never in the video.
- **D6. No pointer ring while the mouse is captured** (`Input.MOUSE_MODE_CAPTURED`). The other modes keep it: there the position is
  a real one. PickFight's own workaround (it sets the ring's `modulate`) keeps working, so the node name `PointerRing` stays.

**Rejected:** a higher limit, or one that grows with the window (hides a real cost); mapping at another point of the frame (it
still waits whenever the card is behind); mapping with `GL_MAP_UNSYNCHRONIZED_BIT` (not allowed with a read, and gives old
pixels); a second GL context on the worker (ANGLE's lock for shared contexts would block the main thread instead); the new route
for all of ANGLE (D2).

**No red team:** consent, upload, tokens and saves are not touched. D5 and D6 change only what is drawn.

## 3. Steps

Steps 1 and 2 are independent of 3; 4 needs 1; 5 and 6 come last.

1. **`native/src/shared_picture.h`, `shared_picture_macos.mm`, `shared_picture_none.cpp`** (Windows and Linux: always refuses),
   and `native/SConstruct` (the sources per platform; frameworks `IOSurface` and `CoreFoundation`). One small class: make it for
   a size, its framebuffer name, a read handle for another thread, free it. What the scratch build used, all of which worked:
   - EGL functions through the `eglGetProcAddress` that `gl_api.cpp` already relies on: `eglGetCurrentDisplay`, `eglChooseConfig`,
     `eglGetConfigAttrib`, `eglCreatePbufferFromClientBuffer`, `eglBindTexImage`, `eglReleaseTexImage`, `eglDestroySurface`.
   - A config with `EGL_SURFACE_TYPE` = pbuffer, 8 bits for each channel and `EGL_BIND_TO_TEXTURE_RGBA` (0x303A; **not** 0x3039, which finds
     none). Its `EGL_BIND_TO_TEXTURE_TARGET_ANGLE` (0x348D) was `EGL_TEXTURE_2D` (0x305F); refuse on any other.
   - A `BGRA`, 4 bytes a pixel, `IOSurface`; pbuffer attributes: width, height, `EGL_IOSURFACE_PLANE_ANGLE` 0, `EGL_TEXTURE_TARGET`
     `EGL_TEXTURE_2D`, `EGL_TEXTURE_INTERNAL_FORMAT_ANGLE` `GL_BGRA_EXT`, `EGL_TEXTURE_FORMAT` `EGL_TEXTURE_RGBA`,
     `EGL_TEXTURE_TYPE_ANGLE` `GL_UNSIGNED_BYTE`. It stays bound to its texture until freed.
2. **`native/src/call_recorder_native.*` and `segment_worker.*`.**
   - Each slot owns a shared picture on this route, made again when the recorded size changes (`settle_size` as
     now). This route has seven slots, three plus one for each frame the worker may queue, because a queued frame keeps its
     slot until it is read; the buffer route still uses three. `capture()` scales straight into it; the pixel buffer part is skipped.
   - `Frame` can carry a read handle instead of pixels. The worker locks read-only, copies row by row (`IOSurfaceGetBytesPerRow`)
     to the `rgba` buffer, and unlocks, **before** `write`. `Encoder` does not change.
   - **A slot is busy until the worker has let go of its handle**, as well as while its fence is pending. The handle gives it back in
     its destructor, so a full queue, a failed encoder and `stop()` all free it. It keeps the IOSurface alive after `free_gl()`.
   - A lock that fails skips the frame and counts as `dropped`, so a constant failure still ends in the TD6 fallback.
   - `stats()` gains `readback`: `surface` or `buffer`. `CALL_RECORDER_READBACK=buffer` in the environment forces today's route, for the
     bench only, like `CALL_RECORDER_HARDWARE`.
   - `KeepGlState` stays around everything, and `stop()` without a context must not call GL or EGL.
3. **The addon.** `marks.gd`: the notice (a label in the corner box, `RecNotice`, ignoring the mouse) and the ring rule, with the mouse
   mode read through a replaceable `Callable`, because headless Godot never reports a captured mouse. `call_recorder.gd`: one helper sends
   `status_changed` and sets the notice, used by `_judge`, `_segment_failed`, `_delete_footage` (only when it stopped the
   live recording) and `_refuse` once warmed up. The 10 s run on `clock`; a new recording clears it.
   Tests first, in `tests/test_machine.gd`.
4. **Bench and check.**
   - `bench/check.gd`: main-thread mean under 1 ms for each captured frame, and on ANGLE with AMD `readback` is `surface`. This line
     fails on this Mac today.
   - `bench/main.gd`: `size=WxH` (default as now) and `load=<steps>` in place of the two built-in loads, and `readback` in the header.
   - `sample/bench.gd`: `load=<steps>`, a full-window shader like the bench's. Without it the sample is too light to
     reproduce the issue.
5. **Docs.** `game-recorder/README.md` (cost in a large window on AMD Macs, the notice, `show_badge`, the ring, the new bench arguments, `VER=1.1.0`),
   `docs/hub/call-recorder.md` ("Slow computers" and the ring), a pointer to this plan with the table of §4 in plan 640 §1, and the
   new check in `docs/agents/testing.md` if its command changes.
6. **Evidence and PR** (`Fixes #659`).

**In scope:** `game-recorder/**`, `docs/hub/call-recorder.md`, `docs/plans/640-*.md`, `docs/plans/659-*.md`, `docs/agents/testing.md`,
`test-results/659/`.
**Not in scope:** `uploader.gd`, consent rules, the hub, the limits of TD6, the Windows encoder, a smaller recorded picture, and
PickFight (it raises its pinned version in its own ticket, and may then drop its ring workaround).

## 4. Proof so far (candidate evidence)

A scratch build with D1 and nothing else, same Mac, same day. AMD Radeon Pro 5300M, macOS 26.7.5, ANGLE, on battery.

| Window, load | Per capture, today | Per capture, D1 | Worst, D1 | Worker's lock |
| --- | --- | --- | --- | --- |
| 640x360, none | 3.77 | 0.26 | 68.0 (first start) | 1.97 |
| 1280x720, none | 9.30 | 0.22 | 0.5 | 6.97 |
| 3584x1958, none | 4.83 | 0.28 | 1.2 | 6.29 |
| 3584x1958, load 400 | 23.13 | 0.34 | 1.3 | 0.53 |
| 3584x1958, load 900 | 52.60 | 0.31 | 1.4 | 0.53 |

- **The issue, reproduced through the whole addon:** the sample's bench at 3584x1958 with load 400, 30 s. Today: "screen recording
  stopped: this computer is too slow", after going to 7 fps. With D1: 482 captures, 0 dropped, 0.32 ms each, still 15 fps.
- `-- check` passed on ANGLE with D1: four segments, the gap, a resize, a second start; 1042 frames, 0 dropped.
- Frames from both routes were viewed side by side: same way up, same colours, same size.
- The encoder thread's CPU went from about 1.1 to 1.7 ms a frame at the largest window, under 3% of a core.
- **Redo if:** anything in `native/src/` differs from the scratch build in how it draws, fences or reads. That is certain, so §5
  is run again on the real code; these numbers say what to expect. The "today" numbers may be reused.
- Not measured: an AMD Mac that has switched to its Intel chip (ANGLE uses shared memory there, so today's route applies), and
  PickFight itself.

## 5. Verification

Run surface: local. No export templates are on this Mac, so the bench, check and sample run from the editor binary, not from
an export; CI does the exports. scons is not on it either: use a virtual environment outside the repo (`pip install scons==4.10.1`).
Build with `arch=x86_64` while working and without it (universal) once before the PR. The addon has to be copied into
`<project>/addons/` and listed in `.godot/extension_list.cfg` first, as `export.sh` does.

| ID | What must be true | Command or action | Expected | Earliest | Redo if |
| --- | --- | --- | --- | --- | --- |
| V1 | A large window does not end the recording | `godot --path game-recorder/sample --rendering-driver opengl3_angle --resolution 3584x1958 -- bench runs=1 secs=60 load=400`, then with `CALL_RECORDER_READBACK=buffer` | still recording, 15 fps, nothing dropped; with `buffer` it stops as too slow. Its `BENCH BLOCKED` verdict is about the frame-time baseline and does not matter here | step 2 | native, `slow_machine.gd` |
| V2 | Cost does not grow with the window | the bench at `size=640x360`, `1280x720` and `3584x1958`, light and `load=400`, on `opengl3_angle` | mean at most 1 ms and p99 under 3 ms for each captured frame on every line | step 4 | native |
| V3 | The library still works | `-- check` with `opengl3_angle`, with `opengl3`, and with `opengl3_angle` and `CALL_RECORDER_READBACK=buffer` | first two `CHECK PASSED`, `readback` `surface` then `buffer`; the third fails only on the two new lines | step 4 | native, `check.gd` |
| V4 | The picture is right | view a frame of a segment from each route, and one after a resize | same way up, same colours, sharp, nothing from another window | step 2 | native |
| V5 | Slots come back | `-- check` as in V3, plus a run with the queue kept full (V1 at `load=900`) | captures go on; no crash at Stop or quit during a recording | step 2 | `Frame`, slots |
| V6 | The player is told; no ring over a captured mouse | `bash game-recorder/tests/run.sh` with new tests: each of the four texts shows and goes after 10 s, not on Stop, untick or a refused warm-up, not with `show_badge = false`, gone when recording starts again; ring hidden when captured, back when not | pass, but for the known failure below | step 3 | addon |
| V7 | The notice can be read | screenshot of the sample after a forced stop (`CALL_RECORDER_READBACK=buffer`, `load=400`) at 1280x720 and 3584x1958 | the line is whole and inside the window | step 3 | `marks.gd` |
| V8 | Other systems build as before | CI `game-recorder`: three builds, tests on Linux, four sample exports, headless check | green | PR | any |

As run: V7 at 1280x720 used `load=900`, because at `load=400` the pixel buffer route did not stop at that size (1.58 ms a
capture); the rect it prints is in canvas units, not window pixels. V5's quit and V7's screenshot used throwaway autoload
scripts that are not in the repository. V9 (`V9-forced-faults.txt`) records refused pictures, failed locks and a slow worker,
forced by hooks in a temporary build.

Evidence goes in `test-results/659/`, with no call codes, tokens or real call footage; the sample's bench uploads only to itself.
No human gate before merge.

**Known failure before any change:** on this Mac `test_transport.gd` "nobody there" fails (a closed port answers
`RESULT_CONNECTION_ERROR`, not `RESULT_CANT_CONNECT`; both are retried the same way). It passes in CI. It is upload code, so it is left alone here
and must be the only failure locally.

## 6. Risks and rollout

- **A change in ANGLE** in a later Godot could remove the extension. D3 then falls back to today's route, and the check's `readback` line says so.
- **A frame overwritten while the worker reads it** would tear the picture. The busy rule in step 2 prevents it; V4 and V5 look for it.
- **Rollout:** merging changes nothing for players. Afterwards someone pushes the tag `call-recorder-v1.1.0` on `main`, and a
  PickFight ticket raises its pinned version and sha256. Until then a tester on such a Mac still loses the recording.
  **Rollback:** a game pins 1.0.0 again.
- **After the release:** PickFight's `tools/record_probe.gd`, maximized, on this Mac: recording lasts the whole phase.
