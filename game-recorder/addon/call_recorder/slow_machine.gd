extends RefCounted
## Judges each 5 s of recording by what the recorder itself costs. A game that is slow for its own reasons does not count.

const WINDOW_US := 5000000
const MAX_CAPTURE_US := 2000  # main thread, a captured frame, on average
const MAX_DROPPED := 0.2
const MAX_GPU_US := 2000  # the graphics card, a scaling copy, on average; where the driver has no timer, not judged

## The encoder thread's CPU time for a frame. 0: not judged, as an encoder that falls behind shows up as dropped frames.
var encoder_limit_us := 0
var over_in_a_row := 0

var _since_us := 0
var _base: Dictionary = {}


## A new recorder: its counts start at nothing.
func reset(now_us: int) -> void:
	_since_us = now_us
	_base = {}
	over_in_a_row = 0


## True once the window is over and judge() is to be asked.
func due(now_us: int) -> bool:
	return now_us - _since_us >= WINDOW_US


## `stats` is the native recorder's. Returns how many windows in a row have now been over.
func judge(now_us: int, stats: Dictionary) -> int:
	var captured := _gained(stats, "captured")
	if captured > 0:  # nothing drawn says nothing
		var encoded := _gained(stats, "encoded")
		var over := _gained(stats, "main_us") > captured * MAX_CAPTURE_US or _gained(stats, "dropped") > captured * MAX_DROPPED
		var timed := _gained(stats, "gpu_timed")
		if timed > 0:
			over = over or _gained(stats, "gpu_us") > timed * MAX_GPU_US
		if encoder_limit_us > 0 and encoded > 0:
			over = over or _gained(stats, "encoder_cpu_us") > encoded * encoder_limit_us
		over_in_a_row = over_in_a_row + 1 if over else 0
	_since_us = now_us
	_base = stats.duplicate()
	return over_in_a_row


func _gained(stats: Dictionary, key: String) -> int:
	return int(stats.get(key, 0)) - int(_base.get(key, 0))
