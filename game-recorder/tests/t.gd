extends RefCounted
## Base of the test files: checks, and a recorder wired to fakes that is driven frame by frame.

const Fakes := preload("res://fakes.gd")
const Recorder := preload("res://addons/call_recorder/call_recorder.gd")
const CODE := "QZX7K9"  # run.sh fails if this ever reaches the log

static var next_dir := 0

var tree: SceneTree
var checks := 0
var failures := 0
var clock := Fakes.Clock.new()
var native := Fakes.Native.new(clock)
var transport := Fakes.Transport.new()
var rec: Node
var dir := ""
var statuses: Array = []
var lines: Array = []  # what the recorder logged
var nodes: Array = []


func check(what: String, ok: bool) -> void:
	checks += 1
	if not ok:
		failures += 1
		print("FAIL ", what)


func new_dir() -> String:
	next_dir += 1
	return OS.get_environment("CALL_RECORDER_TEST_DIR").path_join(str(next_dir))


## A recorder in the tree with fake outside parts. It does nothing until frames() or a call drives it.
func setup(folder_root: String = "") -> Node:
	dir = folder_root if folder_root else new_dir()
	var r: Node = Recorder.new()
	r.auto_drive = false
	r.clock = clock
	r.native = native
	r.transport = transport
	r.folder_root = dir
	r.log_sink = func(line: String) -> void: lines.append(line)
	r.status_changed.connect(func(text: String) -> void: statuses.append(text))
	tree.root.add_child(r)
	nodes.append(r)
	rec = r
	return r


## n drawn frames, `step` ms apart.
func frames(n: int, step: int = 67) -> void:
	for i in n:
		clock.advance(step)
		rec.frame()
		rec.tick()


## Time passing with no frame drawn, as when the window is minimized.
func idle(ms: int) -> void:
	while ms > 0:
		var step := mini(ms, 1000)
		clock.advance(step)
		rec.tick()
		ms -= step


## Both consents, and the warm-up behind us: the game is being recorded.
func join(code: String = CODE) -> void:
	rec.set_consent(true)
	rec.call_confirmed(code, "Tess")
	frames(10)


## One finished segment from the live recording, delivered by the next frame.
func segment(dur: int = 60000, bytes: int = 64) -> String:
	var path: String = native.live().segment(-1, dur, bytes)
	frames(1)
	return path


func answer(code: int, retry_after: int = 10, result: int = HTTPRequest.RESULT_SUCCESS) -> void:
	transport.respond(code, retry_after, result)
	idle(1)


func game_captures() -> int:
	return native.captures.count(Fakes.GAME_HANDLE)


func files_left() -> Array:
	var found: Array = []
	_walk(dir, found)
	return found.filter(func(p: String) -> bool: return p.ends_with(".mp4"))


func _walk(path: String, into: Array) -> void:
	if not DirAccess.dir_exists_absolute(path):
		return
	for f in DirAccess.get_files_at(path):
		into.append(path.path_join(f))
	for d in DirAccess.get_directories_at(path):
		_walk(path.path_join(d), into)


func cleanup() -> void:
	for n in nodes:
		if is_instance_valid(n):
			n.get_parent().remove_child(n)
			n.free()
	nodes.clear()
