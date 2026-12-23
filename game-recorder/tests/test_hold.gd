extends "res://t.gd"
## Holding uploads for a round, and the queue.


## Answers every request with 200 until nothing is left to send.
func deliver(rounds: int = 12) -> void:
	for i in rounds:
		idle(1000)
		if transport.busy:
			answer(200)


func seqs() -> Array:
	var out: Array = []
	for i in transport.sent.size():
		out.append(int(transport.field(i, "seq")))
	return out


## Recording with uploads held, the session's first segment already stored.
func held() -> void:
	setup()
	join()
	rec.hold_uploads(true)
	segment()
	answer(200)


func test_a_session_s_first_segment_is_sent_during_a_hold() -> void:
	setup()
	rec.hold_uploads(true)
	join()
	segment()
	check("sent at once", seqs() == [0])
	answer(200)
	segment()
	frames(30)
	check("the next one is held", seqs() == [0])
	rec.stop()
	idle(2000)
	rec.set_consent(true)
	frames(10)
	segment()
	check("the new session's first goes past the held ones, got %s" % str(seqs()), transport.sent.size() == 2
			and transport.field(1, "session") != transport.field(0, "session") and transport.field(1, "seq") == "0")


func test_the_first_segment_stays_urgent_until_one_is_stored() -> void:
	setup()
	rec.hold_uploads(true)
	join()
	segment()
	answer(503)
	idle(6000)
	check("retried during the hold", seqs() == [0, 0])


func test_at_most_2_wait_during_a_hold_and_a_third_sends_the_oldest() -> void:
	held()
	segment()
	segment()
	idle(5000)
	check("two wait", seqs() == [0])
	segment()
	check("the third sends the oldest", seqs() == [0, 1])
	answer(200)
	idle(5000)
	check("and two wait again", seqs() == [0, 1] and rec.pending_uploads() == 2)
	rec.hold_uploads(false)
	deliver()
	check("released, in order, got %s" % str(seqs()), seqs() == [0, 1, 2, 3])


func test_at_most_4_wait_and_the_oldest_is_dropped() -> void:
	setup()
	join()
	var paths: Array = []
	for i in 7:
		paths.append(segment())
	check("one in flight, four waiting", rec.pending_uploads() == 5)
	check("the oldest waiting are deleted", not FileAccess.file_exists(paths[1]) and not FileAccess.file_exists(paths[2]) and FileAccess.file_exists(paths[3]))
	answer(200)
	deliver()
	check("got %s" % str(seqs()), seqs() == [0, 3, 4, 5, 6])


func test_a_segment_older_than_9_minutes_is_dropped() -> void:
	held()
	var path := segment()
	idle(7 * 60 * 1000)  # 8 minutes after its first frame
	check("kept at 8 minutes", FileAccess.file_exists(path))
	idle(62 * 1000)
	check("dropped after 9", not FileAccess.file_exists(path) and rec.pending_uploads() == 0)
	rec.hold_uploads(false)
	idle(2000)
	check("never sent", seqs() == [0])


func test_stop_during_a_hold_keeps_the_segments_until_the_round_ends() -> void:
	held()
	segment()
	rec.stop()
	idle(10000)
	check("held after Stop", seqs() == [0] and rec.pending_uploads() == 2)
	rec.hold_uploads(false)
	deliver()
	check("sent when the round ends", seqs() == [0, 1, 2])


func test_a_call_ending_releases_the_hold() -> void:
	held()
	segment()
	rec.call_ended()
	deliver()
	check("everything sent, got %s" % str(seqs()), seqs() == [0, 1, 2])


func test_a_new_call_s_hold_does_not_hold_an_ended_call_s_segments() -> void:
	for next: String in ["ABCDEF", CODE]:  # another call, or the same one joined again
		setup()
		transport.sent.clear()
		join()
		segment()
		segment()  # waits behind the first
		rec.call_ended()
		var ended: int = rec.pending_uploads()
		rec.call_confirmed(next, "Tess")
		rec.hold_uploads(true)
		deliver()
		check("%s: all %d of the ended call sent, got %s" % [next, ended, str(seqs())], ended == 3 and seqs() == [0, 1, 2])
		rec.set_consent(true)
		frames(10)
		for i in 3:
			segment()
			deliver(2)
		check("%s: the new call's are held, got %s" % [next, str(seqs())], seqs() == [0, 1, 2, 0] and rec.pending_uploads() == 2)
		cleanup()


## The worst case the plan allows: at the call's end two wait (full hold), one is in flight and fails once, and the current one
## is still to be written. All must be in within the hub's 3-minute grace, at full size and the limited speed.
func test_a_call_ending_with_a_full_hold_an_upload_in_flight_and_one_retry_finishes_within_3_minutes() -> void:
	held()
	for i in 3:
		segment(60000, 1000)
	check("seq 1 in flight, two waiting", seqs() == [0, 1] and rec.pending_uploads() == 3)
	var began := clock.us
	rec.call_ended()
	var transfer_ms := int(3.75 * 1024 * 1024 / 125000.0 * 1000.0)  # a full segment at 1 Mbit/s
	var failed := false
	while rec.pending_uploads() > 0 and clock.us - began < 200000000:
		idle(transfer_ms if transport.busy else 1000)
		if transport.busy:
			answer(200 if failed else 503)
			failed = true
	check("all stored, got %s" % str(seqs()), seqs() == [0, 1, 1, 2, 3, 4])
	check("within 3 minutes, took %d s" % ((clock.us - began) / 1000000), clock.us - began < 180000000)
