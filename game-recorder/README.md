# Desktop call recorder

A Godot addon that records the game's own picture during a recorded dev call and uploads it to the hive hub, so that the
video lines up with what was said. It is for desktop builds; what the hub does with the video is in
[`docs/hub/call-recorder.md`](../docs/hub/call-recorder.md), "Screen recording (#536)".

It records nothing until the tester's call code is confirmed **and** they tick "Also record the game screen (only the game,
no sound)". While it records it shows `● REC` with a Stop button. Nothing is remembered after the game closes.

**Needs** Godot 4.6 (4.5 or later loads it) with the Compatibility renderer, and macOS 11 or later, or Windows x86_64 on
native OpenGL. On Windows on ANGLE, a Windows without Media Foundation, Linux, the web and headless runs, the box is disabled
and says that screen recording isn't available on this computer. What it costs is measured on both
([the plan](../docs/plans/640-desktop-call-recorder.md), section 1): under 1 ms for each captured frame after a one-off warm-up.

**A large window on an AMD Mac.** Under ANGLE an AMD card makes a game wait, for up to a whole frame, when it asks for the small
picture through a pixel buffer. From 1.1.0 the recorder reads it through shared memory there, and the cost does not grow with the
window ([why](../docs/plans/659-recorder-large-window.md)). 1.0.0 gives up on such a Mac as "too slow".

## Add this to a game

### 1. Fetch a pinned release

A game keeps the version and the sha256 of the release in a script, and never commits the binaries. Releases are tagged
`call-recorder-v<version>`; each holds a zip and its `.sha256`. Save this as `tools/fetch_call_recorder.sh`, fill in `VER` and
`SHA`, and add `addons/call_recorder/` to `.gitignore`:

```bash
#!/usr/bin/env bash
# Installs the desktop call recorder (claude-hive, game-recorder/) into addons/call_recorder/, which is git-ignored.
#   bash tools/fetch_call_recorder.sh      (before the first import, and in CI before an export)
set -euo pipefail
VER=1.1.0
SHA=paste_the_64_characters_from_the_release
URL="https://github.com/sql-monkey-studios/claude-hive/releases/download/call-recorder-v$VER/call-recorder-v$VER.zip"
cd "$(dirname "$0")/.."
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/recorder.zip" "$URL"
if command -v sha256sum >/dev/null; then sum=$(sha256sum "$tmp/recorder.zip"); else sum=$(shasum -a 256 "$tmp/recorder.zip"); fi
[ "${sum%% *}" = "$SHA" ] || { echo "the call recorder's sha256 does not match" >&2; exit 1; }
rm -rf addons/call_recorder
unzip -q "$tmp/recorder.zip" # no unzip on a Windows CI runner: 7z x "$tmp/recorder.zip"
# Godot 4.6 crashes on the first headless --import of a project with an extension it has not listed yet.
mkdir -p .godot
grep -qxsF 'res://addons/call_recorder/call_recorder.gdextension' .godot/extension_list.cfg || echo 'res://addons/call_recorder/call_recorder.gdextension' >> .godot/extension_list.cfg
echo "call recorder $VER installed"
```

**The first import.** Godot 4.6 crashes on the first headless `--import` of a project with a `.gdextension` unless
`.godot/extension_list.cfg` already lists it. These two lines, the last but one above, avoid it; keep them wherever a fresh
checkout or a CI runner imports the project:

```bash
mkdir -p .godot
grep -qxsF 'res://addons/call_recorder/call_recorder.gdextension' .godot/extension_list.cfg || echo 'res://addons/call_recorder/call_recorder.gdextension' >> .godot/extension_list.cfg
```

### 2. Add the autoload

In **Project Settings, Globals, Autoload**, add `res://addons/call_recorder/call_recorder.gd` with the name `CallRecorder`,
or in `project.godot`:

```ini
[autoload]

CallRecorder="*res://addons/call_recorder/call_recorder.gd"
```

It has to be an autoload: **leaving the scene tree counts as quitting the game**, which stops the recording and deletes what
was not uploaded. A recorder inside a scene would do that at every change of scene.

### 3. Confirm the call code, and show the box

The game tells the recorder when the hub has confirmed the tester's code. Match3's `CallLink.gd` does that with a `join`
event to `POST /calls/game/<code>`; a game that already sends its state to a call calls `call_confirmed` from there. Any
other game copies [`sample/call_link.gd`](sample/call_link.gd) (from the tag it pins) into its project. A whole scene, with a
`Control` as its root:

```gdscript
extends Control

const CallLink := preload("res://call_link.gd")

var link := CallLink.new()


func _ready() -> void:
	var column := VBoxContainer.new()
	add_child(column)
	var code := LineEdit.new()
	code.placeholder_text = "Call code"
	column.add_child(code)
	var join := Button.new()
	join.text = "Join"
	column.add_child(join)
	column.add_child(CallRecorder.make_consent_box())  # unticked, with the exact label
	var status := Label.new()
	column.add_child(status)

	add_child(link)
	# The second value is the game's project id in the hive; the hub refuses any other.
	join.pressed.connect(func() -> void: link.join(CallRecorder.hub_url, "match3", code.text, "Tester"))
	link.confirmed.connect(func(confirmed_code: String, player: String) -> void:
		code.secret = true  # the window is what is recorded: keep the code out of it
		status.text = "in the call"
		CallRecorder.call_confirmed(confirmed_code, player))
	link.ended.connect(func(text: String) -> void:
		status.text = text
		CallRecorder.call_ended())
	link.status_changed.connect(func(text: String) -> void: status.text = text)
	CallRecorder.status_changed.connect(func(text: String) -> void: status.text = text)
```

**Call `call_ended()` only when the call really ends** (the hub says so, or the tester leaves): it clears the tester's box
and any hold. Do not call it between rounds or at a change of scene. To pause or end the video alone, call `stop()`.

The `● REC` badge, its Stop button, a ring at the pointer (the system's pointer is not in the picture) and "uploading, N
left" after a call come with the addon. There is no ring while the mouse is captured (`Input.MOUSE_MODE_CAPTURED`), when it
has no position to show. When a recording ends by itself (too slow, the video could not be written, the call ended, the call's
limit was reached, or it could not start again after the warm-up), the badge's corner says which for 10 seconds, with the text
`status_changed` carries; the recording is over by then, so the line is never in the video. It is not shown for the tester's own
Stop or untick.

Set `show_badge = false` only if the game shows its own recording mark **and** Stop button. It also hides "uploading, N
left" and the line that says why a recording ended, so such a game must show `pending_uploads()` itself after a call, or a
tester may quit and lose what is left, and must show `status_changed` during play, or a tester is not told that the video
stopped.

### 4. The rest of the interface

| Call | What it does |
| --- | --- |
| `available()` | Whether this computer can record |
| `make_consent_box()` | A `CheckBox` that follows the recorder; make a new one for each screen that shows it |
| `set_consent(on)`, `consented()` | The box's state, never saved |
| `call_confirmed(code, player)` | The hub took the code; a different code ends the earlier call first |
| `call_ended()` | The call is over or the tester left |
| `stop()` | Record no more; what is recorded is still uploaded |
| `hold_uploads(on)` | During a round of an online match, keep finished segments back (two at most; a session's first is always sent) |
| `is_recording()`, `pending_uploads()` | For the game's own screens; quitting loses what is pending |
| `recording_changed`, `status_changed(text)` | Signals; `status_changed` carries a line to show the tester |

Uploads go one at a time at no more than 1 Mbit/s. A segment is dropped after 2 minutes of failing, at 9 minutes old, or when
more than 4 wait. A slow computer gets 7 frames a second instead of 15, and then no video. Testers behind one router share
the hub's rate limit and may lose their last segment.

### 5. Export

- **Web:** in the web preset, exclude `addons/call_recorder/call_recorder.gdextension,addons/call_recorder/bin/*`
  (Resources, "Filters to exclude files"). Without this the game prints errors.
- **Linux:** nothing to do; the zip has a small library that says recording is not available.
- **macOS:** universal or one architecture, minimum 11.0. An ad-hoc signed app gets the entitlement it needs from Godot.
- **Windows:** ship the `.dll` Godot puts next to the program.

To try it without a call, set `CallRecorder.hub_url` to a server on your own computer (`http://127.0.0.1:<port>`; plain
`http` is taken from this computer only) that answers the `join` with `{"accepted": 1}` and each segment with 200.

After a Godot upgrade or a change of renderer or graphics driver, run the sample's bench again. The log has one line for
each event, `[CallRecorder] seq= at= status= action=`, and never the call code or the session id.

## Working on the recorder

| Folder | What it is |
| --- | --- |
| `addon/call_recorder/` | What a game gets: the GDScript, the `.gdextension`, and the built libraries (never committed) |
| `native/` | The library: C++ and Objective-C++, on the system's H.264 encoder |
| `sample/` | A sample game: a wall clock, the code field, the box, a hold switch and a bench |
| `tests/` | Offline tests in headless Godot, with a fake recorder and a fake hub |
| `bench/` | The measurement of the plan's step 1 |

```bash
cd game-recorder/native && ./fetch-godot-cpp.sh && scons && cd ../..   # needs scons and a C++ compiler
bash game-recorder/tests/run.sh                                        # GODOT=<path> if godot is not on the PATH
bash game-recorder/sample/export.sh macos                              # or windows, linux, web
bash game-recorder/bench/export.sh macos                               # or windows; then the library's own check:
game-recorder/bench/build/macos/call-recorder-bench.app/Contents/MacOS/call-recorder-bench -- check
```

**The native check** (`-- check`, `bench/check.gd`) opens a window for about 80 seconds and checks the library itself. Run it
again with `--rendering-driver opengl3_angle` before the `--` on macOS. With `--headless` it checks only that the library
loads and that the system's encoder writes a file, which is what CI can run.

**The sample** takes these after `--`: `hub=http://127.0.0.1:<port>` (a local hub, for tests), `game=<project id>` (default
`match3`; only a label on the hub), `smoke`, `record=<code> secs=<n>` (with `hub=` only: join, tick the box itself, record,
upload and quit), and `bench [runs=5] [secs=60] [settle=5] [out=<file>] [load=<steps>]`. The bench
caps the game at 60 frames a second, measures the frame time with recording off and on in turn, and uploads to a hub of its own
inside the program. `load=` covers the window with a shader of that many steps, to keep the graphics card busy (400 is heavy);
for each run with recording on it prints what was captured and dropped, what a frame cost the main thread, how the picture was
read and the frame rate. It says `BLOCKED` when the frame time is not steady with recording off (p99 of 20 ms or more).

**The measuring bench** (`bench/`) takes `out=<folder> secs=8 rounds=3 append=1 size=<w>x<h> load=<steps>` after `--`: `size`
is the window, `load` one shader load in place of its light and heavy ones. For either bench,
`CALL_RECORDER_READBACK=buffer` in the environment reads through a pixel buffer where shared memory would be used.

Automated tests and agent runs never use the real hub. The person running the plan's live check V2 does: they start the sample
without `hub=`, and it then uses the real hub.

**End to end without a call.** `hub/test/local-call-hub.ts` is a hub on 127.0.0.1 with the real call routes: it prints a
call code, takes the sample's segments and says where each landed on the call's clock. The sample's wall clock in the video
then checks the alignment.

```bash
bash game-recorder/sample/export.sh macos      # builds the sample; the library must be in addon/call_recorder/bin
npm --prefix hub ci && (cd hub && npx tsx test/local-call-hub.ts /tmp/recorded 5)      # prints CODE <code>; leave it running
# in a second terminal (export.sh has copied the addon into the sample):
godot --path game-recorder/sample -- hub=http://127.0.0.1:8787 record=<code> secs=90
```

**Releasing.** Push a tag `call-recorder-v<version>` on `main`. CI builds the three libraries and publishes the zip and its
sha256 as a release that is not marked as the latest. The zip holds `addons/call_recorder/` with godot-cpp's MIT notice.
