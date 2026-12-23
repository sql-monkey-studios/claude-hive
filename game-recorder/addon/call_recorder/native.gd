extends RefCounted
## The native library as the recorder uses it, and the two pictures it may be handed. The class is looked up by name, so that
## the addon parses and runs where the library is not there.

const CLASS := "CallRecorderNative"
const BLANK_W := 854
const BLANK_H := 480

var _blank := RID()


func available() -> bool:
	return supported(OS.get_name(), DisplayServer.get_name(), RenderingServer.get_video_adapter_api_version(), ClassDB.class_exists(CLASS))


## What can be told before asking the library. It refuses the rest itself in start(): a wrong renderer, a missing GL function,
## no Media Foundation.
static func supported(os_name: String, display: String, adapter_api: String, has_class: bool) -> bool:
	if not has_class or display == "headless":
		return false
	if os_name == "Windows":
		return not adapter_api.contains("ANGLE")
	return os_name == "macOS"


## A new recorder: start, capture, poll, stop, stats.
func make() -> Object:
	return ClassDB.instantiate(CLASS)


## The game's whole picture, as {handle, width, height}.
func game_picture(node: Node) -> Dictionary:
	var root: Window = node.get_tree().root
	# Not get_texture().get_size(): in Godot 4.6 with stretch mode canvas_items that is the texture's size times the stretch
	# once more, which would record one corner of a small window and run past the picture of a large one.
	var size := (root.get_visible_rect().size * root.get_stretch_transform().get_scale()).round()
	var handle: int = RenderingServer.texture_get_native_handle(RenderingServer.viewport_get_texture(root.get_viewport_rid()))
	return {"handle": handle, "width": int(size.x), "height": int(size.y)}


## A black picture of the addon's own, for the warm-up.
func blank_picture() -> Dictionary:
	if not _blank.is_valid():
		var image := Image.create_empty(BLANK_W, BLANK_H, false, Image.FORMAT_RGBA8)
		image.fill(Color.BLACK)
		_blank = RenderingServer.texture_2d_create(image)
	return {"handle": RenderingServer.texture_get_native_handle(_blank), "width": BLANK_W, "height": BLANK_H}


func _notification(what: int) -> void:
	if what == NOTIFICATION_PREDELETE and _blank.is_valid():
		RenderingServer.free_rid(_blank)
