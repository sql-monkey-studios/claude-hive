extends CheckBox
## The tester's box, from CallRecorder.make_consent_box(). A node of its own, so that freeing it (a change of scene) also
## disconnects it from the recorder, which lives on.

var _recorder: Node


func setup(recorder: Node, label: String, unavailable: String) -> void:
	_recorder = recorder
	text = label
	set_meta("unavailable", unavailable)
	toggled.connect(_on_toggled)
	recorder.recording_changed.connect(_follow)
	_follow()


func _on_toggled(on: bool) -> void:
	_recorder.set_consent(on)
	_follow()


func _follow() -> void:
	set_pressed_no_signal(_recorder.consented())
	disabled = not _recorder.available()
	tooltip_text = str(get_meta("unavailable")) if disabled else ""
