extends Node
## `-- bench`: what recording costs the frame time at 60 frames a second (V3 of docs/plans/640-desktop-call-recorder.md). Turns
## recording off and on in turn, over a segment change and an upload. Uploads go to a hub of its own on 127.0.0.1, which takes
## them and throws them away, so it needs no call and sends nothing off the computer. Leave the window in front.
## Arguments after "bench", all optional: runs=5 secs=60 settle=5 out=<file> load=<steps> (a full-window shader of that many
## steps, for a graphics card that is kept busy; default none). ANGLE: start the program with --rendering-driver opengl3_angle.

const CODE := "BENCH2"
const STEADY_P99_MS := 20.0
const MAX_MEAN_RISE_MS := 0.5
const MAX_P99_RISE_MS := 2.0
const LONG_FRAME_MS := 33.4  # two frames at 60 a second

var runs := 5
var secs := 60.0
var settle := 5.0
var out := ""
var load_steps := 0

var _stats: Dictionary = {}  # the recorder's, as last seen while it recorded
var _fps := 0

var _server := TCPServer.new()
var _peers: Array = []
var _uploads := 0
var _upload_bytes := 0
var _frames := PackedFloat64Array()
var _measuring := false
var _last_us := 0
var _lines := PackedStringArray()


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	for a in OS.get_cmdline_user_args():
		var kv := a.split("=", true, 1)
		match kv[0]:
			"runs": runs = int(kv[1])
			"secs": secs = float(kv[1])
			"settle": settle = float(kv[1])
			"out": out = kv[1]
			"load": load_steps = int(kv[1])
	DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)
	Engine.max_fps = 60
	get_window().always_on_top = true
	if load_steps > 0:
		_add_load()
	_server.listen(0, "127.0.0.1")
	CallRecorder.hub_url = "http://127.0.0.1:%d" % _server.get_local_port()
	CallRecorder.status_changed.connect(func(text: String) -> void: _say("recorder: " + text))
	RenderingServer.frame_post_draw.connect(_after_draw)
	_run_all()


func _after_draw() -> void:
	var now := Time.get_ticks_usec()
	if _measuring and _last_us:
		_frames.append((now - _last_us) / 1000.0)
	_last_us = now


func _run_all() -> void:
	_say("%s %s, Godot %s" % [OS.get_name(), OS.get_version(), Engine.get_version_info().string])
	_say("%s, driver %s, %s" % [OS.get_processor_name(), RenderingServer.get_current_rendering_driver_name(), RenderingServer.get_video_adapter_api_version()])
	_say("Window %s, capped at 60 fps, vsync off, %d runs of %.0f s each way, settle %.0f s, shader load %d" % [
			get_window().size, runs, secs, settle, load_steps])
	if not CallRecorder.available():
		_finish("BLOCKED: recording is not available here")
		return
	var off_all := PackedFloat64Array()
	var on_all := PackedFloat64Array()
	var steady := true
	for i in runs:
		var off: PackedFloat64Array = await _measure()
		off_all.append_array(off)
		steady = steady and _p99(off) < STEADY_P99_MS
		_say("run %d off: %s" % [i + 1, _summary(off)])

		CallRecorder.call_confirmed(CODE, "bench")
		CallRecorder.set_consent(true)
		if not await _until(func() -> bool: return CallRecorder.is_recording(), 10.0):
			_finish("BLOCKED: recording did not start")
			return
		var uploads_before := _uploads + _peers.size()
		var on: PackedFloat64Array = await _measure()
		on_all.append_array(on)
		var still: bool = CallRecorder.is_recording()
		var began := _uploads + _peers.size() - uploads_before
		_say("run %d on:  %s, uploads begun while measuring %d%s" % [i + 1, _summary(on), began, "" if still else ", RECORDING STOPPED"])
		_say("run %d recorder: %d captured, %d dropped, %.2f ms of the main thread each, readback %s, %d fps" % [i + 1, _stats.captured,
				_stats.dropped, _stats.main_us / 1000.0 / maxi(_stats.captured, 1), _stats.readback, _fps])
		CallRecorder.call_ended()
		if not await _until(func() -> bool: return CallRecorder.pending_uploads() == 0, 240.0):
			_finish("BLOCKED: the uploads did not finish")
			return
	_say("")
	_say("all off: %s" % _summary(off_all))
	_say("all on:  %s" % _summary(on_all))
	_say("rise: mean %+.2f ms (limit %.1f), p99 %+.2f ms (limit %.1f), frames over 33 ms %d off and %d on; %d uploads, %d bytes" % [
			_mean(on_all) - _mean(off_all), MAX_MEAN_RISE_MS, _p99(on_all) - _p99(off_all), MAX_P99_RISE_MS,
			_long(off_all), _long(on_all), _uploads, _upload_bytes])
	if not steady:
		_finish("BLOCKED: the baseline was not steady (a run with recording off had p99 of %.0f ms or more)" % STEADY_P99_MS)
	elif _mean(on_all) - _mean(off_all) <= MAX_MEAN_RISE_MS and _p99(on_all) - _p99(off_all) <= MAX_P99_RISE_MS and _long(on_all) <= _long(off_all):
		_finish("PASS")
	else:
		_finish("FAIL: over a limit")


# The addon has no call for the recorder's own counts, so the bench looks inside it.
func _note_stats() -> void:
	if CallRecorder.is_recording():
		_stats = CallRecorder._live.native.stats()
		_fps = CallRecorder._fps


func _add_load() -> void:
	var shader := Shader.new()
	shader.code = "shader_type canvas_item; void fragment(){ float a=0.0; for(int i=0;i<%d;i++){ a+=sin(UV.x*float(i)+TIME)*cos(UV.y*float(i)-a);} COLOR=vec4(fract(a),fract(a*0.5),UV.x,0.25);}" % load_steps
	var rect := ColorRect.new()
	rect.size = get_viewport().get_visible_rect().size
	rect.material = ShaderMaterial.new()
	rect.material.shader = shader
	add_child(rect)


func _measure() -> PackedFloat64Array:
	await get_tree().create_timer(settle).timeout
	_frames = PackedFloat64Array()
	_measuring = true
	await get_tree().create_timer(secs).timeout
	_measuring = false
	return _frames.duplicate()


func _until(done: Callable, limit_s: float) -> bool:
	var began := Time.get_ticks_msec()
	while not done.call():
		if Time.get_ticks_msec() - began > limit_s * 1000:
			return false
		await get_tree().process_frame
	return true


func _finish(verdict: String) -> void:
	_say("BENCH " + verdict)
	if out != "":
		var file := FileAccess.open(out, FileAccess.WRITE)
		if file:
			file.store_string("\n".join(_lines) + "\n")
	get_tree().quit(0 if verdict == "PASS" else 1)


func _say(line: String) -> void:
	_lines.append(line)
	print(line)


func _summary(a: PackedFloat64Array) -> String:
	var worst := 0.0
	for x in a:
		worst = maxf(worst, x)
	return "mean %.2f ms, p99 %.2f ms, worst %.1f ms, %d over 33 ms, %d frames" % [_mean(a), _p99(a), worst, _long(a), a.size()]


func _mean(a: PackedFloat64Array) -> float:
	var sum := 0.0
	for x in a:
		sum += x
	return sum / maxi(a.size(), 1)


func _p99(a: PackedFloat64Array) -> float:
	if a.is_empty():
		return 0.0
	var b := a.duplicate()
	b.sort()
	return b[mini(int(b.size() * 0.99), b.size() - 1)]


func _long(a: PackedFloat64Array) -> int:
	var n := 0
	for x in a:
		if x > LONG_FRAME_MS:
			n += 1
	return n


# --- The bench's own hub -------------------------------------------------------

func _process(_delta: float) -> void:
	_note_stats()
	while _server.is_connection_available():
		_peers.append({"tcp": _server.take_connection(), "head": PackedByteArray(), "left": -1, "length": 0})
	for peer: Dictionary in _peers.duplicate():
		_serve(peer)


# Reads a POST and drops its body; answers 200 once it is all in.
func _serve(peer: Dictionary) -> void:
	var tcp: StreamPeerTCP = peer.tcp
	tcp.poll()
	if tcp.get_status() != StreamPeerTCP.STATUS_CONNECTED:
		_peers.erase(peer)
		return
	var n := tcp.get_available_bytes()
	if n <= 0:
		return
	var got: PackedByteArray = tcp.get_partial_data(n)[1]
	if peer.left < 0:
		var head: PackedByteArray = peer.head
		head.append_array(got)
		peer.head = head
		var end := _header_end(head)
		if end < 0:
			return
		var header := head.slice(0, end).get_string_from_ascii().to_lower()
		peer.length = int(header.get_slice("content-length:", 1).get_slice("\r\n", 0))
		peer.left = peer.length - (head.size() - end - 4)
	else:
		peer.left -= got.size()
	if peer.left > 0:
		return
	tcp.put_data("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".to_ascii_buffer())
	tcp.disconnect_from_host()
	_uploads += 1
	_upload_bytes += peer.length
	_peers.erase(peer)


func _header_end(bytes: PackedByteArray) -> int:
	for i in bytes.size() - 3:
		if bytes[i] == 13 and bytes[i + 1] == 10 and bytes[i + 2] == 13 and bytes[i + 3] == 10:
			return i
	return -1
