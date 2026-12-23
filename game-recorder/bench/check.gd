extends Node
## Checks the native library through its own methods: `<program> -- check` (about 80 s), or with --headless, where only "it
## loads, the system's encoder writes a file and recording says no" can be checked. Prints one line for each check and quits
## with 1 when any failed.

const Native := preload("res://addons/call_recorder/native.gd")
const FPS := 15
const NO_MEDIA_FOUNDATION := "Media Foundation is not installed"  # the one reason to skip the encoder: a Windows without it

var out := ""
var failures := 0
var segments: Array = []
var rec: Object
var drawing := true  # false: no captures, as when the window is minimized
var next_capture := 0
var addon := Native.new()  # for the game's picture, as a game hands it over


func _ready() -> void:
	_expect("the library is loaded", ClassDB.class_exists("CallRecorderNative"))
	if failures == 0:
		rec = ClassDB.instantiate("CallRecorderNative")
		_expect("poll, capture and stop do nothing before a start", rec.poll().is_empty() and _harmless())
		_encoder()
		if DisplayServer.get_name() == "headless":
			_expect("start says no without a window", not rec.start(out.path_join("check"), 854, 480, FPS, 500))
			_expect("and gives the reason", rec.stats().reason == "the game has no window")
		else:
			await _windowed()
	print("CHECK ", "FAILED" if failures else "PASSED")
	get_tree().quit(1 if failures else 0)


func _harmless() -> bool:
	rec.capture(0, 1600, 900)
	rec.stop()
	return rec.stats().finished


# A few made-up pictures through the system's encoder: open, write and close, with no window and no graphics card.
func _encoder() -> void:
	var s: Dictionary = rec.encode_check(out.path_join("check-encoder"))
	if OS.get_name() == "Linux":
		_expect("the stub has no encoder, and says so", s.error == "recording is not supported on this system")
		return
	if OS.get_name() == "Windows" and s.error == NO_MEDIA_FOUNDATION:
		print("SKIP the system's encoder was NOT exercised: ", s.error)
		return
	_expect("the system's encoder writes a file " + str(s.error), s.error == "")
	if s.error != "":
		return
	var data := FileAccess.get_file_as_bytes(s.path)
	_expect("which is a non-empty MP4 (%d bytes)" % data.size(),
			data.size() > 8 and data.size() == s.bytes and data.slice(4, 8).get_string_from_ascii() == "ftyp")
	DirAccess.remove_absolute(s.path)


func _windowed() -> void:
	var folder := out.path_join("check")
	print("driver ", RenderingServer.get_current_rendering_driver_name(), ", ", RenderingServer.get_video_adapter_api_version())
	_expect("a bad size is refused", not rec.start(folder, 0, 480, FPS, 500))
	var started: bool = rec.start(folder, 854, 480, FPS, 500)
	_expect("start says yes " + str(rec.stats().reason), started)
	if not started:
		return
	_expect("a second start is refused", not rec.start(folder, 854, 480, FPS, 500))
	RenderingServer.frame_post_draw.connect(_after_draw)
	var began := Time.get_unix_time_from_system() * 1000.0
	await _wait(63.0)
	_expect("one segment after 63 s", segments.size() == 1)
	drawing = false
	await _wait(3.0)
	_expect("the second ends by itself when frames stop", segments.size() == 2)
	drawing = true
	await _wait(3.0)
	get_window().content_scale_aspect = Window.CONTENT_SCALE_ASPECT_EXPAND  # or the picture keeps 16:9 in any window
	get_window().size = Vector2i(800, 800)
	await _wait(4.0)
	_expect("a new window size starts a new segment", segments.size() == 3)
	var real := get_viewport().get_texture().get_image().get_size()
	var picture := addon.game_picture(self)
	_expect("the addon hands over the size the picture has, %s" % real, Vector2i(picture.width, picture.height) == real)
	_expect("which keeps the picture's shape", rec.stats().width == rec.stats().height and rec.stats().height == 480)
	rec.stop()
	var begin_stop := Time.get_ticks_msec()
	while not rec.stats().finished and Time.get_ticks_msec() - begin_stop < 10000:
		await get_tree().process_frame
	segments.append_array(rec.poll())
	RenderingServer.frame_post_draw.disconnect(_after_draw)
	var stats: Dictionary = rec.stats()
	print("stats ", stats)
	# The readback line below is the one that catches #659: the buffer route costs only about 1 ms a frame at this light load.
	var mean_ms: float = stats.main_us / 1000.0 / maxi(stats.captured, 1)
	_expect("a captured frame costs the main thread under 1 ms on average (%.2f ms)" % mean_ms, mean_ms < 1.0)
	if RenderingServer.get_current_rendering_driver_name() == "opengl3_angle" and RenderingServer.get_video_adapter_vendor().contains("AMD"):
		_expect("on ANGLE with an AMD card the picture is read through shared memory (%s)" % stats.readback, stats.readback == "surface")
	for s: Dictionary in segments:
		print("segment ", s)
	_expect("stop hands over the last segment", segments.size() == 4)
	if segments.size() == 4:
		_expect("the first began at the start", absf(segments[0].at - began) < 500)
		_expect("the first lasts 60 s", absi(segments[0].dur - 60000) < 200)
		_expect("the second follows without a gap", absi(segments[1].at - segments[0].at - segments[0].dur) < 200)
		var gap: int = segments[2].at - segments[1].at - segments[1].dur
		_expect("the time without frames is a gap (%d ms)" % gap, gap > 2500 and gap < 3500)
		for s: Dictionary in segments:
			var head := FileAccess.get_file_as_bytes(s.path).slice(4, 8).get_string_from_ascii()
			_expect("%s is an MP4 of the size it says" % s.path.get_file(),
					s.error == "" and head == "ftyp" and FileAccess.open(s.path, FileAccess.READ).get_length() == s.bytes)
	_expect("it can start again", rec.start(folder, 854, 480, FPS, 500))
	rec.stop()
	rec = null


func _after_draw() -> void:
	segments.append_array(rec.poll())
	var now := Time.get_ticks_usec()
	if drawing and now >= next_capture:
		next_capture = maxi(next_capture + 1000000 / FPS, now)
		var picture := addon.game_picture(self)
		rec.capture(picture.handle, picture.width, picture.height)


func _wait(seconds: float) -> void:
	await get_tree().create_timer(seconds).timeout


func _expect(what: String, ok: bool) -> void:
	print("ok   " if ok else "FAIL ", what)
	if not ok:
		failures += 1
