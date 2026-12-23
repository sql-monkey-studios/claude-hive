extends Node2D
## Measures what recording costs, for the table in docs/plans/640-desktop-call-recorder.md section 1. Runs every mode by itself,
## writes results.txt and one video per recording mode next to the program, then quits.
## Arguments after "--", all optional: out=<folder> secs=8 rounds=3 append=1 check (the native library's checks, see check.gd),
## size=<w>x<h> (the window; default the project's) load=<steps> (one shader load of that many steps in place of light and heavy).

const Native := preload("res://addons/call_recorder/native.gd")
const MODES := ["no recording", "get_image", "extension, software", "extension, hardware"]
const LOADS := {"light": 60, "heavy": 150}
const W := 854
const H := 480
const FPS := 15
const KBPS := 500
const WARM_UP := 2.0

var out := ""
var secs := 8.0
var rounds := 3
var append := false
var video_driver := ""
var readback := "-"  # how the library read its pictures
var loads: Dictionary = LOADS

var clock: Label
var load_rect: ColorRect
var rows := {}  # "load/mode" -> Row
var failed := false

# the run in progress
var row: Row
var rec: Object
var addon := Native.new()  # for the game's picture, as a game hands it over
var small: SubViewport
var measuring := false
var pending_cost := 0.0  # recorder time since the last capture, so that each capture carries its own polls
var last_frame := 0
var next_capture := 0
var tasks: Array[int] = []


class Row:
	var frames := PackedFloat64Array()
	var means := PackedFloat64Array()  # one for each round
	var costs := PackedFloat64Array()
	var warm_up_worst := 0.0
	var encoder_cpu := PackedFloat64Array()
	var process_cpu := PackedFloat64Array()
	var dropped := 0
	var encoder := "-"
	var problem := ""


func _ready() -> void:
	var check := false
	for a in OS.get_cmdline_user_args():
		var kv := a.split("=", true, 1)
		match kv[0]:
			"out": out = kv[1]
			"secs": secs = float(kv[1])
			"rounds": rounds = int(kv[1])
			"append": append = kv[1] == "1"
			"check": check = true
			"size": get_window().size = Vector2i(int(kv[1].get_slice("x", 0)), int(kv[1].get_slice("x", 1)))
			"load": loads = {kv[1]: int(kv[1])}
	if out.is_empty():
		out = OS.get_executable_path().get_base_dir()
		if OS.get_name() == "macOS":
			out = out.path_join("../../..").simplify_path()  # beside the .app, not inside it
	DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)
	clock = Label.new()
	clock.add_theme_font_size_override("font_size", 96)
	clock.position = Vector2(500, 380)
	add_child(clock)
	if check:
		var c: Node = load("res://check.gd").new()
		c.out = out
		add_child(c)
		return
	video_driver = RenderingServer.get_current_rendering_driver_name()
	RenderingServer.frame_post_draw.connect(_after_draw)
	await _run_all()
	RenderingServer.frame_post_draw.disconnect(_after_draw)
	_write_results()
	get_tree().quit(1 if failed else 0)


func _process(_delta: float) -> void:
	clock.text = "%.2f" % (Time.get_ticks_usec() / 1e6)
	queue_redraw()


func _draw() -> void:
	var t := Time.get_ticks_msec() / 1000.0
	for i in 150:
		draw_circle(Vector2(800 + 780 * sin(t * 0.7 + i * 1.7), 450 + 430 * cos(t * 0.9 + i * 2.3)), 14,
				Color.from_hsv(fmod(i * 0.013, 1.0), 0.7, 0.9, 0.8))


func _run_all() -> void:
	for r in rounds:
		for l: String in loads:
			_set_load(loads[l])
			for mode: String in MODES:
				print("%s: round %d of %d, %s load, %s" % [video_driver, r + 1, rounds, l, mode])
				var key := l + "/" + mode
				if not rows.has(key):
					rows[key] = Row.new()
				row = rows[key]
				if row.problem.is_empty():
					await _run(mode, l)


func _set_load(steps: int) -> void:
	if load_rect:
		load_rect.queue_free()
	var shader := Shader.new()
	shader.code = "shader_type canvas_item; void fragment(){ float a=0.0; for(int i=0;i<%d;i++){ a+=sin(UV.x*float(i)+TIME)*cos(UV.y*float(i)-a);} COLOR=vec4(fract(a),fract(a*0.5),UV.x,0.25);}" % steps
	load_rect = ColorRect.new()
	load_rect.size = Vector2(1600, 900)
	load_rect.material = ShaderMaterial.new()
	load_rect.material.shader = shader
	add_child(load_rect)


func _run(mode: String, load_name: String) -> void:
	var folder := out.path_join("bench-segments")
	var meter: Object = ClassDB.instantiate("CallRecorderNative") if ClassDB.class_exists("CallRecorderNative") else null
	if mode.begins_with("extension"):
		if not meter:
			row.problem = "the library did not load"
			failed = true
			return
		OS.set_environment("CALL_RECORDER_HARDWARE", "1" if mode.ends_with("hardware") else "0")
		var began := Time.get_ticks_usec()
		if not meter.start(folder, W, H, FPS, KBPS):
			row.problem = "not available: " + str(meter.stats().reason)
			failed = true
			return
		row.warm_up_worst = maxf(row.warm_up_worst, (Time.get_ticks_usec() - began) / 1000.0)
		rec = meter
	elif mode == "get_image":
		small = SubViewport.new()
		small.size = Vector2i(W, H)
		small.render_target_update_mode = SubViewport.UPDATE_ALWAYS
		var picture := TextureRect.new()
		picture.texture = get_viewport().get_texture()
		picture.expand_mode = TextureRect.EXPAND_IGNORE_SIZE
		picture.size = Vector2(W, H)
		small.add_child(picture)
		add_child(small)
	next_capture = Time.get_ticks_usec()
	await get_tree().create_timer(WARM_UP).timeout

	var before: Dictionary = meter.stats() if meter else {}
	var first_frame := row.frames.size()
	last_frame = 0
	pending_cost = 0.0
	var t0 := Time.get_ticks_usec()
	measuring = true
	await get_tree().create_timer(secs).timeout
	measuring = false
	var elapsed := float(Time.get_ticks_usec() - t0)
	var after: Dictionary = meter.stats() if meter else {}
	row.means.append(_mean(row.frames.slice(first_frame)))
	if meter:
		row.process_cpu.append(100.0 * (after.process_cpu_us - before.process_cpu_us) / elapsed)

	if rec:
		row.encoder_cpu.append(100.0 * (after.encoder_cpu_us - before.encoder_cpu_us) / elapsed)
		row.dropped += after.dropped
		row.encoder = after.encoder
		readback = after.readback
		rec = null
		meter.stop()
		var segments: Array = meter.poll()
		while not meter.stats().finished:
			await get_tree().process_frame
			segments.append_array(meter.poll())
		segments.append_array(meter.poll())
		for s: Dictionary in segments:
			if not s.error.is_empty():
				row.problem = s.error
				failed = true
				continue
			var kept := out.path_join("%s-%s.mp4" % [video_driver, mode.get_slice(", ", 1)])
			DirAccess.remove_absolute(kept)
			DirAccess.rename_absolute(s.path, kept)
		DirAccess.remove_absolute(folder)
	if small:
		small.queue_free()
		small = null
	for t in tasks:
		WorkerThreadPool.wait_for_task_completion(t)
	tasks.clear()


func _after_draw() -> void:
	var now := Time.get_ticks_usec()
	if measuring:
		if last_frame:
			row.frames.append((now - last_frame) / 1000.0)
		last_frame = now
	if rec:
		var a := Time.get_ticks_usec()
		rec.poll()
		pending_cost += (Time.get_ticks_usec() - a) / 1000.0
	if now < next_capture or not (rec or small):
		return
	next_capture = maxi(next_capture + 1000000 / FPS, now)
	var b := Time.get_ticks_usec()
	if rec:
		var picture := addon.game_picture(self)
		rec.capture(picture.handle, picture.width, picture.height)
	else:
		var img := small.get_texture().get_image()
		tasks.append(WorkerThreadPool.add_task(func() -> void: img.save_jpg_to_buffer(0.6)))
	var cost := pending_cost + (Time.get_ticks_usec() - b) / 1000.0
	pending_cost = 0.0
	if measuring:
		row.costs.append(cost)
	else:
		row.warm_up_worst = maxf(row.warm_up_worst, cost)


func _write_results() -> void:
	var t := PackedStringArray()
	t.append("%s %s, Godot %s" % [OS.get_distribution_name(), OS.get_version(), Engine.get_version_info().string])
	t.append("%s, %d threads" % [OS.get_processor_name(), OS.get_processor_count()])
	t.append("%s, %s" % [RenderingServer.get_video_adapter_name(), RenderingServer.get_video_adapter_vendor()])
	t.append("Driver %s: %s, readback %s" % [video_driver, RenderingServer.get_video_adapter_api_version(), readback])
	t.append("Window %s, recording fits %dx%d at %d fps and %d kbit/s, %d runs of %.0f s for each line" % [
			get_window().size, W, H, FPS, KBPS, rounds, secs])
	t.append("")
	t.append("| Load | Mode | Frame ms, mean (range of runs) | Frame ms, p99 | Per capture ms: mean | p99 | worst | worst in warm-up | Encoder thread, % of a core | Whole program, % of a core | Dropped | Encoder |")
	t.append("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
	for key: String in rows:
		var r: Row = rows[key]
		var name := key.replace("/", " | ")
		if not r.problem.is_empty():
			t.append("| %s | FAILED: %s | | | | | | | | | |" % [name, r.problem])
			continue
		var sorted := Array(r.means)
		sorted.sort()
		var cost := ["-", "-", "-", "-"]
		if r.costs.size():
			cost = ["%.2f" % _mean(r.costs), "%.2f" % _p99(r.costs), "%.2f" % Array(r.costs).max(), "%.2f" % r.warm_up_worst]
		t.append("| %s | %.2f (%.2f to %.2f) | %.2f | %s | %s | %s | %s | %s | %s | %d | %s |" % [name, _mean(r.frames),
				sorted[0], sorted[-1], _p99(r.frames), cost[0], cost[1], cost[2], cost[3],
				"%.1f" % _mean(r.encoder_cpu) if r.encoder_cpu.size() else "-",
				"%.0f" % _mean(r.process_cpu) if r.process_cpu.size() else "-", r.dropped, r.encoder])
	t.append("")
	for key: String in rows:
		var r: Row = rows[key]
		if key.contains("extension") and r.problem.is_empty():
			var good := _mean(r.costs) <= 1.0 and _p99(r.costs) < 3.0
			t.append("%s: %s (limits: mean 1 ms, p99 3 ms for each captured frame)" % [key.replace("/", " load, "), "PASS" if good else "OVER THE LIMIT"])
	t.append("")
	var path := out.path_join("results.txt")
	var f: FileAccess = null
	if append and FileAccess.file_exists(path):
		f = FileAccess.open(path, FileAccess.READ_WRITE)
		f.seek_end()
	else:
		f = FileAccess.open(path, FileAccess.WRITE)
	print("\n".join(t))
	if f:
		f.store_string("\n".join(t) + "\n")
		print("Written to ", path)
	else:
		printerr("Could not write ", path)
		failed = true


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
