extends Node2D
## The recorder's sample game (#640): a large wall clock, to line the video up with what is said in the call, moving shapes, the
## call code, the addon's box and badge, and a hold switch.
## Arguments after "--", all optional:
##   hub=http://127.0.0.1:<port>  a hub on this computer, for tests (nothing else is accepted)
##   game=<id>                    the hub takes state only under one of its projects' ids; this is only a label there
##   smoke                        say whether the recorder's library loaded, and quit
##   bench                        measure what recording costs (bench.gd)
##   record=<code> secs=<n>       with hub= only: join that code, tick the box itself, record n seconds, upload and quit

const CallLink := preload("call_link.gd")

# Made when they are used, so that `smoke` and `bench` leave no unused node behind.
var clock: Label
var link: CallLink
var code_field: LineEdit
var name_field: LineEdit
var join_button: Button
var hold_switch: CheckButton
var link_status: Label
var recorder_status: Label
var waiting: Label
var game := "match3"
var joined := false


func _ready() -> void:
	var args := {}
	for a in OS.get_cmdline_user_args():
		var kv := a.split("=", true, 1)
		args[kv[0]] = kv[1] if kv.size() > 1 else ""
	if args.has("smoke"):
		print("SMOKE os=%s library=%s available=%s" % [OS.get_name(), ClassDB.class_exists("CallRecorderNative"), CallRecorder.available()])
		set_process(false)
		get_tree().quit()
		return
	clock = Label.new()
	clock.add_theme_font_size_override("font_size", 190)
	clock.position = Vector2(300, 250)
	add_child(clock)
	if args.has("bench"):
		add_child(load("res://bench.gd").new())
		return
	if args.has("hub"):
		# Never fall back to the real hub when the one asked for cannot be used.
		var hub := str(args.hub)
		# The whole address, not its start: in "http://127.0.0.1:1@example.org" the host is example.org.
		if RegEx.create_from_string("^http://(127\\.0\\.0\\.1|localhost):[0-9]{1,5}$").search(hub) == null:
			printerr("hub= takes a hub on this computer only")
			set_process(false)
			get_tree().quit(1)
			return
		CallRecorder.hub_url = hub
	game = args.get("game", game)
	_build_controls()
	if args.has("record"):
		# The box is ticked for nobody, so only ever against a hub on this computer.
		if not args.has("hub"):
			printerr("record= needs hub=")
			set_process(false)
			get_tree().quit(1)
			return
		_record(str(args.record), float(args.get("secs", "90")))


func _record(code: String, secs: float) -> void:
	var actions: Array[String] = []
	CallRecorder.log_sink = func(line: String) -> void:
		print(line)
		actions.append(line.get_slice("action=", 1))
	CallRecorder.status_changed.connect(func(text: String) -> void: print("RECORD status: ", text))
	code_field.text = code
	name_field.text = "sample"
	_on_join()
	if not await _until(func() -> bool: return link_status.text == "in the call", 30.0):
		printerr("RECORD FAILED: the hub did not confirm the code")
		get_tree().quit(1)
		return
	CallRecorder.set_consent(true)
	if not await _until(func() -> bool: return CallRecorder.is_recording(), 15.0):
		printerr("RECORD FAILED: recording did not start")
		get_tree().quit(1)
		return
	print("RECORD started %d" % int(Time.get_unix_time_from_system() * 1000.0))
	await get_tree().create_timer(secs).timeout
	var still: bool = CallRecorder.is_recording()
	_on_join()  # leaves the call, which ends the recording
	var sent := await _until(func() -> bool: return CallRecorder.pending_uploads() == 0, 180.0)
	# Nothing left to upload also after segments were given up on, so the log of each upload is judged too.
	var why := ""
	if not still:
		why = "the recording stopped early"
	elif not sent:
		why = "uploads still waiting"
	elif actions.is_empty() or actions.any(func(a: String) -> bool: return a != "ok"):
		why = "uploads answered %s" % [actions]
	print("RECORD DONE" if why == "" else "RECORD FAILED: " + why)
	get_tree().quit(0 if why == "" else 1)


func _until(done: Callable, limit_s: float) -> bool:
	var began := Time.get_ticks_msec()
	while not done.call():
		if Time.get_ticks_msec() - began > limit_s * 1000:
			return false
		await get_tree().process_frame
	return true


func _process(_delta: float) -> void:
	var now := Time.get_unix_time_from_system()
	var local := Time.get_time_dict_from_unix_time(int(now) + int(Time.get_time_zone_from_system().bias) * 60)
	clock.text = "%02d:%02d:%02d.%d" % [local.hour, local.minute, local.second, int(fmod(now, 1.0) * 10)]
	if waiting:
		var left: int = CallRecorder.pending_uploads()
		waiting.text = "%d segment(s) still to upload" % left if left > 0 else ""
	queue_redraw()


# Something that moves, so that the video has motion to encode.
func _draw() -> void:
	var t := Time.get_ticks_msec() / 1000.0
	for i in 150:
		draw_circle(Vector2(800 + 780 * sin(t * 0.7 + i * 1.7), 450 + 430 * cos(t * 0.9 + i * 2.3)), 14,
				Color.from_hsv(fmod(i * 0.013, 1.0), 0.7, 0.9, 0.8))


func _build_controls() -> void:
	link = CallLink.new()
	code_field = LineEdit.new()
	name_field = LineEdit.new()
	join_button = Button.new()
	hold_switch = CheckButton.new()
	link_status = Label.new()
	recorder_status = Label.new()
	waiting = Label.new()
	var panel := PanelContainer.new()
	panel.position = Vector2(30, 560)
	panel.custom_minimum_size = Vector2(620, 0)
	add_child(panel)
	var column := VBoxContainer.new()
	column.add_theme_constant_override("separation", 10)
	panel.add_child(column)

	var row := HBoxContainer.new()
	column.add_child(row)
	code_field.placeholder_text = "Call code"
	code_field.max_length = 6
	code_field.custom_minimum_size = Vector2(160, 0)
	row.add_child(code_field)
	name_field.placeholder_text = "Your name"
	name_field.max_length = 40
	name_field.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	row.add_child(name_field)
	join_button.text = "Join"
	join_button.pressed.connect(_on_join)
	row.add_child(join_button)

	column.add_child(CallRecorder.make_consent_box())
	hold_switch.text = "Hold uploads (as during a round)"
	hold_switch.toggled.connect(CallRecorder.hold_uploads)
	column.add_child(hold_switch)
	for label: Label in [link_status, recorder_status, waiting]:
		column.add_child(label)

	add_child(link)
	link.confirmed.connect(_on_confirmed)
	link.ended.connect(_on_ended)
	link.status_changed.connect(func(text: String) -> void: link_status.text = text)
	CallRecorder.status_changed.connect(func(text: String) -> void: recorder_status.text = text)


func _on_join() -> void:
	if joined:
		link.leave()
		_on_ended("left the call")
		return
	recorder_status.text = ""
	joined = link.join(CallRecorder.hub_url, game, code_field.text, name_field.text)
	if joined:
		join_button.text = "Leave"


func _on_confirmed(code: String, player: String) -> void:
	code_field.secret = true  # the game's own picture is what is recorded: keep the code out of it
	link_status.text = "in the call"
	CallRecorder.call_confirmed(code, player)


# Only when the call really is over, or the tester leaves it: this clears the box and the hold.
func _on_ended(text: String) -> void:
	joined = false
	join_button.text = "Join"
	code_field.clear()
	code_field.secret = false
	link_status.text = text
	CallRecorder.call_ended()
	hold_switch.set_pressed_no_signal(false)
