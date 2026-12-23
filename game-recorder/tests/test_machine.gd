extends "res://t.gd"
## The slow machine, computers that cannot record, the marks on screen and the files on disk.

const Native := preload("res://addons/call_recorder/native.gd")
const SLOW := "screen recording stopped: this computer is too slow"
const UNAVAILABLE := "screen recording isn't available on this computer"


## Captures a second over the next `seconds`, at 60 drawn frames a second.
func rate(seconds: int) -> int:
	var before := game_captures()
	frames(seconds * 60, 16)
	return roundi((game_captures() - before) / (seconds * 0.96))


func expect_the_fallback(what: String) -> void:
	frames(330, 16)  # one window over
	var slower := rate(3)
	check("%s: then 7 frames a second, got %d" % [what, slower], slower >= 6 and slower <= 8 and rec.is_recording())
	frames(200, 16)  # the next one over too
	check("%s: then stops" % what, not rec.is_recording() and not rec.consented())
	check("%s: says why" % what, not statuses.is_empty() and statuses.back() == SLOW)


func test_a_capture_that_averages_over_2_ms_slows_then_stops() -> void:
	native.us_per_capture = 2500
	setup()
	join()
	expect_the_fallback("2.5 ms")


func test_over_20_percent_dropped_frames_slows_then_stops() -> void:
	native.drop_every = 4
	setup()
	join()
	expect_the_fallback("25% dropped")


func test_an_encoder_over_its_limit_slows_then_stops() -> void:
	native.encoder_us_per_frame = 9000
	setup()
	rec.encoder_limit_us = 8000
	join()
	expect_the_fallback("9 ms an encoded frame")


func test_a_scaling_copy_over_2_ms_on_the_gpu_slows_then_stops() -> void:
	native.gpu_us_per_capture = 2500
	setup()
	join()
	expect_the_fallback("2.5 ms on the graphics card")


# A game bound by the graphics card: under 15 frames a second, and a picture takes three frames to arrive. The library has
# three slots, so a finished one must be taken before the next capture.
func test_a_game_under_15_frames_a_second_drops_nothing_and_is_not_too_slow() -> void:
	setup()
	join()
	var recorder: Object = native.live()
	recorder.fence_us = 600000
	frames(100, 200)  # 5 frames a second for 20 s
	check("nothing dropped, got %d" % recorder.dropped, recorder.dropped == 0)
	check("still recording", rec.is_recording() and statuses.is_empty())


func test_within_the_limits_nothing_changes() -> void:
	native.us_per_capture = 1900
	native.gpu_us_per_capture = 1900
	native.drop_every = 6  # 17%
	setup()
	join()
	frames(1500, 16)
	var got := rate(3)
	check("still 15, got %d" % got, got >= 14 and got <= 16 and rec.is_recording())


func test_a_slow_game_alone_does_not_trigger_it() -> void:
	setup()
	join()
	frames(200, 120)  # 8 frames a second for 24 s, each capture cheap
	check("recording", rec.is_recording() and statuses.is_empty())


func test_one_window_over_stays_at_7_frames_and_never_goes_back_up() -> void:
	native.us_per_capture = 2500
	setup()
	join()
	frames(330, 16)
	native.live().us_per_capture = 100
	frames(1200, 16)
	var got := rate(3)
	check("still 7, got %d" % got, got >= 6 and got <= 8 and rec.is_recording())
	rec.stop()
	native.us_per_capture = 100
	rec.set_consent(true)
	frames(10)
	got = rate(3)
	check("a later recording stays at 7 too, got %d" % got, got >= 6 and got <= 8)


func test_stopping_for_slowness_uploads_what_there_is_and_keeps_the_hold() -> void:
	native.us_per_capture = 2500
	setup()
	join()
	rec.hold_uploads(true)
	segment()
	answer(200)
	segment()
	frames(700, 16)
	idle(3000)
	check("stopped, with the last two held", not rec.is_recording() and rec.pending_uploads() == 2 and transport.sent.size() == 1)
	rec.hold_uploads(false)
	for i in 6:
		idle(1000)
		if transport.busy:
			answer(200)
	check("then uploaded", transport.sent.size() == 3 and files_left().is_empty())


func test_which_computers_can_record() -> void:
	check("macOS", Native.supported("macOS", "macOS", "4.1 Metal", true))
	check("macOS on ANGLE", Native.supported("macOS", "macOS", "OpenGL ES 3.0.0 (ANGLE 2.1)", true))
	check("Windows", Native.supported("Windows", "Windows", "3.3.0 NVIDIA", true))
	check("not ANGLE on Windows", not Native.supported("Windows", "Windows", "OpenGL ES 3.0 (ANGLE 2.1)", true))
	check("not Linux", not Native.supported("Linux", "X11", "4.6", true))
	check("not the web", not Native.supported("Web", "web", "WebGL 2.0", true))
	check("not a headless server", not Native.supported("macOS", "headless", "", true))
	check("not without the library, as on a macOS too old to load it", not Native.supported("macOS", "macOS", "4.1 Metal", false))


# With stretch mode canvas_items, Godot 4.6's get_texture().get_size() is the picture's size times the stretch again.
func test_the_game_s_picture_is_handed_over_at_the_size_its_texture_has() -> void:
	var root := tree.root
	var was := [root.content_scale_mode, root.content_scale_size, root.size]
	root.content_scale_mode = Window.CONTENT_SCALE_MODE_CANVAS_ITEMS
	root.content_scale_size = Vector2i(1600, 900)
	for wanted: Array in [[Vector2i(800, 800), Vector2i(800, 450)], [Vector2i(2400, 1350), Vector2i(2400, 1350)], [Vector2i(600, 600), Vector2i(600, 338)]]:
		root.size = wanted[0]
		var picture: Dictionary = Native.new().game_picture(root)
		var got := Vector2i(picture.width, picture.height)
		check("a window of %s holds %s, got %s" % [wanted[0], wanted[1], got], (got - wanted[1]).abs() <= Vector2i(0, 1))
	root.content_scale_mode = was[0]
	root.content_scale_size = was[1]
	root.size = was[2]


func expect_not_available(what: String) -> void:
	check("%s: unticked" % what, not rec.consented() and not rec.is_recording())
	check("%s: says so" % what, not statuses.is_empty() and statuses.back() == UNAVAILABLE)
	check("%s: not available" % what, not rec.available())
	var box: CheckBox = rec.make_consent_box()
	check("%s: the box is disabled and says why" % what, box.disabled and box.tooltip_text == UNAVAILABLE)
	box.free()
	check("%s: the game was never captured" % what, game_captures() == 0)


func test_without_the_library_the_box_is_off() -> void:
	setup()
	cleanup()
	var r: Node = Recorder.new()  # with the real adapter: no library in this project, and no window
	r.auto_drive = false
	r.transport = transport
	r.folder_root = new_dir()
	r.status_changed.connect(func(text: String) -> void: statuses.append(text))
	tree.root.add_child(r)
	nodes.append(r)
	rec = r
	check("cannot tick", not r.set_consent(true))
	r.call_confirmed(CODE, "Tess")
	frames(5)
	expect_not_available("no library")


func test_a_platform_that_cannot_record() -> void:
	native.usable = false
	setup()
	check("cannot tick", not rec.set_consent(true))
	rec.call_confirmed(CODE, "Tess")
	frames(5)
	expect_not_available("platform")


func test_a_refusing_library_as_with_a_missing_gl_function() -> void:
	native.start_ok = false
	setup()
	rec.set_consent(true)
	rec.call_confirmed(CODE, "Tess")
	frames(10)
	expect_not_available("GL loader")


func test_an_encoder_that_fails_in_the_warm_up() -> void:
	setup()
	rec.call_confirmed(CODE, "Tess")
	rec.set_consent(true)
	native.instances[0].fail_segment()
	frames(10)
	expect_not_available("warm-up")


func test_a_warm_up_that_never_finishes_is_given_up() -> void:
	setup()
	rec.call_confirmed(CODE, "Tess")
	rec.set_consent(true)
	native.instances[0].finishes = false
	idle(6000)
	check("not at once", rec.consented() and statuses.is_empty())
	idle(10000)
	expect_not_available("a warm-up that hangs")
	check("the log says why", "\n".join(PackedStringArray(lines)).contains("action=unavailable: the warm-up did not finish"))


func test_a_failed_warm_up_logs_the_encoder_s_error() -> void:
	setup()
	rec.call_confirmed(CODE, "Tess")
	rec.set_consent(true)
	native.instances[0].fail_segment()
	frames(10)
	var all := "\n".join(PackedStringArray(lines))
	check("why, got %s" % all, all.contains("action=unavailable: the encoder failed") and not all.contains(CODE))


func marks(name: String) -> Control:
	return rec.find_child(name, true, false)


func shown(name: String) -> bool:
	var node := marks(name)
	return node != null and node.is_visible_in_tree()


func test_the_badge_shows_whenever_it_records_and_only_then() -> void:
	native.us_per_capture = 2500
	setup()
	var wrong: Array = []
	var seen := func(when: String) -> void:
		if shown("RecBadge") != rec.is_recording() or shown("PointerRing") != rec.is_recording():
			wrong.append(when)
	seen.call("at start")
	rec.set_consent(true)
	seen.call("ticked")
	rec.call_confirmed(CODE, "Tess")
	for i in 20:
		frames(1)
		seen.call("starting")
	check("it did record", rec.is_recording())
	rec.hold_uploads(true)
	for i in 800:
		frames(1, 16)
		seen.call("through the fallback")
	check("it did stop for slowness", not rec.is_recording())
	rec.set_consent(true)
	frames(5)
	seen.call("again")
	check("the Stop button shows", shown("RecStop"))
	(marks("RecStop") as Button).pressed.emit()
	seen.call("Stop")
	check("Stop stops", not rec.is_recording() and not rec.consented())
	rec.set_consent(true)
	frames(5)
	rec.call_ended()
	seen.call("call ended")
	check("badge and ring match the recording, not: %s" % str(wrong), wrong.is_empty())


func test_a_game_may_hide_the_badge_but_not_the_pointer_ring() -> void:
	setup()
	rec.show_badge = false
	join()
	check("no badge", rec.is_recording() and not shown("RecBadge"))
	check("the ring", shown("PointerRing"))


func test_after_a_call_the_badge_area_counts_what_is_still_to_upload() -> void:
	setup()
	join()
	segment()
	segment()
	check("not during the call", not shown("RecUploading"))
	rec.call_ended()
	idle(1000)
	check("after it", shown("RecUploading") and (marks("RecUploading") as Label).text == "uploading, 3 left")
	for i in 6:
		idle(1000)
		if transport.busy:
			answer(200)
	check("gone when all is sent", not shown("RecUploading"))


func run_folders(root: String) -> Array:
	return Array(DirAccess.get_directories_at(root))


func test_each_running_game_has_its_own_folder_and_old_ones_are_deleted() -> void:
	var root := new_dir()
	var crashed := root.path_join("crashed")
	DirAccess.make_dir_recursive_absolute(crashed.path_join("warm"))
	FileAccess.open(crashed.path_join("seg-1.mp4"), FileAccess.WRITE).store_string("old")
	clock.advance(2 * 60 * 60 * 1000)
	setup(root)
	check("an old folder is deleted at start", not run_folders(root).has("crashed"))
	var first: Array = run_folders(root)
	check("one folder of its own", first.size() == 1 and str(first[0]).length() >= 16)
	var one := rec
	clock.advance(59 * 60 * 1000)
	one.tick()  # its stamp is refreshed
	clock.advance(30 * 60 * 1000)
	setup(root)
	check("a running game's folder is left alone", run_folders(root).size() == 2 and run_folders(root).has(first[0]))
	clock.advance(31 * 60 * 1000)
	setup(root)
	check("until it is untouched for an hour", not run_folders(root).has(first[0]))


func test_the_folder_stamp_is_refreshed_every_minute() -> void:
	setup()
	var stamp: String = dir.path_join(run_folders(dir)[0]).path_join("alive")
	var began := FileAccess.get_file_as_string(stamp)
	idle(59000)
	check("not sooner", FileAccess.get_file_as_string(stamp) == began)
	idle(2000)
	check("after a minute", int(FileAccess.get_file_as_string(stamp)) - int(began) >= 60000)


func test_driven_by_the_engine_it_hangs_on_the_drawn_frames() -> void:
	var others := RenderingServer.frame_post_draw.get_connections().size()  # the autoload's
	var r: Node = Recorder.new()
	r.clock = clock
	r.native = native
	r.transport = transport
	r.folder_root = new_dir()
	tree.root.add_child(r)
	nodes.append(r)
	check("connected to frame_post_draw", RenderingServer.frame_post_draw.is_connected(r.frame))
	check("processing, paused games too", r.is_processing() and r.process_mode == Node.PROCESS_MODE_ALWAYS)
	cleanup()
	check("no connections left", RenderingServer.frame_post_draw.get_connections().size() == others)
