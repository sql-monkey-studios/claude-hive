extends "res://t.gd"


## Unsent segments are on disk; an uploaded or given-up one is not.
func left() -> int:
	return files_left().size()


func seqs() -> Array:
	var out: Array = []
	for i in transport.sent.size():
		out.append(int(transport.field(i, "seq")))
	return out


func test_a_segment_is_posted_with_the_protocol_s_fields() -> void:
	setup()
	rec.set_consent(true)
	rec.call_confirmed(" qzx7k9 ", "  Tess  ")
	frames(10)
	var at := clock.wall - 60000
	var path := segment(60000)
	check("one request", transport.sent.size() == 1)
	var r: Dictionary = transport.sent[0]
	check("the hub's route", str(r.url).begins_with("https://hive-hub.fly.dev/calls/screen/" + CODE + "?"))
	check("player", transport.field(0, "player") == "Tess")
	var session := transport.field(0, "session")
	check("session is 32 hex", session.length() == 32 and session.is_valid_hex_number())
	check("seq", transport.field(0, "seq") == "0")
	check("dur", transport.field(0, "dur") == "60000")
	check("at is the segment's start", absi(int(r.at) - at) <= 100)
	check("the file is the segment", r.file == path and r.size == 64)
	check("MP4", r.headers == PackedStringArray(["Content-Type: video/mp4"]))
	check("kept until the answer", FileAccess.file_exists(path))
	answer(200)
	check("deleted once uploaded", not FileAccess.file_exists(path))


func test_segments_count_up_one_session_and_each_start_is_a_new_one() -> void:
	setup()
	join()
	for i in 3:
		segment()
		answer(200)
	check("seq 0 1 2", seqs() == [0, 1, 2])
	check("one session", transport.field(2, "session") == transport.field(0, "session"))
	rec.stop()
	idle(1000)
	answer(200)
	rec.set_consent(true)
	frames(5)
	var before: int = transport.sent.size()
	segment()
	check("a new session", transport.field(before, "session") != transport.field(0, "session"))
	check("which starts at 0", transport.field(before, "seq") == "0")


func test_one_upload_at_a_time() -> void:
	setup()
	join()
	segment()
	segment()
	frames(20)
	check("the second waits for the first's answer", transport.sent.size() == 1)
	answer(200)
	check("then goes", transport.sent.size() == 2)


func test_a_server_error_backs_off_5_10_20_40_60_60_and_an_ok_resets_it() -> void:
	setup()
	join()
	segment()
	var waited: Array = []
	for i in 5:
		answer(503)
		var n: int = transport.sent.size()
		var start := clock.us
		while transport.sent.size() == n and clock.us - start < 200000000:
			idle(1000)
		waited.append(roundi((clock.us - start) / 1000000.0))
		if waited.size() == 4:  # past 2 minutes of failing this one is dropped, so go on with the next
			answer(200)
			segment()
	check("5 10 20 40, got %s" % str(waited.slice(0, 4)), waited.slice(0, 4) == [5, 10, 20, 40])
	check("reset to 5 after an ok, got %s" % str(waited[4]), waited[4] == 5)


func test_the_back_off_stops_growing_at_60_seconds() -> void:
	setup()
	join()
	var waited: Array = []
	for i in 7:
		segment()
		var n: int = transport.sent.size()
		if transport.busy:
			answer(500)
		n = transport.sent.size()
		var start := clock.us
		while transport.sent.size() == n and clock.us - start < 100000000:
			idle(1000)
			if transport.sent.size() == n and clock.us - start >= 61000000:
				segment()
		waited.append(roundi((clock.us - start) / 1000000.0))
		if not transport.busy:
			break
	check("never more than 61 s between tries, got %s" % str(waited), waited.max() <= 61)


func test_no_connection_is_retried_and_dropped_after_2_minutes_of_failing() -> void:
	setup()
	join()
	var path := segment()
	var start := clock.us
	var last_try := start
	var tries := 0
	while clock.us - start < 200000000:
		if transport.busy:
			tries += 1
			last_try = clock.us
			answer(0, 10, HTTPRequest.RESULT_CANT_CONNECT)
		idle(1000)
	check("several tries, got %d" % tries, tries >= 4)
	check("none after 2 minutes", last_try - start < 120000000)
	check("the file is deleted", not FileAccess.file_exists(path))


func test_429_waits_for_retry_after_and_sends_the_same_segment() -> void:
	setup()
	join()
	segment()
	answer(429, 33)
	idle(32000)
	check("not before", transport.sent.size() == 1)
	idle(1500)
	check("then the same one", transport.sent.size() == 2 and seqs() == [0, 0])


func test_413_and_other_refusals_drop_the_segment_and_go_on() -> void:
	setup()
	join()
	for code in [413, 400, 411, 409]:
		var path := segment()
		answer(code)
		check("%d deletes it" % code, not FileAccess.file_exists(path) and not transport.busy)
		check("%d keeps recording" % code, rec.is_recording())


func test_404_and_410_delete_everything_and_block_until_the_call_ends() -> void:
	for code in [404, 410]:
		setup()
		transport.sent.clear()
		statuses.clear()
		join()
		segment()
		segment()  # waits behind the first
		rec.hold_uploads(true)
		native.live().capture(Fakes.GAME_HANDLE, 1, 1)  # a current segment, not yet written
		answer(code)
		idle(1000)
		check("%d: nothing left on disk" % code, left() == 0)
		check("%d: stopped and unticked" % code, not rec.is_recording() and not rec.consented())
		check("%d: says why" % code, statuses.back() == "screen recording stopped: the call ended")
		check("%d: the box cannot be ticked again in this call" % code, not rec.set_consent(true))
		rec.call_ended()
		rec.call_confirmed("ABCDEF", "Tess")
		check("%d: the next call may record" % code, rec.set_consent(true))
		frames(10)
		check("%d: and does" % code, rec.is_recording())
		segment()
		check("%d: and the hold is released" % code, transport.sent.size() == 2)
		answer(200)
		segment()
		check("%d: no hold on the later ones either" % code, transport.sent.size() == 3)
		cleanup()


func test_507_deletes_everything_but_the_box_can_be_ticked_again() -> void:
	setup()
	join()
	rec.hold_uploads(true)
	segment()
	segment()
	answer(507)
	idle(1000)
	check("nothing left", left() == 0 and transport.sent.size() == 1)
	check("stopped and unticked", not rec.is_recording() and not rec.consented())
	check("says why", statuses.back() == "screen recording stopped: the call's limit was reached")
	check("not blocked", rec.set_consent(true))
	frames(10)
	segment()
	answer(200)
	segment()
	check("the hold is released", transport.sent.size() == 3)


func test_an_ended_call_answering_410_leaves_the_new_call_s_hold() -> void:
	setup()
	join()
	segment()
	rec.call_ended()
	rec.call_confirmed("ABCDEF", "Tess")
	rec.hold_uploads(true)
	rec.set_consent(true)
	frames(10)
	answer(410)
	segment()
	answer(200)
	segment()
	check("still held", transport.sent.size() == 2)


func test_stop_uploads_the_current_and_the_waiting_segments() -> void:
	setup()
	join()
	segment()
	segment()
	rec.stop()  # the fake writes the current segment as it stops
	for i in 3:
		idle(1000)
		if transport.busy:
			answer(200)
	check("all three sent, got %s" % str(seqs()), seqs() == [0, 1, 2])
	check("nothing left", left() == 0)


func test_a_call_ending_uploads_what_is_left_under_its_own_code() -> void:
	setup()
	join()
	segment()
	rec.call_ended()
	rec.call_confirmed("ABCDEF", "Tess")
	for i in 3:
		idle(1000)
		if transport.busy:
			answer(200)
	check("both sent", transport.sent.size() == 2)
	check("to the call they were recorded in", str(transport.sent[1].url).contains("/calls/screen/" + CODE + "?"))
	check("nothing left", left() == 0)


func test_an_ended_call_answering_410_does_not_block_the_next_one() -> void:
	setup()
	join()
	segment()
	rec.call_ended()
	rec.call_confirmed("ABCDEF", "Tess")
	rec.set_consent(true)
	frames(10)
	answer(410)
	check("the new call still records", rec.is_recording() and rec.consented())


func test_quitting_deletes_the_current_and_the_waiting_segments() -> void:
	setup()
	join()
	segment()
	segment()
	native.live().capture(Fakes.GAME_HANDLE, 1, 1)
	var root := dir
	cleanup()  # the node leaves the tree, as at a quit
	check("nothing left on disk, not even the folder", DirAccess.get_directories_at(root).is_empty())
	check("the upload in flight is abandoned", transport.cancelled == 1)


func test_uploading_n_left_is_known_while_segments_remain() -> void:
	setup()
	join()
	segment()
	segment()
	native.live().finishes = false
	native.live().capture(Fakes.GAME_HANDLE, 1, 1)
	rec.call_ended()
	idle(100)
	check("three left, got %d" % rec.pending_uploads(), rec.pending_uploads() == 3)
	for r in native.instances:
		r.finishes = true
	for i in 4:
		idle(1000)
		if transport.busy:
			answer(200)
	check("none left", rec.pending_uploads() == 0)


func test_a_segment_over_6_mb_is_deleted_unsent() -> void:
	setup()
	join()
	var path := segment(60000, 6 * 1024 * 1024 + 1)
	check("not sent, not kept", transport.sent.is_empty() and not FileAccess.file_exists(path))


func test_a_failed_segment_starts_the_recorder_again_and_three_stop_the_video() -> void:
	setup()
	join()
	segment()
	answer(200)
	var first: Object = native.live()
	first.fail_segment()
	frames(2)
	check("a new recorder", native.live() != first and rec.is_recording())
	segment()
	check("same session, next seq", transport.field(1, "session") == transport.field(0, "session") and transport.field(1, "seq") == "1")
	answer(200)
	for i in 3:
		native.live().fail_segment()
		frames(2)
	check("stopped", not rec.is_recording() and not rec.consented())
	check("says why", statuses.back() == "screen recording stopped: the video could not be written")


func test_a_segment_over_6_mb_is_no_encoder_failure() -> void:
	setup()
	join()
	var recorder: Object = native.live()
	for i in 3:
		segment(60000, 6 * 1024 * 1024 + 1)
	check("the same recorder goes on", rec.is_recording() and native.live() == recorder and statuses.is_empty())
	for i in 2:
		native.live().fail_segment()
		frames(2)
	segment(60000, 6 * 1024 * 1024 + 1)
	native.live().fail_segment()
	frames(2)
	check("and it breaks a run of failures", rec.is_recording() and statuses.is_empty())


func test_the_log_says_why_a_segment_failed() -> void:
	setup()
	join()
	segment()
	var session := transport.field(0, "session")
	native.live().fail_segment()
	frames(2)
	var all := "\n".join(PackedStringArray(lines))
	check("why, got %s" % all, all.contains("action=segment failed: the encoder failed"))
	check("neither the code nor the session", not all.contains(CODE) and not all.contains(session.left(8)))


func test_the_log_has_the_answer_and_neither_the_code_nor_the_session() -> void:
	setup()
	join()
	segment()
	var session := transport.field(0, "session")
	for code in [503, 200]:
		answer(code)
		idle(6000)
	var all := "\n".join(PackedStringArray(lines))
	check("seq, at, status, action", all.contains("seq=0 ") and all.contains("status=503 action=backoff") and all.contains("status=200 action=ok"))
	check("never the code", not all.contains(CODE))
	check("never the session", session.length() == 32 and not all.contains(session) and not all.contains(session.left(8)))
