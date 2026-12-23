extends Node
## Confirms a call code the way Match3 does (its CallLink.gd): a `join` event to POST <hub>/calls/game/<code>, confirmed when the
## hub takes it, then an empty batch every 30 s so that an ended call is noticed. A game that also sends its state to the call
## has all of this already. A call code is never logged. Protocol: claude-hive docs/hub/call-recorder.md, "Game state".

signal confirmed(code: String, player: String)
signal ended(text: String)  ## the call is over, or the hub would not take the code
signal status_changed(text: String)

const Recorder := preload("res://addons/call_recorder/call_recorder.gd")
const TICK_S := 5.0
const LIVENESS_US := 30 * 1000000

var _request := HTTPRequest.new()
var _timer := Timer.new()
var _url := ""
var _code := ""
var _game := ""
var _player := ""
var _confirmed := false
var _sent_us := 0


func _ready() -> void:
	_request.timeout = 15.0
	add_child(_request)
	_request.request_completed.connect(_answered)
	_timer.wait_time = TICK_S
	add_child(_timer)
	_timer.timeout.connect(_tick)


## False, with a status line, for a code that cannot be one.
func join(hub: String, game: String, raw_code: String, player: String) -> bool:
	var code := Recorder.normalize_code(raw_code)
	if code == "":
		status_changed.emit("call code not found, check it")
		return false
	_end()
	_code = code
	_game = game
	_player = Recorder.clean_name(player)
	_url = "%s/calls/game/%s" % [hub, code]
	status_changed.emit("joining...")
	_timer.start()
	_send("join")
	return true


func leave() -> void:
	if _confirmed:
		_request.cancel_request()
		_send("leave")  # the answer is not waited for
		_timer.stop()
		_code = ""
		_confirmed = false
	else:
		_end()


func _end() -> void:
	_request.cancel_request()
	_timer.stop()
	_code = ""
	_confirmed = false


func _tick() -> void:
	if not _confirmed:
		_send("join")
	elif Time.get_ticks_usec() - _sent_us >= LIVENESS_US:
		_send("")


# `kind` "" sends no event: it only asks whether the call is still on.
func _send(kind: String) -> void:
	if _request.get_http_client_status() != HTTPClient.STATUS_DISCONNECTED:
		return
	var now := int(Time.get_unix_time_from_system() * 1000.0)
	var events: Array = [] if kind == "" else [{"at": now, "kind": kind, "state": {}}]
	var body := {"game": _game, "version": "sample", "player": _player, "sentAt": now, "events": events}
	_sent_us = Time.get_ticks_usec()
	_request.request(_url, PackedStringArray(["Content-Type: application/json"]), HTTPClient.METHOD_POST, JSON.stringify(body))


func _answered(result: int, status: int, _headers: PackedStringArray, body: PackedByteArray) -> void:
	if _code == "" or result != HTTPRequest.RESULT_SUCCESS:
		return  # the next tick tries again
	var reply: Variant = JSON.parse_string(body.get_string_from_utf8())
	var answer: Dictionary = reply if reply is Dictionary else {}
	var text := ""
	if status >= 200 and status < 300:
		if _confirmed:
			return
		if int(answer.get("accepted", 0)) > 0:
			_confirmed = true
			confirmed.emit(_code, _player)
			return
		text = "this call is full"
	elif status == 404:
		text = "call ended" if _confirmed else "call code not found, check it"
	elif status == 410:
		text = "call ended"
	elif status == 400 and not _confirmed:
		text = str(answer.get("error", "couldn't join the call"))
	else:
		return  # 429, 5xx: later
	_end()
	ended.emit(text)
