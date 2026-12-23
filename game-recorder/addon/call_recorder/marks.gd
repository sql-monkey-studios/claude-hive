extends CanvasLayer
## What the tester sees: "● REC" with a Stop button, a count of what is still to upload, why a recording ended by itself, and a
## ring at the pointer, because the system's pointer is not in the recorded picture.

signal stop_pressed()

const RED := Color(0.9, 0.12, 0.12)
const RING_RADIUS := 14.0

## Replaceable, because headless Godot never reports a captured mouse.
var mouse_mode: Callable = func() -> Input.MouseMode: return Input.mouse_mode

var _badge := PanelContainer.new()
var _uploading := Label.new()
var _notice := Label.new()
var _ring := Control.new()


func _init() -> void:
	layer = 128  # over the game

	var corner := VBoxContainer.new()
	corner.set_anchors_and_offsets_preset(Control.PRESET_TOP_RIGHT, Control.PRESET_MODE_MINSIZE, 12)
	corner.grow_horizontal = Control.GROW_DIRECTION_BEGIN
	corner.mouse_filter = Control.MOUSE_FILTER_IGNORE
	add_child(corner)

	_badge.name = "RecBadge"
	_badge.size_flags_horizontal = Control.SIZE_SHRINK_END
	corner.add_child(_badge)
	var margin := MarginContainer.new()
	for side in ["left", "top", "right", "bottom"]:
		margin.add_theme_constant_override("margin_" + side, 6)
	_badge.add_child(margin)
	var row := HBoxContainer.new()
	margin.add_child(row)
	var dot := Control.new()  # drawn, so that no font has to have the glyph
	dot.custom_minimum_size = Vector2(14, 14)
	dot.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	dot.draw.connect(func() -> void: dot.draw_circle(Vector2(7, 7), 6.0, RED))
	row.add_child(dot)
	var rec_label := Label.new()
	rec_label.text = "REC"
	row.add_child(rec_label)
	var stop := Button.new()
	stop.name = "RecStop"
	stop.text = "Stop"
	stop.focus_mode = Control.FOCUS_NONE  # the game's keys stay the game's
	stop.pressed.connect(stop_pressed.emit)
	row.add_child(stop)

	_uploading.name = "RecUploading"
	_uploading.size_flags_horizontal = Control.SIZE_SHRINK_END
	corner.add_child(_uploading)

	_notice.name = "RecNotice"
	_notice.size_flags_horizontal = Control.SIZE_SHRINK_END
	_notice.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_notice.add_theme_constant_override("outline_size", 4)  # readable over a light game too
	_notice.add_theme_color_override("font_outline_color", Color.BLACK)
	corner.add_child(_notice)

	_ring.name = "PointerRing"
	_ring.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_ring.draw.connect(func() -> void: _ring.draw_arc(Vector2.ZERO, RING_RADIUS, 0.0, TAU, 32, Color(1, 0.85, 0.2, 0.9), 2.5, true))
	add_child(_ring)

	show_state(false, false, 0)


## `left` is what is still to upload after a call; 0 shows nothing. `notice` is why a recording ended; "" shows nothing.
func show_state(badge: bool, ring: bool, left: int, notice: String = "") -> void:
	_badge.visible = badge
	# A captured mouse has no position on the screen for a ring to show.
	_ring.visible = ring and mouse_mode.call() != Input.MOUSE_MODE_CAPTURED
	if _ring.visible and _ring.is_inside_tree():
		_ring.position = _ring.get_global_mouse_position()
	_uploading.visible = left > 0
	_uploading.text = "uploading, %d left" % left
	_notice.visible = notice != ""
	_notice.text = notice
