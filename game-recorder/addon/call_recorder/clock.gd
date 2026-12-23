extends RefCounted
## The recorder's time: the wall clock for `at` and `sentAt`, a clock that never steps for waits and pacing.


func now_ms() -> int:
	return int(Time.get_unix_time_from_system() * 1000.0)


func mono_us() -> int:
	return Time.get_ticks_usec()
