extends Node
## Records the game's own picture for a recorded dev call and uploads it to the hive hub, one segment of about a minute per
## POST /calls/screen/<code>. Add it once, as an autoload named CallRecorder, so that it lives as long as the game; it has no
## class_name, because one of the same name would stop that autoload loading. It records only while the call is confirmed and
## the tester's box is ticked. Protocol: claude-hive docs/hub/call-recorder.md.

signal recording_changed()  ## is_recording() or consented() changed
signal status_changed(text: String)  ## a line to show the tester

const Clock := preload("clock.gd")
const Native := preload("native.gd")
const SlowMachine := preload("slow_machine.gd")
const RunFolder := preload("run_folder.gd")
const Marks := preload("marks.gd")
const Uploader := preload("uploader.gd")
const ConsentBox := preload("consent_box.gd")

const HUB_URL := "https://hive-hub.fly.dev"
const CONSENT_LABEL := "Also record the game screen (only the game, no sound)"
const TEXT_UNAVAILABLE := "screen recording isn't available on this computer"
const TEXT_ENDED := "screen recording stopped: the call ended"
const TEXT_FULL := "screen recording stopped: the call's limit was reached"
const TEXT_FAILED := "screen recording stopped: the video could not be written"
const TEXT_SLOW := "screen recording stopped: this computer is too slow"
# The hub's code alphabet: no 0, 1, O, I or L.
const CODE_ALPHABET := "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
const CODE_LENGTH := 6
const NAME_MAX := 40
const DEFAULT_NAME := "player"

const WIDTH := 854
const HEIGHT := 480
const FPS := 15
const SLOW_FPS := 7
const STAMP_EVERY_US := 60 * 1000000
const KBPS := 500
const MAX_SEGMENT_BYTES := 6 * 1024 * 1024
const MAX_DUR_MS := 180000
const MAX_SEQ := 999
const MAX_FAILED_SEGMENTS := 3  # in a row
const RETRY_WINDOW_US := 120 * 1000000  # from a segment's first try
const MAX_WAITING := 4  # finished segments not being sent
const HELD_WAITING := 2  # of which a hold keeps back
const MAX_AGE_MS := 9 * 60 * 1000  # the hub refuses an `at` over 10 minutes old
const BACKOFF_SECONDS: Array[int] = [5, 10, 20, 40, 60]
const WARM_FRAMES := 3  # captured, then a few frames for the graphics card to hand them over
const WARM_STOP_FRAME := 5
const WARM_LIMIT_US := 2000000
const WARM_FINISH_LIMIT_US := 10000000  # for the warm-up's file, once it has been told to stop
const DRAW_STALLED_US := 500000  # no frame this long (minimized): the timer collects finished segments instead
const NOTICE_US := 10 * 1000000  # how long the screen says why a recording ended

var hub_url: String = HUB_URL
var folder_root: String = "user://call_recorder"
var log_sink: Callable
var auto_drive := true  # false: the owner calls frame() and tick() itself (tests)
var show_badge := true  ## false only for a game that shows its own recording mark and Stop button
## See slow_machine.gd.
var encoder_limit_us: int:
	get:
		return _slow.encoder_limit_us
	set(value):
		_slow.encoder_limit_us = value

# The outside parts. Set them before the node enters the tree to replace them.
var clock: Object = Clock.new()
var native: Object = Native.new()
var transport: Object = null

var _consent := false
var _code := ""
var _player := DEFAULT_NAME
var _blocked := false  # the hub closed the call: no recording until it ends
var _refused := false  # the library said no: not available for the rest of this run
var _warmed := false
var _warm: Dictionary = {}
var _stuck: Object = null  # a warm-up's recorder that never finished: freeing it would wait for its thread
var _live: Dictionary = {}  # the job recording the game: {native, session}
var _draining: Array = []  # stopped jobs whose last segments are still being written
var _queue: Array = []  # finished segments waiting to be sent, oldest first
var _flying: Dictionary = {}  # the one segment being sent
var _hold := false
var _call := 0  # counts the calls that have ended: a hold is for this one's segments only
var _wait_until_us := 0  # no send before this (429 wait or back-off)
var _backoff_step := 0
var _next_capture_us := 0
var _last_frame_us := 0
var _fps := FPS  # goes down on a slow machine, and never back up
var _slow := SlowMachine.new()
var _marks := Marks.new()
var _notice := ""  # why the last recording ended by itself
var _notice_until_us := 0
var _run_dir := ""
var _stamped_us := 0


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	if not transport:
		transport = Uploader.new()
		transport.clock = clock
	_run_dir = RunFolder.open(folder_root, clock.now_ms())
	_stamped_us = clock.mono_us()
	add_child(_marks)
	_marks.stop_pressed.connect(stop)
	recording_changed.connect(_show_marks)
	set_process(auto_drive)


func _enter_tree() -> void:
	if auto_drive:
		RenderingServer.frame_post_draw.connect(frame)


# The game is quitting: nothing recorded stays on the disk.
func _exit_tree() -> void:
	if RenderingServer.frame_post_draw.is_connected(frame):
		RenderingServer.frame_post_draw.disconnect(frame)
	if not _flying.is_empty():
		transport.cancel()
	for job: Dictionary in [_live, _warm] + _draining:
		if not job.is_empty():
			job.native.stop()
			job.erase("native")  # the library's last reference: it finishes its file before the folder goes
	_live = {}
	_warm = {}
	_draining.clear()
	_queue.clear()
	_flying = {}
	_code = ""
	_consent = false
	RunFolder.remove(_run_dir)


func _process(_delta: float) -> void:
	tick()


# --- Pure rules ---------------------------------------------------------------

## The code upper-cased and trimmed, or "" when it is not a call code.
static func normalize_code(raw: String) -> String:
	var code := raw.strip_edges().to_upper()
	if code.length() != CODE_LENGTH:
		return ""
	for c in code:
		if not CODE_ALPHABET.contains(c):
			return ""
	return code


static func clean_name(raw: String) -> String:
	var n := raw.strip_edges().left(NAME_MAX).strip_edges()
	return DEFAULT_NAME if n.is_empty() else n


## What to do with the hub's answer: ok, stop, full, wait, backoff or drop.
static func decide(result: int, code: int) -> String:
	if result != HTTPRequest.RESULT_SUCCESS or code >= 500 and code != 507:
		return "backoff"
	if code >= 200 and code < 300:
		return "ok"
	if code == 404 or code == 410:
		return "stop"
	if code == 507:
		return "full"
	if code == 429:
		return "wait"
	return "drop"  # 400, 411, 413 and the rest: the segment is bad


static func backoff_seconds(step: int) -> int:
	return BACKOFF_SECONDS[clampi(step, 0, BACKOFF_SECONDS.size() - 1)]


# --- The game's side ----------------------------------------------------------

## Can this computer record? False turns the box off.
func available() -> bool:
	return not _refused and native.available()


## The tester's box. Never saved. Returns whether it is now ticked.
func set_consent(on: bool) -> bool:
	if on == _consent:
		return _consent
	if not on:
		_consent = false
		_stop_live()
		recording_changed.emit()
		return false
	if not available():
		status_changed.emit(TEXT_UNAVAILABLE)
		return false
	if _blocked:
		return false
	_consent = true
	_advance()
	recording_changed.emit()
	return _consent


func consented() -> bool:
	return _consent


## The call confirmed the tester's code. A different code is a different call.
func call_confirmed(code: String, player: String) -> void:
	var normalized := normalize_code(code)
	if normalized == "" or normalized == _code:
		return
	if _code != "":
		call_ended()
	_code = normalized
	_player = clean_name(player)
	_blocked = false
	_advance()


## The call ended or the tester left it.
func call_ended() -> void:
	_stop_live()
	_code = ""
	_consent = false
	_blocked = false
	_hold = false
	_call += 1
	recording_changed.emit()


## The game may hold uploads while a round is on.
func hold_uploads(on: bool) -> void:
	_hold = on


## Finished segments not yet uploaded: quitting now would lose them.
func pending_uploads() -> int:
	var writing := _draining.filter(func(job: Dictionary) -> bool: return not job.session.dead)
	return _queue.size() + (0 if _flying.is_empty() else 1) + writing.size()


## Record no more. What is already recorded is still uploaded.
func stop() -> void:
	set_consent(false)


func is_recording() -> bool:
	return not _live.is_empty()


## A CheckBox with the exact label, unticked, that follows this recorder.
func make_consent_box() -> CheckBox:
	var box := ConsentBox.new()
	box.setup(self, CONSENT_LABEL, TEXT_UNAVAILABLE)
	return box


# --- Driving ------------------------------------------------------------------

## Once per drawn frame (RenderingServer.frame_post_draw).
func frame() -> void:
	_last_frame_us = clock.mono_us()
	if not _warm.is_empty():
		_warm_frame()
	elif not _live.is_empty():
		_take(_live)  # first: it frees the slots of the pictures that have arrived
		if not _live.is_empty():  # a failed segment may have ended the video
			_capture()
			_judge()


## Once per process frame, drawn or not.
func tick() -> void:
	var stalled: bool = clock.mono_us() - _last_frame_us >= DRAW_STALLED_US
	if not _live.is_empty() and stalled:
		_take(_live)
	_drain()
	_warm_check()
	_pump()
	if clock.mono_us() - _stamped_us >= STAMP_EVERY_US:
		_stamped_us = clock.mono_us()
		RunFolder.touch(_run_dir, clock.now_ms())
	_show_marks()


func _show_marks() -> void:
	var left := pending_uploads() if _code == "" else 0
	var notice := _notice if clock.mono_us() < _notice_until_us else ""
	_marks.show_state(show_badge and is_recording(), is_recording(), left if show_badge else 0, notice if show_badge else "")


# A recording ended by itself: the game is told, and so is the player, on the screen.
func _tell(text: String) -> void:
	_notice = text
	_notice_until_us = clock.mono_us() + NOTICE_US
	status_changed.emit(text)


# A slow machine gets half the frames; still too much, and the video stops. The segments there are still go up.
func _judge() -> void:
	if _live.is_empty() or not _slow.due(clock.mono_us()):
		return
	var over := _slow.judge(clock.mono_us(), _live.native.stats())
	if over >= 1:
		_fps = SLOW_FPS
	if over >= 2:
		_stop_live()
		_consent = false
		_tell(TEXT_SLOW)
		recording_changed.emit()


# --- Recording ----------------------------------------------------------------

## Starts what the two consents now allow: the warm-up first, the game's picture only with a confirmed call and the box.
func _advance() -> void:
	if not _consent or not _warm.is_empty() or not _live.is_empty():
		return
	if not _warmed:
		_start_warm_up()
	elif _code != "":
		_start_recording({"code": _code, "player": _player, "id": Crypto.new().generate_random_bytes(16).hex_encode(),
				"call": _call, "seq": 0, "stored": false, "failed": 0, "dead": false})
		recording_changed.emit()


func _start_recording(session: Dictionary) -> void:
	var recorder: Object = native.make()
	if not recorder.start(_run_dir, WIDTH, HEIGHT, _fps, KBPS):
		_refuse(recorder)
		return
	_notice = ""
	_live = {"native": recorder, "session": session}
	_next_capture_us = 0
	_slow.reset(clock.mono_us())


func _stop_live() -> void:
	if _live.is_empty():
		return
	_live.native.stop()
	_draining.append(_live)
	_live = {}


func _refuse(recorder: Object, why: String = "") -> void:
	_log(-1, 0, 0, "unavailable: " + (why if why else str(recorder.stats().get("reason", ""))))
	_refused = true
	_consent = false
	if _warmed:
		_tell(TEXT_UNAVAILABLE)
	else:  # the warm-up: the box's own screen is open
		status_changed.emit(TEXT_UNAVAILABLE)
	recording_changed.emit()


func _capture() -> void:
	var now: int = clock.mono_us()
	if now < _next_capture_us:
		return
	_next_capture_us = maxi(_next_capture_us + 1000000 / _fps, now)
	var picture: Dictionary = native.game_picture(self)
	_live.native.capture(picture.handle, picture.width, picture.height)


## Collects the job's finished segments.
func _take(job: Dictionary) -> void:
	var session: Dictionary = job.session
	for segment: Dictionary in job.native.poll():
		var path := str(segment.path)
		if session.dead:
			DirAccess.remove_absolute(path)
		elif str(segment.error) != "" or path == "":
			_segment_failed(job, str(segment.error))
		elif int(segment.bytes) > MAX_SEGMENT_BYTES or int(segment.dur) < 1 or int(segment.dur) > MAX_DUR_MS or session.seq > MAX_SEQ:
			session.failed = 0  # the encoder wrote it: the segment is bad, not the recorder
			_log(session.seq, int(segment.at), 0, "invalid")
			DirAccess.remove_absolute(path)
		else:
			session.failed = 0
			_queue.append({"path": path, "seq": session.seq, "at": int(segment.at), "dur": int(segment.dur), "session": session, "first_try_us": -1})
			session.seq += 1
			_cap()


# After an encoder error the library writes nothing more, so a new recorder takes over, three times at most.
func _segment_failed(job: Dictionary, error: String) -> void:
	var session: Dictionary = job.session
	_log(session.seq, 0, 0, "segment failed: " + error)
	if not is_same(job, _live):
		return
	session.failed += 1
	_stop_live()
	if session.failed < MAX_FAILED_SEGMENTS:
		_start_recording(session)
		return
	_consent = false
	_tell(TEXT_FAILED)
	recording_changed.emit()


func _drain() -> void:
	for job: Dictionary in _draining.duplicate():
		var finished: bool = job.native.stats().finished  # read first: what poll() then gives is everything
		_take(job)
		if finished:
			_draining.erase(job)


# --- The warm-up ---------------------------------------------------------------

# The first start of a driver can take a frame of 60 ms or more, so it is taken when the box is ticked, on a blank picture of
# the addon's own, and the file is deleted at once.
func _start_warm_up() -> void:
	var recorder: Object = native.make()
	var folder := _run_dir.path_join("warm")
	if not recorder.start(folder, WIDTH, HEIGHT, FPS, KBPS):
		_refuse(recorder)
		return
	_warm = {"native": recorder, "folder": folder, "frames": 0, "since": clock.mono_us(), "stopped": false, "stopped_us": 0, "error": ""}


func _warm_frame() -> void:
	if _warm.stopped:
		return
	if _warm.frames < WARM_FRAMES:
		var picture: Dictionary = native.blank_picture()
		_warm.native.capture(picture.handle, picture.width, picture.height)
	_warm.frames += 1
	_warm_poll()
	if _warm.frames >= WARM_STOP_FRAME:
		_warm_stop()


func _warm_stop() -> void:
	_warm.stopped = true
	_warm.stopped_us = clock.mono_us()
	_warm.native.stop()


func _warm_poll() -> void:
	for segment: Dictionary in _warm.native.poll():
		if str(segment.error) != "":
			_warm.error = str(segment.error)
		else:
			DirAccess.remove_absolute(str(segment.path))


func _warm_check() -> void:
	if _warm.is_empty():
		return
	if not _warm.stopped:
		if clock.mono_us() - int(_warm.since) >= WARM_LIMIT_US:
			_warm_stop()
		return
	var finished: bool = _warm.native.stats().finished
	_warm_poll()
	if not finished:
		if clock.mono_us() - int(_warm.stopped_us) >= WARM_FINISH_LIMIT_US:
			_stuck = _warm.native
			_warm = {}
			_refuse(_stuck, "the warm-up did not finish")
		return
	var warm := _warm
	_warm = {}
	RunFolder.remove(str(warm.folder))
	if warm.error:
		_refuse(warm.native, str(warm.error))
		return
	_warmed = true
	_advance()


# --- Upload -------------------------------------------------------------------

func _pump() -> void:
	_prune()
	if not _flying.is_empty():
		var result: Dictionary = transport.poll()
		if not result.is_empty():
			_answered(result)
	if _flying.is_empty() and clock.mono_us() >= _wait_until_us:
		var item := _next()
		if not item.is_empty():
			_queue.erase(item)
			_send(item)


# A session's first segment goes even during a hold: the call notes only link sessions that have a stored segment.
func _next() -> Dictionary:
	for item: Dictionary in _queue:
		if not item.session.stored:
			return item
	if _hold:
		for item: Dictionary in _queue:
			if item.session.call != _call:  # an ended call's are released
				return item
		if _queue.size() <= HELD_WAITING:
			return {}
	return {} if _queue.is_empty() else _queue[0]


func _cap() -> void:
	while _queue.size() > MAX_WAITING:
		_give_up(_queue[0], "queue full")


func _prune() -> void:
	var now_us: int = clock.mono_us()
	for item: Dictionary in _queue.duplicate():
		if clock.now_ms() - item.at > MAX_AGE_MS:
			_give_up(item, "stale")
		elif item.first_try_us >= 0 and now_us - item.first_try_us >= RETRY_WINDOW_US:
			_give_up(item, "expired")
			_backoff_step = 0


func _give_up(item: Dictionary, why: String) -> void:
	_log(item.seq, item.at, 0, why)
	DirAccess.remove_absolute(item.path)
	_queue.erase(item)


func _send(item: Dictionary) -> void:
	_flying = item
	if item.first_try_us < 0:
		item.first_try_us = clock.mono_us()
	var session: Dictionary = item.session
	# The transport adds `at` and `sentAt`, taken just before the headers go out.
	var url := "%s/calls/screen/%s?player=%s&session=%s&seq=%d&dur=%d" % [hub_url, str(session.code).uri_encode(),
			str(session.player).uri_encode(), session.id, item.seq, item.dur]
	var error: int = transport.send({"url": url, "at": item.at, "file": item.path, "headers": PackedStringArray(["Content-Type: video/mp4"])})
	if error != OK:
		_answered({"result": HTTPRequest.RESULT_CANT_CONNECT, "code": 0, "retry_after": 0})


func _answered(result: Dictionary) -> void:
	var item := _flying
	_flying = {}
	var action := decide(result.result, result.code)
	_log(item.seq, item.at, result.code, action)
	match action:
		"ok", "drop":
			item.session.stored = item.session.stored or action == "ok"
			DirAccess.remove_absolute(item.path)
			_backoff_step = 0
			_wait_until_us = 0
		"wait":
			_queue.push_front(item)
			_cap()
			_wait_until_us = clock.mono_us() + int(result.retry_after) * 1000000
		"backoff":
			_queue.push_front(item)
			_cap()
			_wait_until_us = clock.mono_us() + backoff_seconds(_backoff_step) * 1000000
			_backoff_step += 1
		"stop":
			_delete_footage(item, true, TEXT_ENDED)
		"full":
			_delete_footage(item, false, TEXT_FULL)


# 404, 410 and 507: everything recorded for that call is deleted, and its video stops.
func _delete_footage(answered: Dictionary, block: bool, text: String) -> void:
	var code := str(answered.session.code)
	DirAccess.remove_absolute(answered.path)
	for item: Dictionary in _queue.duplicate():
		if item.session.code == code:
			_give_up(item, "deleted")
	for job: Dictionary in [_live] + _draining:
		if not job.is_empty() and job.session.code == code:
			job.session.dead = true
	if code != _code:  # an earlier call: this one's recording and hold stay as they are
		if _code == "":
			status_changed.emit(text)
		return
	_hold = false
	var recording := is_recording()
	_stop_live()
	_consent = false
	_blocked = _blocked or block
	if recording:
		_tell(text)
	else:
		status_changed.emit(text)
	recording_changed.emit()


# --- Log ----------------------------------------------------------------------

## One line per event. Never the call code or the session id.
func _log(seq: int, at: int, status: int, action: String) -> void:
	var line := "[CallRecorder] seq=%d at=%d status=%d action=%s" % [seq, at, status, action]
	if log_sink.is_valid():
		log_sink.call(line)
	else:
		print(line)
