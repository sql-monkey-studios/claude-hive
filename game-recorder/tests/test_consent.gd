extends "res://t.gd"


func test_the_box_is_unticked_at_start_and_nothing_is_recorded() -> void:
	setup()
	check("unticked", not rec.consented())
	frames(20)
	check("no recorder was made", native.instances.is_empty())
	check("nothing reached capture", native.captures.is_empty())


func test_a_confirmed_call_alone_records_nothing() -> void:
	setup()
	rec.call_confirmed(CODE, "Tess")
	frames(30)
	check("not recording", not rec.is_recording())
	check("nothing reached capture", native.captures.is_empty())


func test_the_ticked_box_alone_warms_up_on_the_blank_picture_only() -> void:
	setup()
	rec.set_consent(true)
	frames(30)
	check("ticked", rec.consented())
	check("the warm-up captured the blank picture", native.captures.count(Fakes.BLANK_HANDLE) > 0)
	check("the game's picture never", game_captures() == 0)
	check("not recording", not rec.is_recording())
	check("the warm-up's file is deleted at once", files_left().is_empty())
	check("nothing was uploaded", transport.sent.is_empty())


func test_both_consents_in_either_order_start_recording() -> void:
	setup()
	rec.set_consent(true)
	rec.call_confirmed(CODE, "Tess")
	check("not before the warm-up has run", game_captures() == 0)
	frames(10)
	check("box first: recording", rec.is_recording() and game_captures() > 0)
	setup()
	rec.call_confirmed(CODE, "Tess")
	rec.set_consent(true)
	frames(10)
	check("call first: recording", rec.is_recording())


func test_the_game_is_captured_at_15_frames_a_second() -> void:
	setup()
	join()
	var before := game_captures()
	frames(600, 10)
	var got := game_captures() - before
	check("about 90 in 6 s, got %d" % got, got >= 88 and got <= 92)


func test_a_call_ending_clears_the_box_and_stops_capture() -> void:
	setup()
	join()
	rec.call_ended()
	var before := game_captures()
	check("unticked", not rec.consented())
	check("not recording", not rec.is_recording())
	frames(20)
	rec.call_confirmed(CODE, "Tess")
	frames(20)
	check("the next call needs the box again", not rec.is_recording() and game_captures() == before)


func test_unticking_and_stop_end_capture_at_once() -> void:
	setup()
	join()
	rec.set_consent(false)
	var before := game_captures()
	frames(20)
	check("unticked: no more", game_captures() == before and not rec.is_recording())
	rec.set_consent(true)
	frames(10)
	check("ticked again: recording", rec.is_recording())
	rec.stop()
	before = game_captures()
	frames(20)
	check("Stop: no more, and the box is unticked", game_captures() == before and not rec.consented())


func test_a_restarted_game_has_an_unticked_box() -> void:
	setup()
	join()
	var root := dir
	cleanup()
	setup(root)
	check("unticked", not rec.consented())
	rec.call_confirmed(CODE, "Tess")
	var before := game_captures()
	frames(20)
	check("nothing captured", game_captures() == before)


func test_the_supplied_box_has_the_exact_label_and_follows_the_recorder() -> void:
	setup()
	var box: CheckBox = rec.make_consent_box()
	tree.root.add_child(box)
	nodes.append(box)
	check("label", box.text == "Also record the game screen (only the game, no sound)")
	check("unticked and enabled", not box.button_pressed and not box.disabled)
	box.button_pressed = true
	check("ticking it gives consent", rec.consented())
	rec.call_confirmed(CODE, "Tess")
	rec.call_ended()
	check("cleared with the call", not box.button_pressed)
	var connected: int = rec.recording_changed.get_connections().size()
	box.free()  # as when the game changes scene
	check("a freed box leaves nothing connected", rec.recording_changed.get_connections().size() == connected - 1)


## The one rule that must never break, walked through thousands of random steps: the game's picture reaches capture only while
## the tester has ticked the box (and not unticked it since) and a call is confirmed (and has not ended).
func test_in_any_order_of_events_the_game_is_only_captured_with_both_consents() -> void:
	setup()
	var random := RandomNumberGenerator.new()
	random.seed = 640
	var ticked := false
	var in_call := ""
	var bad := 0
	var recorded := 0
	for i in 4000:
		var before := game_captures()
		match random.randi_range(0, 13):
			0:
				ticked = rec.set_consent(true)
			1:
				rec.set_consent(false)
				ticked = false
			2:
				rec.stop()
				ticked = false
			3, 4:
				var code: String = [CODE, "ABCDEF"][random.randi_range(0, 1)]
				if in_call != "" and in_call != code:
					ticked = false  # another call
				in_call = code
				rec.call_confirmed(code, "Tess")
			5:
				rec.call_ended()
				ticked = false
				in_call = ""
			6:
				if native.live():
					native.live().segment(-1, 1000)
			7:
				if transport.busy:
					transport.respond([200, 500, 410, 507][random.randi_range(0, 3)])
			_:
				frames(random.randi_range(1, 4))
		if game_captures() > before:
			recorded += 1
			if not ticked or in_call == "":
				bad += 1
	check("it did record in the walk, %d times" % recorded, recorded > 100)
	check("never without both, %d times" % bad, bad == 0)


func test_a_code_that_is_no_call_code_is_not_a_confirmed_call() -> void:
	setup()
	rec.set_consent(true)
	rec.call_confirmed("nope", "Tess")
	frames(20)
	check("not recording", not rec.is_recording() and game_captures() == 0)


func test_another_code_is_another_call_and_needs_the_box_again() -> void:
	setup()
	join()
	rec.call_confirmed("ABCDEF", "Tess")
	var before := game_captures()
	frames(20)
	check("the box is cleared and nothing captured", not rec.consented() and game_captures() == before)


func test_without_drawn_frames_nothing_is_captured_and_segments_still_leave() -> void:
	setup()
	join()
	var before := game_captures()
	native.live().segment(-1, 30000)  # the library closes it by its own clock after 2 s without a frame
	idle(5000)
	check("no capture while minimized", game_captures() == before)
	check("the segment was sent from the timer", transport.sent.size() == 1)
